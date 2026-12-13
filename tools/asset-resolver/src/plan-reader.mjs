/**
 * Read and validate an asset-request.json file.
 *
 * The Architecture Mapper agent produces this file alongside
 * architecture-plan.md to enumerate every icon, font role, and non-icon
 * image the template needs. The asset-resolver reads it back, downloads icons,
 * validates fonts, checks/stages local images, and writes the matching
 * assets-manifest.json.
 *
 * Validation is intentionally strict: bad shapes, path-traversal tokens,
 * Windows reserved device names, and unsafe Iconify identifiers fail loudly
 * before any filesystem or network operation runs.
 */

import fs from "node:fs/promises";
import path from "node:path";

/**
 * Safe single-segment filename/token identifier: starts with ASCII
 * alphanumeric, up to 128 chars total, allowing only `[a-zA-Z0-9._-]`.
 */
export const SAFE_TOKEN_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * Safe Iconify prefix or icon name segment (no path separators, dots, query
 * or fragment characters, percent encoding, or whitespace).
 */
export const SAFE_ICONIFY_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/**
 * Windows reserved device names (forbidden as bare names or as stems before
 * the first dot, case-insensitively).
 */
export const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Hex colour pattern matching schemas/assets-manifest.schema.json (`#RRGGBB` or
 * `#RRGGBBAA`), preventing Iconify query-string injection via `icon.color`.
 */
export const SAFE_HEX_COLOR_REGEX = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a safe single-segment token or identifier (`icon.token`,
 * `font.role`, image identifier, or output filename).
 *
 * Rejects path separators (`/`, `\`), `..`, trailing `.`, colons, NUL/control
 * characters, whitespace, non-ASCII / shell-unsafe punctuation, and Windows
 * reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`,
 * `LPT1`-`LPT9`, with or without extensions).
 *
 * @param {unknown} value
 * @param {string} [label]
 * @returns {string}
 */
export function validateSafeToken(value, label = "token") {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`invalid ${label}: must be a non-empty string`);
  }
  if (value.includes("\0") || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`invalid ${label} ${JSON.stringify(value)}: control characters and NUL bytes are not allowed`);
  }
  if (value.includes("..")) {
    throw new Error(`invalid ${label} "${value}": ".." sequence is not allowed`);
  }
  if (value.endsWith(".")) {
    throw new Error(`invalid ${label} "${value}": trailing "." is not allowed`);
  }
  if (!SAFE_TOKEN_REGEX.test(value)) {
    throw new Error(
      `invalid ${label} "${value}": must match ${SAFE_TOKEN_REGEX} (safe ASCII identifier without path separators or whitespace)`,
    );
  }
  const stem = value.split(".")[0];
  if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
    throw new Error(`invalid ${label} "${value}": "${stem}" is a reserved Windows device name`);
  }
  return value;
}

/**
 * Validate a font role identifier (`font.role`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function validateFontRole(value) {
  return validateSafeToken(value, "font role");
}

/**
 * Validate an Iconify `prefix:name` identifier so neither segment can inject
 * path traversal, URL query/fragment tokens, or whitespace.
 *
 * @param {unknown} value
 * @param {string} [contextLabel]
 * @returns {{ prefix: string, name: string }}
 */
export function validateIconSet(value, contextLabel = "iconSet") {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${contextLabel}: iconSet must be a non-empty "prefix:name" string`);
  }
  if (value.includes("\0") || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${contextLabel}: iconSet contains disallowed control characters`);
  }
  const parts = value.split(":");
  if (parts.length !== 2) {
    throw new Error(`${contextLabel}: iconSet must be "prefix:name", got "${value}"`);
  }
  const [prefix, name] = parts;
  if (!SAFE_ICONIFY_SEGMENT_REGEX.test(prefix) || !SAFE_ICONIFY_SEGMENT_REGEX.test(name)) {
    throw new Error(
      `${contextLabel}: invalid iconSet "${value}" — prefix and name must match ${SAFE_ICONIFY_SEGMENT_REGEX}`,
    );
  }
  return { prefix, name };
}

/**
 * Validate an Iconify set prefix (used in `preferredSets`).
 *
 * @param {unknown} value
 * @param {string} [contextLabel]
 * @returns {string}
 */
