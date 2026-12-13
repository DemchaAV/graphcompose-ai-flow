#!/usr/bin/env node
/**
 * asset-resolver CLI.
 *
 * Usage:
 *   node tools/asset-resolver/src/cli.mjs \
 *     --request   examples/cv-reference/revisions/revision-003/asset-request.json \
 *     --revision  examples/cv-reference/revisions/revision-003 \
 *     [--version <ver>] [--skill-pack <pack>] [--playwright]
 *
 * Reads asset-request.json, downloads icons from iconify.design into
 * <revision>/assets/icons/, validates fonts against the GraphCompose bundled
 * Google fonts list (or marks them for manual drop), checks/stages optional
 * images[] under <revision>/assets/images/, and atomically writes an
 * AJV-validated <revision>/assets-manifest.json. The manifest is the only
 * artifact the Template Coder agent reads when wiring icons and fonts into the
 * generated template.
 */

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  IMAGE_EXTENSIONS,
  assertPathInsideDir,
  imageExtension,
  planImageEntries,
  readAssetRequest,
  validateFontRole,
  validateIconSet,
  validateSafeToken,
} from "./plan-reader.mjs";
import { pickIcon, formatIconRef, rasterizeSvg } from "./iconify.mjs";
import { cachedDownloadIconSvg } from "./icon-cache.mjs";
import { checkSvgCompatibility } from "./svg-compat.mjs";
import { loadBundledGoogleFamilies, resolveFontRole } from "./google-fonts.mjs";
import { visualSelectIcon } from "./playwright-fallback.mjs";
import {
  assertManifestValid,
  loadManifestValidator,
  writeFileAtomic,
  writeManifestAtomic,
} from "./manifest-writer.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const KNOWN_FLAGS = new Set(["revision", "request", "version", "skill-pack", "playwright"]);

function isMainModule() {
  if (!process.argv[1]) return false;
  const invoked = path.resolve(process.argv[1]);
  const self = path.resolve(SCRIPT);
  if (invoked === self) return true;
  try {
    return fsSync.realpathSync(invoked) === fsSync.realpathSync(self);
  } catch {
    return false;
  }
}

/**
 * Run the asset-resolver CLI flow.
 *
 * Exported so tests can drive the full CLI in-process (e.g. injecting a
 * manifest validator or icon fetcher). The real CLI entrypoint below calls
 * `runCli(process.argv.slice(2))` with no overrides, always using real AJV
 * fail-closed manifest validation.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<{ manifest: object, manifestPath: string, images: Array<object> }>}
 */
