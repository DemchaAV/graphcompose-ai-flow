/**
 * scripts/lib/input-validation.mjs — shared allow-list validators and safe
 * cross-platform process spawning for GraphCompose AI Template Flow.
 *
 * Every CLI entry point and MCP tool accepts identifiers, versions, and file
 * paths from agents or callers. Validating them through one module keeps
 * path-traversal and Windows `cmd.exe` injection defences consistent across
 * scripts instead of re-implementing ad-hoc regexes per command.
 *
 * Contract exports:
 *   - `InputValidationError`
 *   - `validateRevisionId(value, label?)`
 *   - `validateTemplateId(value, label?)`
 *   - `validateProjectId(value, label?)`
 *   - `validateBuildVersion(value, label?)`
 *   - `validateVersionLine(value, label?)`
 *   - `validateOutputSuffix(value, label?)`
 *   - `assertPathInside(baseDir, targetPath, options?)`
 *   - `validateSafePath(filePath, options?)`
 *   - `assertNoCmdMetachars(value, label?)`
 *   - `resolveNpmCliPath(options?)`
 *   - `prepareToolSpawn(command, args?, options?)`
 *   - `spawnToolSync(command, args?, options?)`
 *   - `runSafeCommand(command, args?, options?)`
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Strict revision directory identifier: `revision-<digits>`. */
export const REVISION_ID_PATTERN = /^revision-\d+$/;

/** Strict single-segment template bundle identifier (no separators, no `..`). */
export const TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Strict single-segment project identifier (aligned with workspace.mjs). */
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Strict semantic version with optional prerelease (e.g. `2.2.1-SNAPSHOT`, `2.3.0-rc.1`). */
export const BUILD_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;

/** Strict GraphCompose minor line (e.g. `2.2`, `2.3`). */
export const VERSION_LINE_PATTERN = /^\d+\.\d+$/;

/** Strict render output filename suffix (empty string allowed separately). */
export const OUTPUT_SUFFIX_PATTERN = /^[A-Za-z0-9._-]+$/;

/** ASCII control characters including NUL, CR, LF. */
export const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/**
 * Characters with special meaning to Windows `cmd.exe` / batch files (`.cmd`/`.bat`),
 * plus ASCII control characters. Rejecting these before invoking a `.cmd` shim
 * prevents command chaining (`&`, `|`), redirection (`<`, `>`), caret escapes (`^`),
 * environment/delayed variable expansion (`%`, `!`), quote breakout (`"`),
 * backticks, and newline injection.
 */
export const CMD_METACHAR_PATTERN = /[\x00-\x1f\x7f&|<>^%!"`]/;

const MAX_ID_LENGTH = 128;
const MAX_VERSION_LENGTH = 64;
const MAX_SUFFIX_LENGTH = 64;

/**
 * Thrown whenever an untrusted identifier, version, path, or process argument
 * fails an allow-list or containment check.
 */
export class InputValidationError extends Error {
  /**
   * @param {string} message
   * @param {{ field?: string|null, code?: string }} [options]
   */
  constructor(message, { field = null, code = "INVALID_INPUT" } = {}) {
    super(message);
    this.name = "InputValidationError";
    this.field = field;
    this.code = code;
  }
}

/**
 * Validate a revision identifier (`/^revision-\d+$/`).
 *
 * @param {unknown} value
 * @param {string} [label="revisionId"]
 * @returns {string}
 */
export function validateRevisionId(value, label = "revisionId") {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || !REVISION_ID_PATTERN.test(value)) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected format "revision-<digits>" (e.g. "revision-001")`,
      { field: label, code: "INVALID_REVISION_ID" },
    );
  }
  return value;
}

/**
 * Validate a template bundle identifier (single path segment, no traversal or metacharacters).
 *
 * @param {unknown} value
 * @param {string} [label="templateId"]
 * @returns {string}
 */
export function validateTemplateId(value, label = "templateId") {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    value.includes("..") ||
    value.endsWith(".") ||
    !TEMPLATE_ID_PATTERN.test(value)
  ) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected a single identifier of letters, digits, dots, dashes or underscores starting with a letter or digit (no "..", trailing ".", path separators, whitespace, or shell metacharacters)`,
      { field: label, code: "INVALID_TEMPLATE_ID" },
    );
  }
  return value;
}

/**
 * Validate a workspace project identifier (single path segment, no traversal or metacharacters).
 *
 * @param {unknown} value
 * @param {string} [label="projectId"]
 * @returns {string}
 */