export function validateIconifyPrefix(value, contextLabel = "preferredSets entry") {
  if (typeof value !== "string" || !SAFE_ICONIFY_SEGMENT_REGEX.test(value)) {
    throw new Error(
      `${contextLabel}: invalid icon set prefix ${JSON.stringify(value)} — must match ${SAFE_ICONIFY_SEGMENT_REGEX}`,
    );
  }
  return value;
}

/**
 * Validate a relative POSIX-style local asset path (`file` / `source` / `path`
 * on an `images[]` entry).
 *
 * Rejects NUL bytes, control characters, leading/trailing whitespace,
 * backslashes, drive letters/colons (`C:`), absolute paths, empty segments,
 * `..` traversal segments, trailing dots on segments, and Windows reserved
 * device names.
 *
 * @param {unknown} value
 * @param {string} [label]
 * @returns {string}
 */
export function validateRelativeAssetPath(value, label = "asset path") {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`invalid ${label}: must be a non-empty relative path string`);
  }
  if (value.includes("\0") || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`invalid ${label} ${JSON.stringify(value)}: control characters and NUL bytes are not allowed`);
  }
  if (value.trim() !== value) {
    throw new Error(`invalid ${label} "${value}": leading or trailing whitespace is not allowed`);
  }
  if (value.includes("\\")) {
    throw new Error(`invalid ${label} "${value}": backslashes are not allowed; use forward-slash relative paths`);
  }
  if (/^[a-zA-Z]:/.test(value) || value.includes(":")) {
    throw new Error(`invalid ${label} "${value}": drive letters and colons are not allowed`);
  }
  if (value.startsWith("/") || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new Error(`invalid ${label} "${value}": absolute paths are not allowed`);
  }

  const segments = value.split("/");
  if (segments[segments.length - 1] === ".") {
    throw new Error(`invalid ${label} "${value}": path must name a file, not "."`);
  }
  let meaningfulSegments = 0;
  for (const segment of segments) {
    if (segment === "") {
      throw new Error(`invalid ${label} "${value}": empty path segment or trailing slash is not allowed`);
    }
    if (segment.trim() !== segment) {
      throw new Error(`invalid ${label} "${value}": path segment "${segment}" must not have leading or trailing whitespace`);
    }
    if (segment === "..") {
      throw new Error(`invalid ${label} "${value}": path traversal ("..") is not allowed`);
    }
    if (segment === ".") {
      continue;
    }
    if (segment.endsWith(".") || segment.replace(/[ .]+$/, "") === "") {
      throw new Error(`invalid ${label} "${value}": path segment "${segment}" must not end with "."`);
    }
    const stem = segment.split(".")[0].trimEnd();
    if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
      throw new Error(`invalid ${label} "${value}": "${stem}" is a reserved Windows device name`);
    }
    meaningfulSegments += 1;
  }

  if (meaningfulSegments === 0) {
    throw new Error(`invalid ${label} "${value}": path must name a file`);
  }
  return value;
}

/**
 * Defense-in-depth containment check: assert that `targetPath` resolves
 * strictly inside `baseDir` (neither equal to `baseDir` nor escaping above it
 * or onto another drive).
 *
 * @param {string} targetPath
 * @param {string} baseDir
 * @param {string} [label]
 * @returns {string} resolved target path
 */