export async function runCli(argv, deps = {}) {
  const flags = parseFlags(argv);
  const revisionDir = path.resolve(requireFlag(flags, "revision"));
  const requestFlag = optionalValueFlag(flags, "request");
  const versionFlag = optionalValueFlag(flags, "version");
  const skillPackFlag = optionalValueFlag(flags, "skill-pack");
  const requestPath = requestFlag !== undefined
    ? path.resolve(requestFlag)
    : path.join(revisionDir, "asset-request.json");

  const log = deps.log ?? ((message) => process.stdout.write(`[asset-resolver] ${message}\n`));

  log(`reading request: ${requestPath}`);
  const request = await readAssetRequest(requestPath);
  const imagesSuffix = request.images.length > 0 ? `, ${request.images.length} image(s)` : "";
  log(`request: ${request.icons.length} icon(s), ${request.fonts.length} font role(s)${imagesSuffix}`);

  // Fail closed before mutating revision directories or hitting Iconify HTTP if
  // the shared AJV validator is missing or unusable.
  const resolvedValidator = deps.validateManifest
    ?? deps.manifestOptions?.validateManifest
    ?? (await loadManifestValidator(deps.manifestOptions));
  const manifestOptions = { ...(deps.manifestOptions ?? {}), validateManifest: resolvedValidator };

  const assetsDir = path.join(revisionDir, "assets");
  const iconsDir = path.join(assetsDir, "icons");
  const fontsDir = path.join(assetsDir, "fonts");
  const imagesDir = path.join(assetsDir, "images");
  await fs.mkdir(revisionDir, { recursive: true });
  await ensureContainedDir(iconsDir, revisionDir, "icons output directory");
  await ensureContainedDir(fontsDir, revisionDir, "fonts output directory");
  if (request.images.length > 0) {
    await ensureContainedDir(imagesDir, revisionDir, "images output directory");
  }

  const fontOptions = {
    revisionDir,
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(versionFlag !== undefined ? { version: versionFlag } : {}),
    ...(skillPackFlag !== undefined ? { skillPack: skillPackFlag } : {}),
  };

  const { results: iconResults, writes: iconWrites } = await resolveIcons(
    request.icons,
    iconsDir,
    flags.playwright === true,
    log,
    deps,
  );
  const fontResults = resolveFonts(request.fonts, log, fontOptions);

  // Strict contract: schemas/assets-manifest.schema.json declares
  // additionalProperties: false with only schemaVersion, generatedAt,
  // revisionDir, icons, and fonts. Images are staged/verified under
  // <revision>/assets/images/ without adding an unschematized top-level key.
  const manifest = {
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    revisionDir: path.relative(repoRoot(), revisionDir).split(path.sep).join("/") || ".",
    icons: iconResults,
    fonts: fontResults,
  };

  // Check the manifest before any icon or image file is replaced, so a request
  // the manifest schema refuses leaves the revision's assets as they were.
  await assertManifestValid(resolvedValidator, JSON.parse(JSON.stringify(manifest)), "; no asset files were changed");
  // Images before icons: staged images are not in the manifest, so a failure
  // while staging them leaves the icons and the manifest consistent.
  const imageResults = request.images.length > 0
    ? await resolveImages(request.images, revisionDir, imagesDir, log)
    : [];
  for (const { filePath, bytes } of iconWrites) {
    await writeFileAtomic(filePath, bytes);
  }

  const manifestPath = path.join(revisionDir, "assets-manifest.json");
  await writeManifestAtomic(manifestPath, manifest, manifestOptions);
  log(`manifest written: ${manifestPath}`);

  // An icon can pass the compatibility check and still lose part of itself: the
  // reader draws no <use>, <image> or <text>, so an icon built from them keeps
  // its geometry and ships missing pieces. That is worse than a rasterised
  // fallback, because nothing fails — it renders slightly wrong, and a few
  // hundred wrong pixels are invisible in a whole-page diff. It was recorded in
  // the manifest and printed once, mid-run, among every other icon's line.
  // Repeat it at the end, where the last thing printed is the thing acted on.
  const degraded = Object.entries(iconResults).filter(([, icon]) => icon.droppedSvgContent);
  if (degraded.length) {
    log(
      `${degraded.length} icon(s) kept as SVG with content the reader will not draw — ` +
        "check these against the reference before trusting them:",
    );
    for (const [token, icon] of degraded) {
      log(`  ${token} (${icon.iconSet}): drops ${icon.droppedSvgContent.join(", ")}`);
    }
  }

  const rasterised = Object.entries(iconResults).filter(([, icon]) => icon.format === "png");
  if (rasterised.length) {
    log(
      `${rasterised.length} icon(s) fell back to PNG: ` +
        rasterised.map(([token, icon]) => `${token} (${icon.fallbackReason})`).join("; "),
    );
  }

  return { manifest, manifestPath, images: imageResults };
}

