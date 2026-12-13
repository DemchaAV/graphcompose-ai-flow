#!/usr/bin/env node
/**
 * Unit and integration tests for:
 *   1. tools/asset-resolver/src/plan-reader.mjs — strict token, font role,
 *      Iconify prefix:name, relative asset path, containment, and images[]
 *      parsing/validation.
 *   2. tools/asset-resolver/src/playwright-fallback.mjs — defense-in-depth
 *      token and screenshot containment checks.
 *   3. tools/asset-resolver/src/manifest-writer.mjs — fail-closed AJV
 *      validation against schemas/assets-manifest.schema.json, unique sibling
 *      temp staging, Windows transient EPERM/EACCES/EBUSY/ENOTEMPTY rename
 *      retries, and temp cleanup without ever downgrading to in-place writes.
 *   4. tools/asset-resolver/src/cli.mjs — images[] staging/guidance without
 *      emitting an unschematized top-level images key, unknown flag rejection
 *      (no --no-validate bypass), icon defense-in-depth, and bare-CI behavior
 *      when tools/schema-validate/node_modules is absent.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertPathInsideDir,
  planImageEntries,
  readAssetRequest,
  validateFontRole,
  validateIconSet,
  validateIconifyPrefix,
  validateRelativeAssetPath,
  validateSafeToken,
} from "../src/plan-reader.mjs";
import { visualSelectIcon } from "../src/playwright-fallback.mjs";
import {
  loadManifestValidator,
  writeFileAtomic,
  writeManifestAtomic,
} from "../src/manifest-writer.mjs";
import { resolveImages, runCli } from "../src/cli.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..", "..");
const CLI_PATH = path.resolve(TEST_DIR, "..", "src", "cli.mjs");
const HAS_SCHEMA_VALIDATE = fs.existsSync(
  path.join(REPO_ROOT, "tools", "schema-validate", "node_modules"),
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidManifest(overrides = {}) {
  return {
    schemaVersion: "1.0.0",
    generatedAt: "2026-12-12T00:00:00.000Z",
    revisionDir: "examples/demo/revisions/revision-001",
    icons: {
      phone: {
        iconSet: "mdi:phone-outline",
        prefix: "mdi",
        name: "phone-outline",
        file: "assets/icons/phone.svg",
        format: "svg",
        fallbackReason: null,
        size: null,
        pointSize: 9,
        color: "#181818",
        pickedBy: "explicit",
        visualHint: null,
        droppedSvgContent: null,
      },
    },
    fonts: {
      heading: {
        role: "heading",
        family: "Poppins",
        fontName: "POPPINS",
        weights: [400, 700],
        source: "graphcompose-bundled",
        status: "ok",
        registration: "default-fonts",
      },
    },
    ...overrides,
  };
}

function strictStructuralValidator(doc) {
  const allowedTop = new Set(["schemaVersion", "generatedAt", "revisionDir", "icons", "fonts"]);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { valid: false, errors: "data must be object" };
  }
  for (const key of allowedTop) {
    if (!Object.hasOwn(doc, key)) {
      return { valid: false, errors: `data must have required property '${key}'` };
    }
  }
  for (const key of Object.keys(doc)) {
    if (!allowedTop.has(key)) {
      return { valid: false, errors: `data must NOT have additional properties (${key})` };
    }
  }
  if (typeof doc.schemaVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(doc.schemaVersion)) {
    return { valid: false, errors: "data/schemaVersion must match pattern" };
  }
  if (typeof doc.generatedAt !== "string" || Number.isNaN(Date.parse(doc.generatedAt))) {
    return { valid: false, errors: "data/generatedAt must match format date-time" };
  }
  if (typeof doc.revisionDir !== "string" || doc.revisionDir.length === 0) {
    return { valid: false, errors: "data/revisionDir must NOT have fewer than 1 characters" };
  }
  for (const [token, icon] of Object.entries(doc.icons ?? {})) {
    if (!icon || typeof icon !== "object") {
      return { valid: false, errors: `data/icons/${token} must be object` };
    }
    if (typeof icon.color !== "string" || !/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(icon.color)) {
      return { valid: false, errors: `data/icons/${token}/color must match hex pattern` };
    }
    if (typeof icon.file !== "string" || !/^assets\/icons\/.+\.(svg|png)$/.test(icon.file)) {
      return { valid: false, errors: `data/icons/${token}/file must match pattern` };
    }
  }
  return { valid: true, errors: null };
}

async function activeManifestValidator() {
  if (HAS_SCHEMA_VALIDATE) {
    return loadManifestValidator();
  }
  return strictStructuralValidator;
}

// --- 1. Token, role, iconSet, relative path, and containment validation ------

test("validateSafeToken and validateFontRole accept safe identifiers and reject traversal, control chars, and Windows reserved names", () => {
  const validTokens = [
    "phone",
    "expertise-badge",
    "icon_2",
    "badge.v2",
    "A1",
    "a".repeat(128),
  ];
  for (const token of validTokens) {
    assert.equal(validateSafeToken(token), token);
    assert.equal(validateFontRole(token), token);
  }

  const invalidTokens = [
    "",
    "   ",
    "../../evil",
    "../escape",
    "a/b",
    "a\\b",
    "..",
    "foo..bar",
    ".hidden",
    "trailing.",
    "-leading-dash",
    "_leading_under",
    "has space",
    " leading",
    "trailing ",
    "colon:name",
    "nul\0byte",
    "ctrl\nchar",
    "ctrl\tchar",
    "query?x=1",
    "frag#1",
    "a".repeat(129),
    "CON",
    "con",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "com9",
    "LPT1",
    "lpt9",
    "CON.svg",
    "nul.png",
    "Com4.icon",
    123,
    null,
  ];
  for (const bad of invalidTokens) {
    assert.throws(
      () => validateSafeToken(bad, "icon token"),
      /invalid icon token/i,
      `expected validateSafeToken to reject ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => validateFontRole(bad),
      /invalid font role/i,
      `expected validateFontRole to reject ${JSON.stringify(bad)}`,
    );
  }
});

test("validateIconSet and validateIconifyPrefix block URL injection and malformed iconSet strings", () => {
  assert.deepEqual(validateIconSet("mdi:phone-outline"), { prefix: "mdi", name: "phone-outline" });
  assert.deepEqual(
    validateIconSet("entypo-social:twitter_with_circle"),
    { prefix: "entypo-social", name: "twitter_with_circle" },
  );
  assert.equal(validateIconifyPrefix("material-symbols"), "material-symbols");

  const invalidSets = [
    "",
    "mdi",
    ":phone",
    "mdi:",
    "mdi:phone:extra",
    "mdi:../evil",
    "../mdi:phone",
    "mdi:a/b",
    "mdi:a\\b",
    "mdi:phone?color=red",
    "mdi:phone#frag",
    "mdi:phone%2f",
    "mdi:phone outline",
    "mdi:phone.svg",
    "mdi:phone\0",
    "-mdi:phone",
    "mdi:-phone",
  ];
  for (const bad of invalidSets) {
    assert.throws(
      () => validateIconSet(bad, 'icon "test"'),
      /iconSet/,
      `expected validateIconSet to reject ${JSON.stringify(bad)}`,
    );
  }

  for (const badPrefix of ["", "../mdi", "mdi/sub", "mdi?x=1", "mdi.v2", 42]) {
    assert.throws(() => validateIconifyPrefix(badPrefix), /invalid icon set prefix/);
  }
});

test("validateRelativeAssetPath and assertPathInsideDir enforce strict path containment", () => {
  for (const ok of ["assets/images/logo.png", "reference/headshot.jpg", "photo.webp", "./nested/sub/sig.svg"]) {
    assert.equal(validateRelativeAssetPath(ok), ok);
  }

  const invalidPaths = [
    "",
    " ",
    " leading/a.png",
    "trailing/a.png ",
    "../escape.png",
    "a/../b.png",
    "a/b/..",
    "/etc/passwd",
    "//server/share/x.png",
    "C:/Windows/win.ini",
    "C:relative-drive.png",
    "file:foo.png",
    "a\\b.png",
    "foo\0.png",
    "foo\n.png",
    "a//b.png",
    "images/",
    ".",
    "./.",
    "images/sub/.",
    "images/CON.png",
    "images/CON .png",
    "images/nul",
    "images/NUL .png",
    "dir /a.png",
    "images/trailing.",
  ];
  for (const bad of invalidPaths) {
    assert.throws(
      () => validateRelativeAssetPath(bad, "image file"),
      /invalid image file/i,
      `expected validateRelativeAssetPath to reject ${JSON.stringify(bad)}`,
    );
  }
  // A ".." segment is refused as traversal, not only by the trailing-dot rule.
  for (const traversal of ["../escape.png", "a/../b.png", "a/b/.."]) {
    assert.throws(
      () => validateRelativeAssetPath(traversal, "image file"),
      /path traversal \(".."\) is not allowed/,
      `expected ${JSON.stringify(traversal)} to be refused as path traversal`,
    );
  }

  const base = path.resolve(os.tmpdir(), "gc-containment-base");
  const inside = path.join(base, "phone.svg");
  assert.equal(assertPathInsideDir(inside, base, "icon path"), path.resolve(inside));

  assert.throws(() => assertPathInsideDir(base, base, "icon path"), /outside allowed directory/);
  assert.throws(() => assertPathInsideDir(path.join(base, "..", "evil.svg"), base, "icon path"), /outside allowed directory/);
  assert.throws(() => assertPathInsideDir(`${base}-sibling${path.sep}x.svg`, base, "icon path"), /outside allowed directory/);
  assert.throws(() => assertPathInsideDir(`${inside}\0`, base, "icon path"), /NUL byte/);
});

// --- 2. readAssetRequest validation and images[] parsing ---------------------

test("readAssetRequest returns validated icons, fonts, and images[] and rejects malformed or duplicate entries", async () => {
  const dir = makeTempDir("gc-plan-reader-");
  try {
    const reqPath = path.join(dir, "asset-request.json");

    // Valid request with images[]
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [{ token: "phone", iconSet: "mdi:phone-outline", preferredSets: ["mdi", "tabler"] }],
      fonts: [{ role: "heading", family: "Poppins" }],
      images: [
        { id: "headshot", name: "Author Portrait Photo", source: "reference/headshot.png" },
        { token: "logo", file: "assets/images/logo.svg" },
        { name: "signature", path: "raw/signature.png" },
        { description: "Optional unlabelled artwork" },
      ],
    }));
    const parsed = await readAssetRequest(reqPath);
    assert.equal(parsed.icons.length, 1);
    assert.equal(parsed.fonts.length, 1);
    assert.equal(parsed.images.length, 4);

    // Omitted images defaults to empty array
    fs.writeFileSync(reqPath, JSON.stringify({ icons: [], fonts: [] }));
    const emptyImages = await readAssetRequest(reqPath);
    assert.deepEqual(emptyImages.images, []);

    // Non-array images rejected
    fs.writeFileSync(reqPath, JSON.stringify({ icons: [], fonts: [], images: {} }));
    await assert.rejects(() => readAssetRequest(reqPath), /"images" must be an array/);

    // Duplicate image identifier across token/id/name (case-insensitive) rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [{ id: "logo" }, { token: "LOGO" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /duplicate image identifier "LOGO"/);

    // Case-insensitive duplicate icon token rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [
        { token: "Phone", iconSet: "mdi:phone" },
        { token: "phone", iconSet: "mdi:phone-outline" },
      ],
      fonts: [],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /duplicate icon token "phone"/);

    // Icon color query-string injection rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [{ token: "phone", iconSet: "mdi:phone", color: "#181818&height=9999" }],
      fonts: [],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /invalid color/);

    // Unsafe image.file basename rejected early by readAssetRequest
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [{ id: "portrait", file: "assets/images/Author Photo.png" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /invalid image "portrait" filename/);

    // Traversal icon token rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [{ token: "../../evil", iconSet: "mdi:home" }],
      fonts: [],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /invalid icon token/);

    // Windows reserved icon token rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [{ token: "CON", iconSet: "mdi:home" }],
      fonts: [],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /reserved Windows device name/);

    // Traversal font role rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [{ role: "../escape", family: "Poppins" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /invalid font role/);

    // Injected iconSet rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [{ token: "home", iconSet: "mdi:../evil?x=1" }],
      fonts: [],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /invalid iconSet/);

    // Traversal image path rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [{ id: "headshot", path: "../../etc/passwd" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /path traversal/);

    // `source` is provenance: free text, URLs and traversal-looking values are
    // accepted and never become a place to copy from.
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [
        { token: "photo", source: "https://images.example.com/photo-1.jpg" },
        { id: "room-photo", source: "reference-crop: top-right" },
        { token: "world-map", source: "Natural Earth 110m, via a vector tracer — public domain" },
        { id: "headshot", source: "../../etc/passwd" },
        { role: "signature", source: "user-supplied" },
      ],
    }));
    const provenance = await readAssetRequest(reqPath);
    assert.equal(provenance.images.length, 5);
    const plans = planImageEntries(provenance.images);
    assert.deepEqual(plans.map((p) => p.fileName), ["photo", "room-photo", "world-map", "headshot", "image-5"]);
    assert.deepEqual(plans[0].candidates, []);
    assert.deepEqual(plans[1].candidates, []);
    assert.deepEqual(plans[3].candidates, []);

    // Unsafe derived filename from `path` fails at read time, before any icon work
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [{ path: "art/my logo.png" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /filename/);

    // Colliding destinations fail at read time too
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [{ id: "logo", path: "a/logo.png" }, { id: "logo.png" }],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /duplicate image destination filename "logo\.png"/);

    // Non-object image entry rejected
    fs.writeFileSync(reqPath, JSON.stringify({
      icons: [],
      fonts: [],
      images: [["not-an-object"]],
    }));
    await assert.rejects(() => readAssetRequest(reqPath), /image entry #0 must be an object/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 3. playwright-fallback defense-in-depth ---------------------------------

test("visualSelectIcon rejects unsafe tokens before importing playwright and constrains screenshot paths", async () => {
  const dir = makeTempDir("gc-pw-fallback-");
  try {
    const logs = [];
    let importCalls = 0;
    const countingLoader = async () => {
      importCalls += 1;
      throw new Error("not installed");
    };

    await assert.rejects(
      () => visualSelectIcon({ token: "../../evil" }, dir, (m) => logs.push(m), { loadPlaywright: countingLoader }),
      /invalid icon token/,
    );
    await assert.rejects(
      () => visualSelectIcon({ token: "NUL" }, dir, (m) => logs.push(m), { loadPlaywright: countingLoader }),
      /reserved Windows device name/,
    );
    await assert.rejects(
      () => visualSelectIcon({ token: "phone" }, "", (m) => logs.push(m), { loadPlaywright: countingLoader }),
      /non-empty outputDirectory/,
    );
    assert.equal(importCalls, 0, "unsafe calls must fail before loading playwright");
    assert.equal(logs.length, 0, "unsafe calls must fail before logging");

    // Missing playwright degrades cleanly without launching a browser
    const skipped = await visualSelectIcon(
      { token: "phone" },
      dir,
      (m) => logs.push(m),
      { loadPlaywright: countingLoader },
    );
    assert.equal(importCalls, 1);
    assert.deepEqual(skipped, { enabled: false });
    assert.match(logs[0], /playwright not installed/);

    // Mock playwright receives the exact contained screenshot path
    let capturedScreenshotPath = null;
    let closed = false;
    const mockPlaywright = {
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => ({
              goto: async () => {},
              screenshot: async ({ path: target }) => {
                capturedScreenshotPath = target;
              },
              evaluate: async () => "mdi:phone-outline",
            }),
          }),
          close: async () => {
            closed = true;
          },
        }),
      },
    };
    const selected = await visualSelectIcon(
      { token: "phone", query: "phone" },
      dir,
      (m) => logs.push(m),
      { loadPlaywright: async () => mockPlaywright },
    );
    assert.equal(closed, true);
    assert.equal(selected.enabled, true);
    assert.equal(selected.suggested, "mdi:phone-outline");
    assert.equal(capturedScreenshotPath, path.resolve(dir, "phone-search.png"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 4. manifest-writer fail-closed & atomic commit --------------------------

test("loadManifestValidator fails closed with npm run setup guidance when validator or node_modules is missing or broken", async () => {
  const root = makeTempDir("gc-validator-failclosed-");
  try {
    const schemaPath = path.join(REPO_ROOT, "schemas", "assets-manifest.schema.json");
    const manifestPath = path.join(root, "assets-manifest.json");

    // 1. Missing tools/schema-validate/src/index.mjs
    const missingToolDir = path.join(root, "missing-tool");
    await assert.rejects(
      () => loadManifestValidator({ schemaValidateDir: missingToolDir, schemaPath }),
      /npm run setup/,
    );

    // 2. Tool exists but node_modules is missing
    const noModulesDir = path.join(root, "no-modules");
    fs.mkdirSync(path.join(noModulesDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(noModulesDir, "src", "index.mjs"), "export function validatorFor() { return () => ({ valid: true, errors: null }); }\n");
    await assert.rejects(
      () => writeManifestAtomic(manifestPath, makeValidManifest(), {
        schemaValidateDir: noModulesDir,
        schemaPath,
      }),
      /npm run setup/,
    );
    assert.equal(fs.existsSync(manifestPath), false, "fail-closed write must not create manifest");
    assert.deepEqual(
      fs.readdirSync(root).filter((n) => n.endsWith(".tmp")),
      [],
      "fail-closed write must leave no temp files",
    );

    // 3. Tool and node_modules exist, but module fails to load (syntax/runtime error)
    const brokenDir = path.join(root, "broken-tool");
    fs.mkdirSync(path.join(brokenDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(brokenDir, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(brokenDir, "src", "index.mjs"), "throw new Error('broken ajv install');\n");
    await assert.rejects(
      () => loadManifestValidator({ schemaValidateDir: brokenDir, schemaPath }),
      /broken ajv install.*npm run setup/,
    );

    // 4. Missing schema file
    await assert.rejects(
      () => loadManifestValidator({
        schemaValidateDir: path.join(REPO_ROOT, "tools", "schema-validate"),
        schemaPath: path.join(root, "does-not-exist.schema.json"),
      }),
      HAS_SCHEMA_VALIDATE ? /assets-manifest schema not found/ : /npm run setup/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeManifestAtomic validates against assets-manifest.schema.json and leaves existing manifest untouched on failure", async () => {
  const dir = makeTempDir("gc-manifest-ajv-");
  try {
    const manifestPath = path.join(dir, "assets-manifest.json");
    const validateManifest = await activeManifestValidator();

    // 1. Valid manifest commits atomically with trailing newline and no temp files
    const valid = makeValidManifest();
    const res = await writeManifestAtomic(
      manifestPath,
      valid,
      HAS_SCHEMA_VALIDATE ? {} : { validateManifest },
    );
    assert.equal(res.path, path.resolve(manifestPath));
    const writtenRaw = fs.readFileSync(manifestPath, "utf8");
    assert.ok(writtenRaw.endsWith("\n"));
    assert.deepEqual(JSON.parse(writtenRaw), valid);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

    // 2. Invalid manifest (unschematized top-level images key) is rejected and existing file is untouched
    const withIllegalImages = makeValidManifest({ images: [{ id: "headshot" }] });
    await assert.rejects(
      () => writeManifestAtomic(
        manifestPath,
        withIllegalImages,
        HAS_SCHEMA_VALIDATE ? {} : { validateManifest },
      ),
      /failed schema validation.*additional/i,
    );
    assert.equal(
      fs.readFileSync(manifestPath, "utf8"),
      writtenRaw,
      "existing assets-manifest.json must remain byte-identical after rejected write",
    );
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

    // 3. Invalid manifest (bad color hex) is rejected and existing file is untouched
    const badColor = makeValidManifest();
    badColor.icons.phone.color = "not-a-hex-color";
    await assert.rejects(
      () => writeManifestAtomic(
        manifestPath,
        badColor,
        HAS_SCHEMA_VALIDATE ? {} : { validateManifest },
      ),
      /failed schema validation/i,
    );
    assert.equal(fs.readFileSync(manifestPath, "utf8"), writtenRaw);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeManifestAtomic stages to unique sibling temp files, retries Windows EPERM/EBUSY renames, and never downgrades to in-place writes", async () => {
  const dir = makeTempDir("gc-manifest-atomic-");
  try {
    const manifestPath = path.join(dir, "assets-manifest.json");
    const validateManifest = await activeManifestValidator();

    // 1. Concurrent writes use distinct sibling temp paths in dirname(manifestPath)
    const seenTemps = [];
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const doc = makeValidManifest({ revisionDir: `examples/demo/revisions/revision-00${i + 1}` });
        return writeManifestAtomic(manifestPath, doc, {
          validateManifest,
          writeFileFn: async (tmpPath, data) => {
            assert.equal(path.dirname(tmpPath), path.resolve(dir));
            assert.match(path.basename(tmpPath), /^\.assets-manifest\.json\.\d+\.[0-9a-f]{16}\.tmp$/);
            seenTemps.push(tmpPath);
            await fs.promises.writeFile(tmpPath, data, "utf8");
          },
        });
      }),
    );
    assert.equal(new Set(seenTemps).size, 6, "every concurrent write must use a unique temp filename");
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

    // 2. Transient Windows EPERM/EACCES/EBUSY/ENOTEMPTY rename failures succeed on retry
    const transientCodes = ["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"];
    let attempts = 0;
    const delays = [];
    const updated = makeValidManifest({ revisionDir: "examples/demo/revisions/revision-retried" });
    await writeManifestAtomic(manifestPath, updated, {
      validateManifest,
      retryDelaysMs: [1, 2, 3, 4],
      sleep: async (ms) => {
        delays.push(ms);
      },
      renameFn: async (src, dst) => {
        attempts += 1;
        if (attempts <= transientCodes.length) {
          const err = new Error(`simulated ${transientCodes[attempts - 1]}`);
          err.code = transientCodes[attempts - 1];
          throw err;
        }
        await fs.promises.rename(src, dst);
      },
    });
    assert.equal(attempts, 5);
    assert.deepEqual(delays, [1, 2, 3, 4]);
    assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).revisionDir, "examples/demo/revisions/revision-retried");
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

    // 3. Exhausted rename failures throw, remove temp file, and NEVER overwrite existing manifest in place
    const beforeFailure = fs.readFileSync(manifestPath, "utf8");
    const replacement = makeValidManifest({ revisionDir: "examples/demo/revisions/revision-should-not-land" });
    await assert.rejects(
      () => writeManifestAtomic(manifestPath, replacement, {
        validateManifest,
        retryDelaysMs: [1, 1],
        sleep: async () => {},
        renameFn: async () => {
          const err = new Error("persistent lock");
          err.code = "EBUSY";
          throw err;
        },
      }),
      /could not replace .* atomically.*EBUSY/i,
    );
    assert.equal(fs.readFileSync(manifestPath, "utf8"), beforeFailure, "canonical manifest must remain untouched");
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "temp file must be cleaned up");

    // 4. writeFileAtomic cleans up temp file on error as well
    const binPath = path.join(dir, "sample.bin");
    await assert.rejects(
      () => writeFileAtomic(binPath, Buffer.from("abc"), {
        retryDelaysMs: [1],
        sleep: async () => {},
        renameFn: async () => {
          const err = new Error("non-transient");
          err.code = "EXDEV";
          throw err;
        },
      }),
      /EXDEV/,
    );
    assert.equal(fs.existsSync(binPath), false);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 5. images[] staging/verification & CLI end-to-end -----------------------

test("CLI processes images[] (ok, revision-local staged, project-root staged, manual_drop_required) without adding images to assets-manifest.json", async () => {
  const root = makeTempDir("gc-cli-images-");
  try {
    const projectRoot = path.join(root, "demo-cv");
    const revisionDir = path.join(projectRoot, "revisions", "revision-001");
    fs.mkdirSync(path.join(projectRoot, "reference"), { recursive: true });
    fs.mkdirSync(path.join(revisionDir, "raw"), { recursive: true });
    fs.mkdirSync(path.join(revisionDir, "assets", "images"), { recursive: true });

    const existingBytes = Buffer.from("ALREADY-PRESENT-PNG");
    const revSourceBytes = Buffer.from("REVISION-STAGED-SVG");
    const projSourceBytes = Buffer.from("PROJECT-REF-JPG");
    fs.writeFileSync(path.join(revisionDir, "assets", "images", "existing.png"), existingBytes);
    fs.writeFileSync(path.join(revisionDir, "assets", "images", "portrait.png"), Buffer.from("DROPPED-PORTRAIT"));
    fs.writeFileSync(path.join(revisionDir, "assets", "images", "Badge.png"), Buffer.from("WRONG-CASE"));
    fs.writeFileSync(path.join(revisionDir, "raw", "brand.svg"), revSourceBytes);
    fs.writeFileSync(path.join(revisionDir, "raw", "badge.png"), Buffer.from("RAW-BADGE"));
    fs.writeFileSync(path.join(projectRoot, "reference", "headshot.jpg"), projSourceBytes);

    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [],
        fonts: [{ role: "body", family: "Helvetica", source: "standard14" }],
        images: [
          { id: "existing", file: "assets/images/existing.png" },
          { token: "brand", source: "raw/brand.svg" },
          { id: "headshot", path: "reference/headshot.jpg" },
          { id: "signature", file: "assets/images/signature.png" },
          { id: "portrait", source: "user-supplied" },
          { token: "photo", source: "https://images.example.com/photo-1.jpg" },
          { id: "badge", file: "assets/images/badge.png", source: "raw/badge.png" },
        ],
      }),
    );

    let output = "";
    if (HAS_SCHEMA_VALIDATE) {
      const run = spawnSync(process.execPath, [CLI_PATH, "--revision", revisionDir], {
        encoding: "utf8",
      });
      assert.equal(run.status, 0, `CLI failed:\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
      output = run.stdout;
    } else {
      // Bare CI: confirm real CLI fails closed, then run full flow via runCli with strict validator.
      const failClosed = spawnSync(process.execPath, [CLI_PATH, "--revision", revisionDir], {
        encoding: "utf8",
      });
      assert.notEqual(failClosed.status, 0);
      assert.match(failClosed.stderr, /npm run setup/);
      assert.equal(fs.existsSync(path.join(revisionDir, "assets-manifest.json")), false);

      const logs = [];
      await runCli(["--revision", revisionDir], {
        log: (m) => logs.push(m),
        validateManifest: strictStructuralValidator,
      });
      output = logs.join("\n");
    }

    // Verify files in <revision>/assets/images/
    assert.deepEqual(fs.readFileSync(path.join(revisionDir, "assets", "images", "existing.png")), existingBytes);
    assert.deepEqual(fs.readFileSync(path.join(revisionDir, "assets", "images", "brand.svg")), revSourceBytes);
    assert.deepEqual(fs.readFileSync(path.join(revisionDir, "assets", "images", "headshot.jpg")), projSourceBytes);
    assert.equal(fs.existsSync(path.join(revisionDir, "assets", "images", "signature.png")), false);

    // Verify clear log guidance
    assert.match(output, /image "existing": ok -> assets\/images\/existing\.png/);
    assert.match(output, /image "brand": staged from raw\/brand\.svg -> assets\/images\/brand\.svg/);
    assert.match(output, /image "headshot": staged from reference\/headshot\.jpg -> assets\/images\/headshot\.jpg/);
    assert.match(output, /image "signature": manual_drop_required - place artwork at assets\/images\/signature\.png/);
    // No extension in the request: a dropped <id>.png is found, and the guidance names the extensions.
    assert.match(output, /image "portrait": ok -> assets\/images\/portrait\.png/);
    assert.match(output, /image "photo": manual_drop_required - place artwork at assets\/images\/photo\.\{png,jpg,jpeg,svg,webp\}/);
    // Exact-case match on every platform: Badge.png does not satisfy badge.png.
    // Badge.png differs only in case: it is neither taken as badge.png nor
    // overwritten by staging raw/badge.png (the same file on Windows/macOS).
    assert.match(output, /image "badge": manual_drop_required - assets\/images\/Badge\.png differs only in case; rename it to assets\/images\/badge\.png/);
    assert.ok(fs.readdirSync(path.join(revisionDir, "assets", "images")).includes("Badge.png"));
    assert.deepEqual(fs.readFileSync(path.join(revisionDir, "assets", "images", "Badge.png")), Buffer.from("WRONG-CASE"));

    // Verify manifest is strictly schema-compliant and has NO top-level `images` key
    const manifest = JSON.parse(fs.readFileSync(path.join(revisionDir, "assets-manifest.json"), "utf8"));
    assert.equal(Object.hasOwn(manifest, "images"), false, "assets-manifest.json must not emit unschematized top-level images");
    assert.deepEqual(
      Object.keys(manifest).sort(),
      ["fonts", "generatedAt", "icons", "revisionDir", "schemaVersion"],
    );
    const validate = await activeManifestValidator();
    assert.equal(validate(manifest).valid, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI does not create assets/images when request has no images, rejects --no-validate, and validates icon & visual suggestions", async () => {
  const dir = makeTempDir("gc-cli-security-");
  try {
    const revisionDir = path.join(dir, "revision-001");
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [{ token: "phone", iconSet: "mdi:phone-outline", pointSize: 10, color: "#181818" }],
        fonts: [{ role: "body", family: "Helvetica", source: "standard14" }],
      }),
    );

    // Unknown / bypass flag must be refused by real CLI subprocess
    const bypass = spawnSync(
      process.execPath,
      [CLI_PATH, "--revision", revisionDir, "--no-validate"],
      { encoding: "utf8" },
    );
    assert.notEqual(bypass.status, 0);
    assert.match(bypass.stderr, /unknown flag: --no-validate/);

    // Valid icon run via runCli (no network)
    const sampleSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#181818" d="M2 2 L22 22 Z"/></svg>',
    );
    const validateManifest = await activeManifestValidator();
    const result = await runCli(["--revision", revisionDir], {
      log: () => {},
      validateManifest,
      pickIcon: async () => ({ prefix: "mdi", name: "phone-outline", source: "explicit" }),
      downloadIconSvg: async () => sampleSvg,
    });
    assert.equal(fs.existsSync(path.join(revisionDir, "assets", "icons", "phone.svg")), true);
    assert.equal(fs.existsSync(path.join(revisionDir, "assets", "images")), false, "empty images[] must not create assets/images/");
    assert.equal(result.manifest.icons.phone.format, "svg");
    assert.equal(result.manifest.icons.phone.file, "assets/icons/phone.svg");

    // Malicious Playwright visual suggestion must be rejected before pickIcon
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [{ token: "phone", query: "phone", visual: true }],
        fonts: [],
      }),
    );
    await assert.rejects(
      () => runCli(["--revision", revisionDir, "--playwright"], {
        log: () => {},
        validateManifest,
        visualSelectIcon: async () => ({ enabled: true, suggested: "mdi:../evil?x=1" }),
        pickIcon: async () => ({ prefix: "mdi", name: "phone", source: "explicit" }),
        downloadIconSvg: async () => sampleSvg,
      }),
      /invalid iconSet/,
    );

    // Malicious pickIcon search fallback result must also be rejected before download
    await assert.rejects(
      () => runCli(["--revision", revisionDir], {
        log: () => {},
        validateManifest,
        pickIcon: async () => ({ prefix: "mdi", name: "../evil?x=1", source: "search" }),
        downloadIconSvg: async () => sampleSvg,
      }),
      /invalid iconSet/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli fails closed on a missing validator before creating asset directories or fetching icons", async () => {
  const dir = makeTempDir("gc-cli-failclosed-order-");
  try {
    const revisionDir = path.join(dir, "revision-001");
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [{ token: "phone", iconSet: "mdi:phone-outline" }],
        fonts: [],
        images: [{ id: "logo", file: "assets/images/logo.png" }],
      }),
    );

    let pickCalls = 0;
    let downloadCalls = 0;
    await assert.rejects(
      () => runCli(["--revision", revisionDir], {
        log: () => {},
        manifestOptions: { schemaValidateDir: path.join(dir, "no-such-schema-validate") },
        pickIcon: async () => {
          pickCalls += 1;
          return { prefix: "mdi", name: "phone-outline", source: "explicit" };
        },
        downloadIconSvg: async () => {
          downloadCalls += 1;
          return Buffer.from("<svg/>");
        },
      }),
      /npm run setup/,
    );
    assert.equal(pickCalls, 0, "no icon lookup may run before the validator is loaded");
    assert.equal(downloadCalls, 0, "no icon download may run before the validator is loaded");
    assert.equal(fs.existsSync(path.join(revisionDir, "assets")), false, "fail-closed run must not create assets/");
    assert.equal(fs.existsSync(path.join(revisionDir, "assets-manifest.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli checks the manifest before replacing icon or image files", async () => {
  const dir = makeTempDir("gc-cli-preflight-");
  try {
    const revisionDir = path.join(dir, "revision-001");
    fs.mkdirSync(path.join(revisionDir, "raw"), { recursive: true });
    fs.writeFileSync(path.join(revisionDir, "raw", "logo.png"), Buffer.from("LOGO"));
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [{ token: "phone", iconSet: "mdi:phone-outline", color: "#111111" }],
        fonts: [],
        images: [{ id: "logo", path: "raw/logo.png" }],
      }),
    );
    const firstSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#111111" d="M2 2 L22 22 Z"/></svg>');
    const secondSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#ff0000" d="M2 2 L22 22 Z"/></svg>');
    const pick = async () => ({ prefix: "mdi", name: "phone-outline", source: "explicit" });
    const validateManifest = await activeManifestValidator();
    await runCli(["--revision", revisionDir], {
      log: () => {},
      validateManifest,
      pickIcon: pick,
      downloadIconSvg: async () => firstSvg,
    });
    const iconPath = path.join(revisionDir, "assets", "icons", "phone.svg");
    const manifestPath = path.join(revisionDir, "assets-manifest.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    assert.deepEqual(fs.readFileSync(iconPath), firstSvg);
    fs.rmSync(path.join(revisionDir, "assets", "images", "logo.png"));

    await assert.rejects(
      () => runCli(["--revision", revisionDir], {
        log: () => {},
        validateManifest: () => ({ valid: false, errors: "data/fonts/body/weights must NOT have duplicate items" }),
        pickIcon: pick,
        downloadIconSvg: async () => secondSvg,
      }),
      /failed schema validation.*no asset files were changed/,
    );
    assert.deepEqual(fs.readFileSync(iconPath), firstSvg, "icon must not be replaced when the manifest is refused");
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(fs.existsSync(path.join(revisionDir, "assets", "images", "logo.png")), false, "no image is staged when the manifest is refused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli refuses a junctioned assets directory before creating anything in its target", async () => {
  const root = makeTempDir("gc-cli-assets-junction-");
  try {
    const outsideDir = path.join(root, "outside");
    const revisionDir = path.join(root, "revision-001");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(revisionDir, "assets"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({ icons: [], fonts: [] }),
    );
    await assert.rejects(
      () => runCli(["--revision", revisionDir], { log: () => {}, validateManifest: strictStructuralValidator }),
      /outside allowed directory/,
    );
    assert.deepEqual(fs.readdirSync(outsideDir), [], "nothing may be created through the junction");

    // A junction one level down (assets/fonts) is refused the same way.
    const fontsRev = path.join(root, "revision-002");
    fs.mkdirSync(path.join(fontsRev, "assets"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(fontsRev, "assets", "fonts"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(fontsRev, "asset-request.json"), JSON.stringify({ icons: [], fonts: [] }));
    await assert.rejects(
      () => runCli(["--revision", fontsRev], { log: () => {}, validateManifest: strictStructuralValidator }),
      /fonts output directory .*outside allowed directory/,
    );
    assert.equal(fs.existsSync(path.join(fontsRev, "assets-manifest.json")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("images[] names: dotted tokens, stem collisions, and provenance that is not a file", async () => {
  // A dot inside a token is not an extension unless it is an image extension.
  const [bare, withPath, explicit] = planImageEntries([
    { token: "header.portrait" },
    { token: "photo.portrait", path: "in/portrait.png" },
    { token: "logo.svg" },
  ]);
  assert.equal(bare.fileName, "header.portrait");
  assert.equal(bare.hasExtension, false);
  assert.equal(withPath.fileName, "photo.portrait.png");
  assert.equal(withPath.hasExtension, true);
  assert.equal(explicit.fileName, "logo.svg");
  assert.equal(explicit.hasExtension, true);

  // "logo" also answers to logo.png, so it collides with an entry named logo.png.
  assert.throws(
    () => planImageEntries([{ id: "logo" }, { file: "assets/images/logo.png" }]),
    /duplicate image destination filename "logo\.png"/,
  );
  assert.throws(
    () => planImageEntries([{ file: "assets/images/Logo.PNG" }, { id: "logo" }]),
    /duplicate image destination filename "logo"/,
  );
  // Two real extensions of one stem are two files.
  assert.equal(planImageEntries([{ token: "map.png" }, { token: "map.svg" }]).length, 2);
  // A dot that is not an image extension is part of the name in every branch.
  assert.deepEqual(
    planImageEntries([{ token: "header" }, { path: "refs/header.portrait" }]).map((p) => p.fileName),
    ["header", "header.portrait"],
  );
  assert.equal(planImageEntries([{ token: "logo" }, { file: "src/logo.v2" }])[1].hasExtension, false);
  // Locations are tried before provenance.
  assert.deepEqual(
    planImageEntries([{ id: "a", source: "s/a.png", file: "f/a.png", path: "p/a.png" }])[0].candidates,
    ["p/a.png", "f/a.png", "s/a.png"],
  );

  const root = makeTempDir("gc-img-names-");
  try {
    const revisionDir = path.join(root, "revision-001");
    const imagesDir = path.join(revisionDir, "assets", "images");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.writeFileSync(path.join(imagesDir, "header.portrait.png"), Buffer.from("PORTRAIT"));
    fs.writeFileSync(path.join(revisionDir, "crop-base.png"), Buffer.from("A FILE, NOT A DIRECTORY"));
    const logs = [];
    const results = await resolveImages(
      [
        { token: "header.portrait" },
        // Provenance that cannot be a file on this system: a "directory" under a
        // file name, and a segment longer than any file system allows.
        // On POSIX these lstat to ENOTDIR and ENAMETOOLONG; on Windows to ENOENT.
        { id: "crop", source: "crop-base.png/crop-top-right" },
        { id: "long", source: `${"x".repeat(300)}.png` },
      ],
      revisionDir,
      imagesDir,
      (m) => logs.push(m),
    );
    assert.deepEqual(results.map((r) => r.status), ["ok", "manual_drop_required", "manual_drop_required"]);
    assert.match(logs[0], /image "header\.portrait": ok -> assets\/images\/header\.portrait\.png/);

    // Only an image of the destination's type is copied; jpg and jpeg are one
    // type, and a destination without an extension never takes a non-image.
    fs.mkdirSync(path.join(revisionDir, "reference"), { recursive: true });
    fs.mkdirSync(path.join(revisionDir, "raw"), { recursive: true });
    fs.writeFileSync(path.join(revisionDir, "reference", "logo-crop.png"), Buffer.from("PNG-BYTES"));
    fs.writeFileSync(path.join(revisionDir, "raw", "mark.svg"), Buffer.from("<svg/>"));
    fs.writeFileSync(path.join(revisionDir, "raw", "pic.jpeg"), Buffer.from("JPEG-BYTES"));
    fs.writeFileSync(path.join(revisionDir, "raw", "brochure.pdf"), Buffer.from("%PDF-1.7"));
    fs.writeFileSync(path.join(revisionDir, "raw", "seal"), Buffer.from("NO-EXTENSION"));
    // A dangling junction: a link that points at nothing is a missing file.
    const goneDir = path.join(root, "gone");
    fs.mkdirSync(goneDir);
    fs.symlinkSync(goneDir, path.join(revisionDir, "raw", "dangling.png"), process.platform === "win32" ? "junction" : "dir");
    fs.rmSync(goneDir, { recursive: true });
    // Two links that point at each other, inside the revision: missing too.
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(path.join(revisionDir, "raw", "loop-b.png"), path.join(revisionDir, "raw", "loop-a.png"), linkType);
    fs.symlinkSync(path.join(revisionDir, "raw", "loop-a.png"), path.join(revisionDir, "raw", "loop-b.png"), linkType);
    // A directory sitting at the destination name, and a case-only clash
    // for an entry with no extension.
    fs.mkdirSync(path.join(imagesDir, "folder.png"));
    fs.writeFileSync(path.join(imagesDir, "Stamp.JPG"), Buffer.from("STAMP"));
    const typed = await resolveImages(
      [
        { id: "logo", file: "assets/images/logo.svg", source: "reference/logo-crop.png" },
        { id: "mark", file: "assets/images/mark.svg", path: "raw/mark.svg", source: "reference/logo-crop.png" },
        { id: "pic", file: "assets/images/pic.jpg", path: "raw/pic.jpeg" },
        { id: "dangle", source: "raw/dangling.png" },
        { id: "loop", source: "raw/loop-a.png" },
        { token: "brochure", path: "raw/brochure.pdf" },
        { id: "seal", path: "raw/seal" },
        { id: "folder", file: "assets/images/folder.png" },
        { id: "stamp" },
      ],
      revisionDir,
      imagesDir,
      (m) => logs.push(m),
    );
    assert.deepEqual(
      typed.map((r) => `${r.id}:${r.status}:${r.file}`),
      [
        "logo:manual_drop_required:assets/images/logo.svg",
        "mark:staged:assets/images/mark.svg",
        "pic:staged:assets/images/pic.jpg",
        "dangle:manual_drop_required:assets/images/dangle.png",
        "loop:manual_drop_required:assets/images/loop.png",
        "brochure:manual_drop_required:assets/images/brochure.{png,jpg,jpeg,svg,webp}",
        "seal:manual_drop_required:assets/images/seal.{png,jpg,jpeg,svg,webp}",
        "folder:manual_drop_required:assets/images/folder.png",
        "stamp:manual_drop_required:assets/images/stamp.jpg",
      ],
    );
    assert.equal(fs.existsSync(path.join(imagesDir, "logo.svg")), false, "PNG bytes must not land in a .svg");
    assert.deepEqual(fs.readFileSync(path.join(imagesDir, "mark.svg")), Buffer.from("<svg/>"));
    for (const name of ["brochure", "seal", "seal.png"]) {
      assert.equal(fs.existsSync(path.join(imagesDir, name)), false, `non-image bytes must not be staged as ${name}`);
    }
    if (process.platform !== "win32") {
      // A link whose target name is longer than the file system allows:
      // lstat succeeds, realpath gives ENAMETOOLONG. Missing, not fatal.
      fs.symlinkSync("x".repeat(300), path.join(revisionDir, "raw", "too-long.png"));
      const tooLong = await resolveImages([{ id: "toolong", source: "raw/too-long.png" }], revisionDir, imagesDir, () => {});
      assert.deepEqual(tooLong.map((r) => r.status), ["manual_drop_required"]);
    }
    assert.ok(logs.some((m) => /image "folder": manual_drop_required - assets\/images\/folder\.png is not a regular file/.test(m)));
    assert.ok(logs.some((m) => /image "stamp": manual_drop_required - assets\/images\/Stamp\.JPG differs only in case; rename it to assets\/images\/stamp\.jpg/.test(m)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runCli refuses a junctioned assets/images before any icon lookup", async () => {
  const root = makeTempDir("gc-cli-images-junction-");
  try {
    const outsideDir = path.join(root, "outside");
    const revisionDir = path.join(root, "revision-001");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(revisionDir, "assets"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(revisionDir, "assets", "images"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [{ token: "phone", iconSet: "mdi:phone-outline" }],
        fonts: [],
        images: [{ id: "logo" }],
      }),
    );
    let pickCalls = 0;
    await assert.rejects(
      () => runCli(["--revision", revisionDir], {
        log: () => {},
        validateManifest: strictStructuralValidator,
        pickIcon: async () => {
          pickCalls += 1;
          return { prefix: "mdi", name: "phone-outline", source: "explicit" };
        },
        downloadIconSvg: async () => Buffer.from("<svg/>"),
      }),
      /images output directory .*outside allowed directory/,
    );
    assert.equal(pickCalls, 0);
    assert.deepEqual(fs.readdirSync(outsideDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveImages rejects escaping symlinks/junctions (source & destination dir) and duplicate destination filenames", async () => {
  const root = makeTempDir("gc-img-symlink-");
  try {
    const outsideDir = path.join(root, "outside");
    const outsideFile = path.join(outsideDir, "secret.png");
    const revisionDir = path.join(root, "revision-001");
    const imagesDir = path.join(revisionDir, "assets", "images");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(revisionDir, "raw"), { recursive: true });
    fs.writeFileSync(outsideFile, Buffer.from("SECRET"));

    // 1. Source escaping via directory junction (Windows unprivileged) / symlink (POSIX)
    const linkDir = path.join(revisionDir, "raw", "linked");
    fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    await assert.rejects(
      () => resolveImages(
        [{ id: "escape", source: "raw/linked/secret.png" }],
        revisionDir,
        imagesDir,
        () => {},
      ),
      /symlink escaping|outside allowed directory/i,
    );
    assert.equal(fs.existsSync(path.join(imagesDir, "escape.png")), false);

    // 2. Duplicate derived destination filenames rejected case-insensitively
    await assert.rejects(
      () => resolveImages(
        [
          { path: "a/Photo.png" },
          { path: "b/photo.png" },
        ],
        revisionDir,
        imagesDir,
        () => {},
      ),
      /duplicate image destination filename/i,
    );

    // 3. Escaping destination directory (assets/images symlinked outside revisionDir) rejected
    const escapingRev = path.join(root, "revision-escape-dest");
    fs.mkdirSync(path.join(escapingRev, "assets"), { recursive: true });
    const escapingImagesDir = path.join(escapingRev, "assets", "images");
    fs.symlinkSync(outsideDir, escapingImagesDir, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(
      () => resolveImages(
        [{ id: "logo", file: "assets/images/logo.png" }],
        escapingRev,
        escapingImagesDir,
        () => {},
      ),
      /outside allowed directory/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