export function validateProjectId(value, label = "projectId") {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    value.includes("..") ||
    value.endsWith(".") ||
    !PROJECT_ID_PATTERN.test(value)
  ) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected a single identifier of letters, digits, dots, dashes or underscores starting with a letter or digit (no "..", trailing ".", path separators, whitespace, or shell metacharacters)`,
      { field: label, code: "INVALID_PROJECT_ID" },
    );
  }
  return value;
}

/**
 * Validate a Maven/GraphCompose build version string (`X.Y.Z` with optional safe prerelease).
 *
 * Rejects `-D...` property injection, path traversal, whitespace, and shell metacharacters.
 *
 * @param {unknown} value
 * @param {string} [label="buildVersion"]
 * @returns {string}
 */
export function validateBuildVersion(value, label = "buildVersion") {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_VERSION_LENGTH ||
    value.includes("..") ||
    !BUILD_VERSION_PATTERN.test(value)
  ) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected semantic version X.Y.Z with optional prerelease (e.g. "2.2.1" or "2.2.1-SNAPSHOT")`,
      { field: label, code: "INVALID_BUILD_VERSION" },
    );
  }
  return value;
}

/**
 * Validate a GraphCompose minor line (`X.Y`, e.g. `2.2`).
 *
 * @param {unknown} value
 * @param {string} [label="version"]
 * @returns {string}
 */
export function validateVersionLine(value, label = "version") {
  if (typeof value !== "string" || value.length > MAX_VERSION_LENGTH || !VERSION_LINE_PATTERN.test(value)) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected GraphCompose line X.Y (e.g. "2.2")`,
      { field: label, code: "INVALID_VERSION_LINE" },
    );
  }
  return value;
}

/**
 * Validate an output filename suffix (empty string or `[A-Za-z0-9._-]+`, no separators or `..`).
 *
 * @param {unknown} value
 * @param {string} [label="outputSuffix"]
 * @returns {string}
 */
export function validateOutputSuffix(value, label = "outputSuffix") {
  if (typeof value !== "string") {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected a string`,
      { field: label, code: "INVALID_OUTPUT_SUFFIX" },
    );
  }
  if (value === "") return "";
  if (
    value.length > MAX_SUFFIX_LENGTH ||
    value === "." ||
    value.includes("..") ||
    !OUTPUT_SUFFIX_PATTERN.test(value)
  ) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected empty string or characters from [A-Za-z0-9._-] without path separators or ".."`,
      { field: label, code: "INVALID_OUTPUT_SUFFIX" },
    );
  }
  return value;
}

/**
 * Assert that a raw path string contains no NUL bytes or ASCII control characters.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function assertRawPathString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(value)} — expected a non-empty path string`,
      { field: label, code: "INVALID_PATH" },
    );
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new InputValidationError(
      `invalid ${label} — path must not contain NUL bytes or control characters`,
      { field: label, code: "INVALID_PATH" },
    );
  }
  return value;
}

function isRelativeEscape(rel, allowEqual) {
  return (
    (!allowEqual && rel === "") ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  );
}

/**
 * Resolve symlinks/junctions on the deepest existing ancestor of `targetPath`,
 * re-attaching any non-existent trailing path segments.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function resolveRealPathPreservingMissing(targetPath) {
  let current = path.resolve(targetPath);
  const missing = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        // Distinguish a dangling symlink at `current` from a genuinely absent path.
        try {
          const stat = fs.lstatSync(current);
          if (stat.isSymbolicLink()) {
            throw new InputValidationError(
              `dangling symlink at ${current} cannot be verified for containment`,
              { code: "PATH_TRAVERSAL" },
            );
          }
        } catch (lstatErr) {
          if (lstatErr instanceof InputValidationError) throw lstatErr;
        }
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(targetPath);
        missing.push(path.basename(current));
        current = parent;
        continue;
      }
      throw new InputValidationError(
        `cannot resolve real path for ${current}: ${err instanceof Error ? err.message : String(err)}`,
        { code: "PATH_TRAVERSAL" },
      );
    }
  }
}

/**
 * Verify that `targetPath` resolves inside `baseDir` (cross-platform, including
 * Windows drives and symlinks/directory junctions when `baseDir` exists).
 *
 * @param {string} baseDir
 * @param {string} targetPath
 * @param {{ label?: string, allowEqual?: boolean, resolveSymlinks?: boolean }} [options]
 * @returns {string} the resolved absolute target path
 */
