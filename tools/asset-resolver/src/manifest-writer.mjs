/**
 * Atomic, AJV-validated writer for assets-manifest.json (plus shared atomic
 * file commit helper for staged asset files).
 *
 * Contract:
 *   1. Fail closed: loads `validatorFor` from `tools/schema-validate/src/index.mjs`
 *      via `pathToFileURL` and validates against `schemas/assets-manifest.schema.json`.
 *      If the validator tool or its `node_modules` is absent or fails to load,
 *      throws a clear error directing the caller to run `npm run setup` — never
 *      silently skips validation.
 *   2. Stage -> parse -> validate -> atomic rename: serializes JSON into a unique
 *      sibling temp file (`.<name>.<pid>.<hex>.tmp`), parses and validates the
 *      staged payload, and only then atomically renames over `manifestPath` with
 *      transient Windows `EPERM`/`EACCES`/`EBUSY`/`ENOTEMPTY` retry backoff.
 *      Never downgrades to an in-place write.
 *   3. Clean failure: on validation or rename failure, deletes the temp file and
 *      leaves any existing canonical `assets-manifest.json` completely untouched.
 */

import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, "..", "..", "..");
export const DEFAULT_SCHEMA_VALIDATOR_DIR = path.join(DEFAULT_REPO_ROOT, "tools", "schema-validate");
export const DEFAULT_MANIFEST_SCHEMA_PATH = path.join(DEFAULT_REPO_ROOT, "schemas", "assets-manifest.schema.json");

export const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);
// About 4.9 s in all, the ladder scripts/lib/atomic-write.mjs uses: long enough
// to outlast a reader (check-analysis, an editor, an indexer) holding the file.
export const DEFAULT_RENAME_RETRY_DELAYS_MS = [5, 15, 40, 100, 250, 500, 1000, 1500, 1500];

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTempPath(targetPath) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const uniqueSuffix = `${process.pid}.${randomBytes(8).toString("hex")}`;
  return path.join(dir, `.${base}.${uniqueSuffix}.tmp`);
}

async function renameWithRetry(tmpPath, targetPath, options = {}) {
  const renameFn = options.renameFn ?? fs.rename;
  const sleep = options.sleep ?? defaultSleep;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      await renameFn(tmpPath, targetPath);
      return;
    } catch (err) {
      if (!TRANSIENT_RENAME_CODES.has(err?.code) || attempt === retryDelaysMs.length) {
        throw new Error(
          `could not replace ${targetPath} atomically (${err?.code ?? "unknown"}: ${err?.message ?? "unknown error"}); existing file left untouched`,
          { cause: err },
        );
      }
      await sleep(retryDelaysMs[attempt]);
    }
  }
}

/**
 * Atomically write `content` (Buffer or UTF-8 string) to `filePath` via a
 * unique sibling temp file and Windows-safe rename retries. Never downgrades
 * to an in-place write; removes the temp file on any error.
 *
 * @param {string} filePath
 * @param {string|Uint8Array} content
 * @param {object} [options]
 */
export async function writeFileAtomic(filePath, content, options = {}) {
  const targetPath = path.resolve(filePath);
  const mkdirFn = options.mkdirFn ?? ((dir) => fs.mkdir(dir, { recursive: true }));
  const writeFileFn = options.writeFileFn ?? fs.writeFile;
  const unlinkFn = options.unlinkFn ?? fs.unlink;

  await mkdirFn(path.dirname(targetPath));
  const tmpPath = makeTempPath(targetPath);
  let renamed = false;
  try {
    await writeFileFn(tmpPath, content);
    await renameWithRetry(tmpPath, targetPath, options);
    renamed = true;
  } finally {
    if (!renamed) {
      await unlinkFn(tmpPath).catch(() => {});
    }
  }
}

/**
 * Load the compiled AJV validator for `schemas/assets-manifest.schema.json`
 * from `tools/schema-validate/src/index.mjs`. Fails closed with an actionable
 * `npm run setup` message whenever the validator tool or its dependencies are
 * missing or fail to load.
 *
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {string} [options.schemaValidateDir]
 * @param {string} [options.schemaPath]
 * @returns {Promise<(doc: unknown) => { valid: boolean, errors: string|null, detail?: object[]|null }>}
 */