export function assertPathInsideDir(targetPath, baseDir, label = "path") {
  if (typeof targetPath !== "string" || targetPath.length === 0) {
    throw new Error(`invalid ${label}: target path must be a non-empty string`);
  }
  if (typeof baseDir !== "string" || baseDir.length === 0) {
    throw new Error(`invalid ${label}: base directory must be a non-empty string`);
  }
  if (targetPath.includes("\0") || baseDir.includes("\0")) {
    throw new Error(`invalid ${label}: NUL byte is not allowed in paths`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    rel === ""
    || rel === ".."
    || rel.startsWith(`..${path.sep}`)
    || rel.startsWith("../")
    || rel.startsWith("..\\")
    || path.isAbsolute(rel)
  ) {
    throw new Error(`${label} "${targetPath}" resolves outside allowed directory "${resolvedBase}"`);
  }
  return resolvedTarget;
}

/**
 * @returns {Promise<{
 *   icons: Array<{token:string, query?:string, iconSet?:string,
 *                  preferredSets?:string[], size?:number|null, pointSize?:number,
 *                  color?:string, visual?:boolean}>,
 *   fonts: Array<{role:string, family:string, weights?:number[],
 *                 source?:string}>,
 *   images: Array<Record<string, unknown>>
 * }>}
 */
export async function readAssetRequest(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`asset-request.json is not valid JSON at ${filePath}: ${cause.message}`);
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`asset-request.json must be a JSON object at ${filePath}`);
  }

  if (parsed.icons !== undefined && !Array.isArray(parsed.icons)) {
    throw new Error(`asset-request.json "icons" must be an array at ${filePath}`);
  }
  if (parsed.fonts !== undefined && !Array.isArray(parsed.fonts)) {
    throw new Error(`asset-request.json "fonts" must be an array at ${filePath}`);
  }
  if (parsed.images !== undefined && !Array.isArray(parsed.images)) {
    throw new Error(`asset-request.json "images" must be an array at ${filePath}`);
  }

  const icons = parsed.icons ?? [];
  const fonts = parsed.fonts ?? [];
  const images = parsed.images ?? [];

  const seenIconTokens = new Set();
  for (const icon of icons) {
    if (!icon || typeof icon !== "object" || Array.isArray(icon)) {
      throw new Error(`icon entry must be an object: ${JSON.stringify(icon)}`);
    }
    if (typeof icon.token !== "string" || icon.token.trim() === "") {
      throw new Error(`icon entry missing "token": ${JSON.stringify(icon)}`);
    }
    validateSafeToken(icon.token, "icon token");
    const foldedToken = icon.token.toLowerCase();
    if (seenIconTokens.has(foldedToken)) {
      throw new Error(`duplicate icon token "${icon.token}"`);
    }
    seenIconTokens.add(foldedToken);
    if (icon.iconSet !== undefined && icon.iconSet !== null) {
      validateIconSet(icon.iconSet, `icon "${icon.token}"`);
    }
    if (icon.color !== undefined && icon.color !== null) {
      if (typeof icon.color !== "string" || !SAFE_HEX_COLOR_REGEX.test(icon.color)) {
        throw new Error(
          `icon "${icon.token}": invalid color ${JSON.stringify(icon.color)} — must match ${SAFE_HEX_COLOR_REGEX}`,
        );
      }
    }
    if (icon.preferredSets !== undefined) {
      if (!Array.isArray(icon.preferredSets)) {
        throw new Error(`icon "${icon.token}": preferredSets must be an array`);
      }
      for (const prefix of icon.preferredSets) {
        validateIconifyPrefix(prefix, `icon "${icon.token}" preferredSets`);
      }
    }
  }

  const seenFontRoles = new Set();
  for (const font of fonts) {
    if (!font || typeof font !== "object" || Array.isArray(font)) {
      throw new Error(`font entry must be an object: ${JSON.stringify(font)}`);
    }
    if (typeof font.role !== "string" || font.role.trim() === "") {
      throw new Error(`font entry missing "role": ${JSON.stringify(font)}`);
    }
    validateFontRole(font.role);
    if (seenFontRoles.has(font.role)) {
      throw new Error(`duplicate font role "${font.role}"`);
    }
    seenFontRoles.add(font.role);
    if (typeof font.family !== "string" || font.family.trim() === "") {
      throw new Error(`font "${font.role}": missing "family"`);
    }
  }

  // Validates every entry and derives every destination name up front, so a
  // bad or colliding image fails the run before any icon is fetched.
  planImageEntries(images);

  return { icons, fonts, images };
}

/**
 * Image extensions accepted for a dropped file when an `images[]` entry names
 * no extension of its own.
 */
export const IMAGE_EXTENSIONS = Object.freeze(["png", "jpg", "jpeg", "svg", "webp"]);

const SAFE_FORMAT_EXT_RE = /^[a-zA-Z0-9]{1,10}$/;

function isSafeRelativeAssetPath(value) {
  try {
    validateRelativeAssetPath(value);
    return true;
  } catch {
    return false;
  }
}

function safeExtension(relPath) {
  const ext = path.posix.extname(relPath).slice(1);
  return ext && SAFE_FORMAT_EXT_RE.test(ext) ? ext : null;
}

/**
 * The name's extension when it is a known image extension, else null. Image
 * tokens such as `header.portrait` carry a dot that is not an extension.
 */
function imageExtension(name) {
  const ext = path.posix.extname(name).slice(1).toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext) ? ext : null;
}