export function assertPathInside(
  baseDir,
  targetPath,
  { label = "path", allowEqual = true, resolveSymlinks = true } = {},
) {
  assertRawPathString(baseDir, `${label} baseDir`);
  assertRawPathString(targetPath, label);

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);

  if (isRelativeEscape(rel, allowEqual)) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(targetPath)} — resolves outside allowed base directory ${resolvedBase}`,
      { field: label, code: "PATH_TRAVERSAL" },
    );
  }

  if (resolveSymlinks && fs.existsSync(resolvedBase)) {
    const realBase = fs.realpathSync(resolvedBase);
    const realTarget = resolveRealPathPreservingMissing(resolvedTarget);
    const realRel = path.relative(realBase, realTarget);
    if (isRelativeEscape(realRel, allowEqual)) {
      throw new InputValidationError(
        `invalid ${label} ${JSON.stringify(targetPath)} — symlink/junction resolves outside allowed base directory ${realBase}`,
        { field: label, code: "PATH_TRAVERSAL" },
      );
    }
  }
  return resolvedTarget;
}

/**
 * Validate a filesystem path against NUL bytes, control characters, relative-path
 * policy, and optional containment inside `baseDir`.
 *
 * When `baseDir` is provided, returns the resolved absolute path inside `baseDir`.
 * When `baseDir` is omitted, returns the validated `filePath` as given.
 *
 * @param {unknown} filePath
 * @param {{ baseDir?: string|null, allowRelative?: boolean, allowEqual?: boolean, resolveSymlinks?: boolean, label?: string }} [options]
 * @returns {string}
 */
export function validateSafePath(
  filePath,
  { baseDir = null, allowRelative = true, allowEqual = true, resolveSymlinks = true, label = "path" } = {},
) {
  const checked = assertRawPathString(filePath, label);
  if (!allowRelative && !path.isAbsolute(checked)) {
    throw new InputValidationError(
      `invalid ${label} ${JSON.stringify(checked)} — expected an absolute path`,
      { field: label, code: "INVALID_PATH" },
    );
  }
  if (baseDir !== null && baseDir !== undefined) {
    return assertPathInside(baseDir, checked, { label, allowEqual, resolveSymlinks });
  }
  return checked;
}

/**
 * Reject any character that Windows `cmd.exe` or `.cmd`/`.bat` batch parsing treats
 * as a command/redirection/expansion metacharacter or control character.
 *
 * @param {unknown} value
 * @param {string} [label="argument"]
 * @returns {string}
 */
export function assertNoCmdMetachars(value, label = "argument") {
  if (typeof value !== "string") {
    throw new InputValidationError(
      `invalid ${label} — expected a string`,
      { field: label, code: "INVALID_ARGUMENT" },
    );
  }
  if (CMD_METACHAR_PATTERN.test(value)) {
    throw new InputValidationError(
      `unsafe ${label} ${JSON.stringify(value)} — contains Windows cmd.exe metacharacters or control characters`,
      { field: label, code: "UNSAFE_CMD_ARG" },
    );
  }
  return value;
}

/**
 * Quote one token for `cmd.exe /d /s /c "<tokens>"` after `assertNoCmdMetachars`
 * has already rejected quotes, control chars, and shell operators.
 *
 * Batch files treat `=`, `,`, `;`, whitespace, and parentheses as delimiters unless
 * quoted, and Windows `CommandLineToArgvW` interprets a trailing `\` before `"` as
 * an escaped quote.
 *
 * @param {string} token
 * @returns {string}
 */
function quoteWinCmdToken(token) {
  if (token === "") return '""';
  if (/[\s=,;()]/.test(token)) {
    return `"${token.replace(/\\+$/, "$&$&")}"`;
  }
  return token;
}

/**
 * Locate `npm-cli.js` so `npm` can be executed directly via `node` with `shell: false`,
 * avoiding `npm.cmd` and `cmd.exe` entirely on Windows.
 *
 * @param {{ env?: NodeJS.ProcessEnv, execPath?: string, existsSync?: (p: string) => boolean }} [options]
 * @returns {string|null}
 */
export function resolveNpmCliPath({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  existsSync = fs.existsSync,
} = {}) {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const fromEnv = env?.npm_execpath;
  if (
    typeof fromEnv === "string" &&
    fromEnv.trim() !== "" &&
    !CONTROL_CHAR_PATTERN.test(fromEnv) &&
    /\.(?:c|m)?js$/i.test(fromEnv) &&
    pathImpl.basename(fromEnv).toLowerCase().startsWith("npm") &&
    existsSync(fromEnv)
  ) {
    return fromEnv;
  }

  const nodeDir = pathImpl.dirname(execPath);
  const candidates = [
    pathImpl.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    pathImpl.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Plan a safe `spawnSync` invocation for a tool command across POSIX and Windows.
 *
 * Rules:
 *   1. Native executables (`java`, `javac`, `magick`, `convert`, `node`, `*.exe`,
 *      and every command on non-Windows) ALWAYS run with `shell: false`.
 *   2. On Windows, `npm` / `npm.cmd` resolves `npm-cli.js` and invokes `node`
 *      directly with `shell: false` (no `cmd.exe`, no DEP0190).
 *   3. On Windows, `.cmd`/`.bat` shims (such as `mvn` / `mvn.cmd`, which Node
 *      20.12.2+ refuses with `EINVAL` under `shell: false` per CVE-2024-27980)
 *      have every argument strictly checked with `assertNoCmdMetachars` before
 *      being dispatched through `cmd.exe /d /s /c` with `shell: false` and
 *      `windowsVerbatimArguments: true`.
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, execPath?: string, existsSync?: (p: string) => boolean }} [options]
 * @returns {{ command: string, args: string[], options: { shell: false, windowsVerbatimArguments?: boolean }, mode: "direct" | "npm-node" | "win-cmd-shim" }}
 */