export async function loadManifestValidator(options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT;
  const schemaValidateDir = options.schemaValidateDir
    ? path.resolve(options.schemaValidateDir)
    : path.join(repoRoot, "tools", "schema-validate");
  const schemaPath = options.schemaPath
    ? path.resolve(options.schemaPath)
    : path.join(repoRoot, "schemas", "assets-manifest.schema.json");

  const toolEntry = path.join(schemaValidateDir, "src", "index.mjs");
  const nodeModulesDir = path.join(schemaValidateDir, "node_modules");

  if (!fsSync.existsSync(toolEntry)) {
    throw new Error(
      `schema validator tool is missing at ${toolEntry}; run "npm run setup" from the repository root`,
    );
  }
  if (!fsSync.existsSync(nodeModulesDir)) {
    throw new Error(
      `schema validator dependencies are not installed (${nodeModulesDir} missing); run "npm run setup" from the repository root`,
    );
  }
  if (!fsSync.existsSync(schemaPath)) {
    throw new Error(`assets-manifest schema not found at ${schemaPath}`);
  }

  let mod;
  try {
    mod = await import(pathToFileURL(toolEntry).href);
  } catch (err) {
    throw new Error(
      `failed to load schema validator from ${toolEntry} (${err.message}); run "npm run setup" from the repository root`,
      { cause: err },
    );
  }

  if (!mod || typeof mod.validatorFor !== "function") {
    throw new Error(
      `schema validator at ${toolEntry} does not export validatorFor; run "npm run setup" from the repository root`,
    );
  }

  try {
    const validate = mod.validatorFor(schemaPath);
    if (typeof validate !== "function") {
      throw new Error("validatorFor did not return a validation function");
    }
    return validate;
  } catch (err) {
    throw new Error(
      `failed to compile assets-manifest schema ${schemaPath}: ${err.message}`,
      { cause: err },
    );
  }
}

/**
 * Run `validate` on `doc` and throw the schema errors when it is refused.
 *
 * @param {(doc: unknown) => ({ valid: boolean, errors: string|null } | Promise<{ valid: boolean, errors: string|null }>)} validate
 * @param {unknown} doc
 * @param {string} [suffix] appended to the error message
 */
export async function assertManifestValid(validate, doc, suffix = "") {
  const verdict = await validate(doc);
  if (!verdict || verdict.valid !== true) {
    const detail = verdict?.errors ? String(verdict.errors) : "unknown schema validation failure";
    throw new Error(`assets-manifest.json failed schema validation: ${detail}${suffix}`);
  }
}

/**
 * Atomically write and AJV-validate `assets-manifest.json`.
 *
 * Stages formatted JSON to a unique sibling temp file, reads and parses the
 * staged file, validates the parsed document against
 * `schemas/assets-manifest.schema.json` (or an injected `validateManifest`
 * function in unit tests), and only then atomically renames over
 * `manifestPath`.
 *
 * @param {string} manifestPath
 * @param {object} manifest
 * @param {object} [options]
 * @param {(doc: unknown) => ({ valid: boolean, errors: string|null } | Promise<{ valid: boolean, errors: string|null }>)} [options.validateManifest]
 * @param {string} [options.repoRoot]
 * @param {string} [options.schemaValidateDir]
 * @param {string} [options.schemaPath]
 * @param {(dir: string) => Promise<void>} [options.mkdirFn]
 * @param {(file: string, data: string) => Promise<void>} [options.writeFileFn]
 * @param {(file: string) => Promise<string>} [options.readFileFn]
 * @param {(oldPath: string, newPath: string) => Promise<void>} [options.renameFn]
 * @param {(file: string) => Promise<void>} [options.unlinkFn]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {number[]} [options.retryDelaysMs]
 * @returns {Promise<{ path: string, bytes: number }>}
 */
export async function writeManifestAtomic(manifestPath, manifest, options = {}) {
  if (options.validateManifest !== undefined && typeof options.validateManifest !== "function") {
    throw new TypeError("validateManifest option must be a function");
  }
  const validate = options.validateManifest ?? (await loadManifestValidator(options));

  const targetPath = path.resolve(manifestPath);
  const mkdirFn = options.mkdirFn ?? ((dir) => fs.mkdir(dir, { recursive: true }));
  const writeFileFn = options.writeFileFn ?? ((file, data) => fs.writeFile(file, data, "utf8"));
  const readFileFn = options.readFileFn ?? ((file) => fs.readFile(file, "utf8"));
  const unlinkFn = options.unlinkFn ?? fs.unlink;

  let serialized;
  try {
    const rawJson = JSON.stringify(manifest, null, 2);
    if (typeof rawJson !== "string") {
      throw new Error("manifest value is not JSON-serializable");
    }
    serialized = `${rawJson}\n`;
  } catch (err) {
    throw new Error(`failed to serialize assets-manifest.json: ${err.message}`, { cause: err });
  }

  await mkdirFn(path.dirname(targetPath));
  const tmpPath = makeTempPath(targetPath);

  let renamed = false;
  try {
    await writeFileFn(tmpPath, serialized);

    const stagedText = await readFileFn(tmpPath);
    let parsedStaged;
    try {
      parsedStaged = JSON.parse(stagedText);
    } catch (err) {
      throw new Error(`staged assets-manifest.json is not valid JSON: ${err.message}`, { cause: err });
    }
    if (parsedStaged == null || typeof parsedStaged !== "object" || Array.isArray(parsedStaged)) {
      throw new Error("staged assets-manifest.json must be a JSON object");
    }

    await assertManifestValid(validate, parsedStaged);

    await renameWithRetry(tmpPath, targetPath, options);
    renamed = true;
    return { path: targetPath, bytes: Buffer.byteLength(serialized, "utf8") };
  } finally {
    if (!renamed) {
      await unlinkFn(tmpPath).catch(() => {});
    }
  }
}