async function resolveIcons(iconRequests, iconsDir, useVisual, log, deps = {}) {
  const pickIconFn = deps.pickIcon ?? pickIcon;
  const downloadSvgFn = deps.downloadIconSvg ?? cachedDownloadIconSvg;
  const rasterizeSvgFn = deps.rasterizeSvg ?? rasterizeSvg;
  const visualSelectFn = deps.visualSelectIcon ?? visualSelectIcon;

  const results = {};
  const writes = [];
  for (const iconRequest of iconRequests) {
    const token = validateSafeToken(iconRequest.token, "icon token");
    if (iconRequest.iconSet !== undefined && iconRequest.iconSet !== null) {
      validateIconSet(iconRequest.iconSet, `icon "${token}"`);
    }

    log(`icon "${token}": resolving...`);
    let visualHint;
    if (useVisual && iconRequest.visual) {
      const visualResult = await visualSelectFn(iconRequest, iconsDir, log);
      if (visualResult.enabled && visualResult.suggested) {
        validateIconSet(visualResult.suggested, `icon "${token}" visual suggestion`);
        visualHint = visualResult.suggested;
      }
    }

    const lookupRequest = visualHint
      ? { ...iconRequest, iconSet: visualHint }
      : iconRequest;
    const choice = await pickIconFn(lookupRequest);
    validateIconSet(`${choice.prefix}:${choice.name}`, `icon "${token}" picked iconSet`);

    // SVG first. GraphCompose draws vector icons directly through
    // SvgIcon.read(...), so rasterising by default threw away the scalable form
    // for every icon in order to survive the rare one it cannot parse. The
    // fallback is kept, and the reason it fired is recorded, because "why is
    // this one a PNG" is otherwise unanswerable later.
    const svg = await downloadSvgFn(choice.prefix, choice.name, {
      color: iconRequest.color,
    }, { log: (line) => log(line) });
    const compatibility = checkSvgCompatibility(svg.toString("utf8"));

    let format;
    let bytes;
    let fallbackReason = null;
    if (compatibility.compatible) {
      format = "svg";
      bytes = svg;
    } else {
      format = "png";
      fallbackReason = compatibility.reasons.join("; ");
      bytes = await rasterizeSvgFn(svg, iconRequest.size ?? 64);
    }

    const fileName = `${token}.${format}`;
    const filePath = assertPathInsideDir(
      path.join(iconsDir, fileName),
      iconsDir,
      `icon "${token}" output path`,
    );
    writes.push({ filePath, bytes });

    results[token] = {
      iconSet: formatIconRef(choice.prefix, choice.name),
      prefix: choice.prefix,
      name: choice.name,
      file: `assets/icons/${fileName}`,
      format,
      fallbackReason,
      // Only meaningful for a raster: an SVG has no pixel size.
      size: format === "png" ? (iconRequest.size ?? 64) : null,
      pointSize: iconRequest.pointSize ?? 10,
      color: iconRequest.color ?? "#181818",
      pickedBy: choice.source,
      visualHint: visualHint ?? null,
      droppedSvgContent: compatibility.droppedKinds.length ? compatibility.droppedKinds : null,
    };
    log(
      `icon "${token}": ${choice.prefix}:${choice.name} (${choice.source}) -> ${fileName}`
      + (fallbackReason ? `  [rasterised: ${fallbackReason}]` : "")
      + (compatibility.droppedKinds.length ? `  [svg content dropped: ${compatibility.droppedKinds.join(", ")}]` : ""),
    );
  }
  return { results, writes };
}

function resolveFonts(fontRequests, log, options = {}) {
  if (fontRequests.length === 0) return {};
  const activePack = loadBundledGoogleFamilies(options);
  const results = {};
  for (const fontRequest of fontRequests) {
    validateFontRole(fontRequest.role);
    const resolved = resolveFontRole(fontRequest, {
      ...options,
      bundledFamilies: activePack.families,
      versionLabel: activePack.version,
    });
    results[resolved.role] = resolved;
    if (resolved.status === "ok") {
      log(`font "${resolved.role}": ${resolved.family} (${resolved.registration}) -> FontName.${resolved.fontName}`);
    } else {
      log(`font "${resolved.role}": ${resolved.family} - ${resolved.status}: ${resolved.notes ?? ""}`);
    }
  }
  return results;
}

function inferProjectRoot(revisionDir) {
  const resolvedRev = path.resolve(revisionDir);
  const parent = path.dirname(resolvedRev);
  if (path.basename(parent) !== "revisions") {
    return null;
  }
  const projectRoot = path.dirname(parent);
  if (projectRoot === path.dirname(projectRoot)) {
    return null;
  }
  return projectRoot;
}