export function prepareToolSpawn(
  command,
  args = [],
  {
    platform = process.platform,
    env = process.env,
    execPath = process.execPath,
    existsSync = fs.existsSync,
  } = {},
) {
  assertRawPathString(command, "command");
  if (!Array.isArray(args)) {
    throw new InputValidationError("invalid args — expected an array of strings", {
      field: "args",
      code: "INVALID_ARGUMENT",
    });
  }
  const normalizedArgs = args.map((arg, index) => {
    if (typeof arg !== "string") {
      throw new InputValidationError(`invalid args[${index}] — expected a string`, {
        field: `args[${index}]`,
        code: "INVALID_ARGUMENT",
      });
    }
    if (arg.includes("\0")) {
      throw new InputValidationError(`invalid args[${index}] — must not contain NUL bytes`, {
        field: `args[${index}]`,
        code: "INVALID_ARGUMENT",
      });
    }
    return arg;
  });

  if (platform !== "win32") {
    return {
      command,
      args: normalizedArgs,
      options: { shell: false },
      mode: "direct",
    };
  }

  const base = path.win32.basename(command).toLowerCase();
  const isBareCommand = !command.includes("/") && !command.includes("\\");

  // Prefer executing npm-cli.js directly under Node with shell: false for bare
  // `npm` / `npm.cmd` invocations (respect explicit caller paths if provided).
  if (isBareCommand && (base === "npm" || base === "npm.cmd" || base === "npm.bat")) {
    const npmCli = resolveNpmCliPath({ platform, env, execPath, existsSync });
    if (npmCli) {
      return {
        command: execPath,
        args: [npmCli, ...normalizedArgs],
        options: { shell: false },
        mode: "npm-node",
      };
    }
  }

  const isBatchShim =
    (isBareCommand && (base === "mvn" || base === "npm")) ||
    /\.(cmd|bat)$/i.test(base);

  if (isBatchShim) {
    // Keep bare `mvn` / `npm` unsuffixed so cmd.exe resolves .exe/.cmd/.bat via PATHEXT.
    assertNoCmdMetachars(command, "command");
    normalizedArgs.forEach((arg, index) => assertNoCmdMetachars(arg, `args[${index}]`));

    const inner = [quoteWinCmdToken(command), ...normalizedArgs.map(quoteWinCmdToken)].join(" ");
    const cmdExe = path.win32.join(env?.SystemRoot || env?.WINDIR || "C:\\Windows", "System32", "cmd.exe");
    return {
      command: cmdExe,
      args: ["/d", "/s", "/c", `"${inner}"`],
      options: { shell: false, windowsVerbatimArguments: true },
      mode: "win-cmd-shim",
    };
  }

  return {
    command,
    args: normalizedArgs,
    options: { shell: false },
    mode: "direct",
  };
}

/**
 * Safely execute a tool synchronously with `shell: false` (never passing user
 * arguments through an unvalidated shell).
 *
 * Drop-in replacement for `child_process.spawnSync` that ignores any caller
 * attempt to enable `shell: true`.
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @param {import("node:child_process").SpawnSyncOptions & { platform?: NodeJS.Platform }} [options={}]
 * @returns {import("node:child_process").SpawnSyncReturns<string | Buffer>}
 */
export function spawnToolSync(command, args = [], options = {}) {
  const { platform, shell: _ignoredShell, ...spawnOptions } = options ?? {};
  const plan = prepareToolSpawn(command, args, {
    platform: platform ?? process.platform,
    env: spawnOptions.env ?? process.env,
  });
  return spawnSync(plan.command, plan.args, {
    ...spawnOptions,
    ...plan.options,
    shell: false,
  });
}

/**
 * Convenience wrapper around `spawnToolSync` that also exposes an `ok` boolean.
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @param {import("node:child_process").SpawnSyncOptions & { platform?: NodeJS.Platform }} [options={}]
 * @returns {import("node:child_process").SpawnSyncReturns<string | Buffer> & { ok: boolean }}
 */
export function runSafeCommand(command, args = [], options = {}) {
  const result = spawnToolSync(command, args, options);
  return {
    ...result,
    ok: !result.error && result.status === 0,
  };
}