function stemOf(name) {
  const ext = path.posix.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

function isSafeToken(value) {
  try {
    validateSafeToken(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate `images[]` and decide where each entry lands under
 * `<revision>/assets/images/`.
 *
 * `file` and `path` are locations and are held to
 * {@link validateRelativeAssetPath}; a bad one fails the request. `source` is
 * provenance in the request contract ("user-supplied", a URL, "reference crop:
 * top-right") and is only used as a place to copy from when it is itself a safe
 * relative path; otherwise it is ignored and never read.
 *
 * @param {unknown[]} images
 * @returns {Array<{ entry: Record<string, unknown>, index: number, displayId: string,
 *                   fileName: string, hasExtension: boolean, candidates: string[] }>}
 */
export function planImageEntries(images) {
  const seenImageIds = new Set();
  const seenDestFiles = new Set();
  const seenStems = new Set();
  const seenBareNames = new Set();
  const plans = [];
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    if (!image || typeof image !== "object" || Array.isArray(image)) {
      throw new Error(`image entry #${index} must be an object: ${JSON.stringify(image)}`);
    }
    if (image.token !== undefined) {
      validateSafeToken(image.token, `image #${index} token`);
    }
    if (image.id !== undefined) {
      validateSafeToken(image.id, `image #${index} id`);
    }
    if (image.token === undefined && image.id === undefined && image.name !== undefined) {
      validateSafeToken(image.name, `image #${index} name`);
    }

    const identifier = image.token ?? image.id ?? image.name ?? null;
    if (identifier !== null) {
      const foldedId = identifier.toLowerCase();
      if (seenImageIds.has(foldedId)) {
        throw new Error(`duplicate image identifier "${identifier}"`);
      }
      seenImageIds.add(foldedId);
    }

    const displayId = identifier ?? `image-${index + 1}`;
    const imageLabel = identifier !== null ? `image "${identifier}"` : `image #${index}`;
    for (const pathField of ["file", "path"]) {
      if (image[pathField] !== undefined && image[pathField] !== null) {
        validateRelativeAssetPath(image[pathField], `${imageLabel} "${pathField}"`);
      }
    }
    if (typeof image.file === "string") {
      validateSafeToken(path.posix.basename(image.file), `${imageLabel} filename`);
    }
    const source = typeof image.source === "string" && isSafeRelativeAssetPath(image.source)
      ? image.source
      : null;

    const candidates = [];
    for (const value of [source, image.path, image.file]) {
      if (typeof value === "string" && !candidates.includes(value)) {
        candidates.push(value);
      }
    }

    let fileName;
    let hasExtension;
    if (typeof image.file === "string") {
      fileName = path.posix.basename(image.file);
      hasExtension = safeExtension(fileName) !== null;
    } else if (identifier !== null) {
      const derived = imageExtension(identifier)
        ? null
        : (safeExtension(image.path ?? "") ?? (source ? safeExtension(source) : null)
          ?? (typeof image.format === "string" && SAFE_FORMAT_EXT_RE.test(image.format.trim())
            ? image.format.trim().toLowerCase()
            : null));
      fileName = validateSafeToken(derived ? `${identifier}.${derived}` : identifier, `${imageLabel} filename`);
      hasExtension = imageExtension(identifier) !== null || derived !== null;
    } else if (typeof image.path === "string") {
      fileName = validateSafeToken(path.posix.basename(image.path), `${imageLabel} filename`);
      hasExtension = safeExtension(fileName) !== null;
    } else if (source && isSafeToken(path.posix.basename(source))) {
      fileName = path.posix.basename(source);
      hasExtension = safeExtension(fileName) !== null;
    } else {
      fileName = `image-${index + 1}`;
      hasExtension = false;
    }

    // An entry without an extension also answers to <name>.png etc., so it
    // collides with any other entry whose name has that stem.
    const foldedDest = fileName.toLowerCase();
    const foldedStem = hasExtension ? stemOf(fileName).toLowerCase() : foldedDest;
    if (
      seenDestFiles.has(foldedDest)
      || (hasExtension ? seenBareNames.has(foldedStem) : seenStems.has(foldedStem))
    ) {
      throw new Error(`duplicate image destination filename "${fileName}" (entry "${displayId}")`);
    }
    seenDestFiles.add(foldedDest);
    if (hasExtension) {
      seenStems.add(foldedStem);
    } else {
      seenBareNames.add(foldedDest);
    }

    plans.push({
      entry: image,
      index,
      displayId,
      fileName,
      hasExtension,
      candidates,
    });
  }
  return plans;
}