/**
 * Create `targetDir` (and each missing parent below `baseDir`) one level at a
 * time, checking after every level that the real path is still inside
 * `baseDir`. A junction or symlink at `<revision>/assets` is refused before
 * anything is created in its target.
 */
async function ensureContainedDir(targetDir, baseDir, label) {
  const base = path.resolve(baseDir);
  const rel = path.relative(base, path.resolve(targetDir));
  assertPathInsideDir(path.resolve(targetDir), base, label);
  let current = base;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    await assertRealPathInsideDir(current, base, label);
  }
}

async function assertRealPathInsideDir(targetPath, baseDir, label) {
  const realBase = await fs.realpath(baseDir);
  const realTarget = await fs.realpath(targetPath);
  return assertPathInsideDir(realTarget, realBase, label);
}

/** Image type of a name, with jpeg and jpg as one type; null when not an image extension. */
function normalizedImageType(name) {
  const ext = imageExtension(name);
  return ext === "jpeg" ? "jpg" : ext;
}

async function inspectContainedFile(candidatePath, baseDir, label) {
  let linkStat;
  try {
    linkStat = await fs.lstat(candidatePath);
  } catch (err) {
    // A provenance-like path ("reference.png/crop", an over-long segment, a
    // path through a link loop) is simply not a file here, on every platform.
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ELOOP"].includes(err?.code)) return null;
    throw err;
  }

  let resolvedRealPath;
  try {
    resolvedRealPath = await assertRealPathInsideDir(candidatePath, baseDir, label);
  } catch (err) {
    // A dangling link, a loop of links, or a link to a name no file system
    // allows points at nothing: missing, like any other absent file.
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ELOOP"].includes(err?.code)) return null;
    if (linkStat.isSymbolicLink()) {
      throw new Error(`${label} "${candidatePath}" is a symlink escaping "${path.resolve(baseDir)}"`, { cause: err });
    }
    throw err;
  }

  const stat = await fs.stat(resolvedRealPath);
  if (!stat.isFile()) {
    return null;
  }
  return resolvedRealPath;
}

/**
 * Verify or stage non-icon image entries under `<revision>/assets/images/`.
 *
 * Strictly contains all source lookups to `<revision>` (or its project root
 * when the revision lives under `<project>/revisions/<id>`) and all writes to
 * `<revision>/assets/images/`.
 *
 * @param {Array<Record<string, unknown>>} imageRequests
 * @param {string} revisionDir
 * @param {string} imagesDir
 * @param {(message: string) => void} log
 * @returns {Promise<Array<{ id: string, status: "ok"|"staged"|"manual_drop_required", file: string, source?: string }>>}
 */
export async function resolveImages(imageRequests, revisionDir, imagesDir, log) {
  const plans = planImageEntries(imageRequests);
  if (plans.length === 0) return [];
  await ensureContainedDir(imagesDir, revisionDir, "images output directory");

  const projectRoot = inferProjectRoot(revisionDir);
  const searchRoots = projectRoot ? [revisionDir, projectRoot] : [revisionDir];
  // Exact names, so a dropped "Logo.png" is not taken for "logo.png" on a
  // case-insensitive file system while Linux would say it is missing.
  const present = new Set(await fs.readdir(imagesDir));
  const results = [];

  for (const plan of plans) {
    const { displayId, fileName, hasExtension } = plan;
    const acceptedNames = hasExtension
      ? [fileName]
      : [fileName, ...IMAGE_EXTENSIONS.map((ext) => `${fileName}.${ext}`)];

    let existingName = null;
    for (const name of acceptedNames) {
      if (!present.has(name)) continue;
      const candidate = assertPathInsideDir(
        path.join(imagesDir, name),
        imagesDir,
        `image "${displayId}" destination path`,
      );
      if (await inspectContainedFile(candidate, imagesDir, `image "${displayId}" destination path`)) {
        existingName = name;
        break;
      }
    }
    if (existingName !== null) {
      const relativeDest = `assets/images/${existingName}`;
      log(`image "${displayId}": ok -> ${relativeDest}`);
      results.push({ id: displayId, status: "ok", file: relativeDest });
      continue;
    }

    // An accepted name that exists but is not a regular file (a directory, a
    // dangling link) is reported as it is.
    const blocked = acceptedNames.find((name) => present.has(name));
    if (blocked !== undefined) {
      log(`image "${displayId}": manual_drop_required - assets/images/${blocked} is not a regular file`);
      results.push({ id: displayId, status: "manual_drop_required", file: `assets/images/${blocked}` });
      continue;
    }

    // A file whose name differs only in case is the same file on Windows and
    // default macOS: staging would rename over the user's artwork. Leave it.
    const foldedAccepted = new Set(acceptedNames.map((name) => name.toLowerCase()));
    const caseClash = [...present].find((name) => foldedAccepted.has(name.toLowerCase()));
    if (caseClash !== undefined) {
      const clashExt = imageExtension(caseClash);
      const wanted = hasExtension || clashExt === null
        ? `assets/images/${fileName}`
        : `assets/images/${fileName}.${clashExt}`;
      log(
        `image "${displayId}": manual_drop_required - assets/images/${caseClash} differs only in case; `
          + `rename it to ${wanted}`,
      );
      results.push({ id: displayId, status: "manual_drop_required", file: wanted });
      continue;
    }

    // Copy only an image of the destination's type: PNG bytes never land in a
    // .svg, and a .pdf or an extensionless file is never staged at all. A
    // destination without an extension takes the source's.
    const destExt = hasExtension ? normalizedImageType(fileName) : null;
    let staged = null;
    for (const relPath of plan.candidates) {
      const sourceExt = normalizedImageType(relPath);
      if (sourceExt === null || (destExt !== null && sourceExt !== destExt)) continue;
      const stagedName = destExt === null ? `${fileName}.${imageExtension(relPath)}` : fileName;
      for (const rootDir of searchRoots) {
        const candidatePath = assertPathInsideDir(
          path.resolve(rootDir, relPath),
          rootDir,
          `image "${displayId}" source path`,
        );
        const foundRealPath = await inspectContainedFile(
          candidatePath,
          rootDir,
          `image "${displayId}" source path`,
        );
        if (foundRealPath) {
          const destPath = assertPathInsideDir(
            path.join(imagesDir, stagedName),
            imagesDir,
            `image "${displayId}" destination path`,
          );
          await writeFileAtomic(destPath, await fs.readFile(foundRealPath));
          staged = { from: relPath, name: stagedName };
          break;
        }
      }
      if (staged !== null) break;
    }

    if (staged !== null) {
      const relativeDest = `assets/images/${staged.name}`;
      log(`image "${displayId}": staged from ${staged.from} -> ${relativeDest}`);
      results.push({ id: displayId, status: "staged", source: staged.from, file: relativeDest });
    } else {
      const expected = hasExtension
        ? `assets/images/${fileName}`
        : `assets/images/${fileName}.{${IMAGE_EXTENSIONS.join(",")}}`;
      log(`image "${displayId}": manual_drop_required - place artwork at ${expected}`);
      results.push({ id: displayId, status: "manual_drop_required", file: expected });
    }
  }

  return results;
}

function parseFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (!KNOWN_FLAGS.has(name)) {
      throw new Error(`unknown flag: --${name}`);
    }
    if (name === "playwright") {
      flags[name] = true;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[name] = true;
      continue;
    }
    flags[name] = next;
    index += 1;
  }
  return flags;
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === true || value === "") {
    throw new Error(`required flag --${name} was not provided`);
  }
  return value;
}

function optionalValueFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (value === true || value === "") {
    throw new Error(`flag --${name} requires a value`);
  }
  return value;
}

function repoRoot() {
  return path.resolve(path.dirname(SCRIPT), "..", "..", "..");
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(`[asset-resolver] ${error.message}`);
    process.exitCode = 1;
  });
}
