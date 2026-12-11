/**
 * Google Fonts resolver.
 *
 * GraphCompose bundles a curated set of Google Fonts under the classpath
 * (see com.demcha.compose.font.DefaultFonts and FontName). For those families
 * the resolver only verifies the FontName constant exists; no download is
 * required and the template registers them through DefaultFonts/FontLibrary
 * directly.
 *
 * The bundled family map is derived dynamically from the active version pack
 * under `skills/versions/graphcompose-*` (`api/authoring.json` for 2.3+ bundle
 * packs, `api-surface.json` for 2.2), checking explicit options/env and any
 * `resolved-version.json` above the revision directory before defaulting to
 * the highest available 2.2+ pack (pre-2.2 packs have no JSON API surface and
 * fall back to the highest 2.2+ pack). When `skills/versions/` is absent, it
 * falls back to the frozen 35-family 2.2+ table.
 *
 * For families not bundled in GraphCompose the resolver flags them with a
 * "manual_drop_required" status so the template author can drop TTFs into
 * assets/fonts/ explicitly. The flow does not silently fail.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_VERSIONS_DIR = path.resolve(MODULE_DIR, "..", "..", "..", "skills", "versions");

/**
 * Standard14 / built-in FontName constants that are not bundled Google Fonts.
 * Filtered out when deriving the bundled Google Font family map from
 * `com.demcha.compose.font.FontName` in an API surface pack.
 */
const BUILTIN_FONT_NAME_CONSTANTS = new Set([
  "TIMES_ROMAN",
  "HELVETICA",
  "HELVETICA_BOLD",
  "HELVETICA_OBLIQUE",
  "HELVETICA_BOLD_OBLIQUE",
  "COURIER",
  "COURIER_BOLD",
  "COURIER_OBLIQUE",
  "COURIER_BOLD_OBLIQUE",
  "TIMES_BOLD",
  "TIMES_ITALIC",
  "TIMES_BOLD_ITALIC",
  "SYMBOL",
  "DEFAULT",
  "ZAPF_DINGBATS",
]);

/**
 * Frozen fallback table matching GraphCompose 2.2+ (35 bundled Google Fonts),
 * used only when `skills/versions/` is unavailable or contains no readable
 * 2.2+ API surface JSON.
 */
export const FALLBACK_BUNDLED_GOOGLE_FAMILIES = Object.freeze({
  "lato":                 "LATO",
  "pt sans":              "PT_SANS",
  "pt serif":             "PT_SERIF",
  "fira sans":            "FIRA_SANS",
  "ubuntu":               "UBUNTU",
  "alegreya sans":        "ALEGREYA_SANS",
  "carlito":              "CARLITO",
  "poppins":              "POPPINS",
  "barlow":               "BARLOW",
  "barlow condensed":     "BARLOW_CONDENSED",
  "asap condensed":       "ASAP_CONDENSED",
  "arsenal":              "ARSENAL",
  "ibm plex serif":       "IBM_PLEX_SERIF",
  "ibm plex mono":        "IBM_PLEX_MONO",
  "crimson text":         "CRIMSON_TEXT",
  "spectral":             "SPECTRAL",
  "zilla slab":           "ZILLA_SLAB",
  "gentium plus":         "GENTIUM_PLUS",
  "tinos":                "TINOS",
  "cousine":              "COUSINE",
  "fira sans condensed":  "FIRA_SANS_CONDENSED",
  "kanit":                "KANIT",
  "volkhov":              "VOLKHOV",
  "taviraj":              "TAVIRAJ",
  "trirong":              "TRIRONG",
  "sarabun":              "SARABUN",
  "prompt":               "PROMPT",
  "andika":               "ANDIKA",
  "bai jamjuree":         "BAI_JAMJUREE",
  "jetbrains mono":       "JETBRAINS_MONO",
  "amiri":                "AMIRI",
  "david libre":          "DAVID_LIBRE",
  "noto sans georgian":   "NOTO_SANS_GEORGIAN",
  "noto sans armenian":   "NOTO_SANS_ARMENIAN",
  "gothic a1":            "GOTHIC_A1",
});

/**
 * Standard14 PDF families, always available without registration.
 */
export const STANDARD14_FAMILIES = Object.freeze({
  "helvetica":    "HELVETICA",
  "times":        "TIMES_ROMAN",
  "times roman":  "TIMES_ROMAN",
  "courier":      "COURIER",
});

function normalizeFamilyKey(family) {
  return String(family ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractVersionLine(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^v?(\d+)\.(\d+)(?:$|[.\-+x])/i);
  return match ? `${match[1]}.${match[2]}` : null;
}

function parsePackLine(dirName) {
  const match = String(dirName ?? "").match(/^graphcompose-(\d+)\.(\d+)$/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return { major, minor, line: `${major}.${minor}` };
}

function resolvePackCandidate(spec, versionsDir, allowAbsolute) {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;

  if (path.isAbsolute(trimmed)) {
    return allowAbsolute ? path.resolve(trimmed) : null;
  }

  const packMatch = trimmed.match(/(?:^|[\\/])(graphcompose-\d+\.\d+)[\\/]?$/);
  if (packMatch) {
    return path.join(versionsDir, packMatch[1]);
  }

  const line = extractVersionLine(trimmed);
  if (line) {
    return path.join(versionsDir, `graphcompose-${line}`);
  }

  return null;
}

function findResolvedVersion(startDir) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, "resolved-version.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    // Stop at the workspace root boundary rather than leaking into unrelated parent dirs.
    if (fs.existsSync(path.join(dir, "flow.config.json"))) {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function extractBundledGoogleFamiliesFromSurface(surfaceDoc) {
  const packages = Array.isArray(surfaceDoc?.packages) ? surfaceDoc.packages : [];
  let fontNameType = null;
  let fallbackType = null;

  for (const pkg of packages) {
    const types = Array.isArray(pkg?.types) ? pkg.types : [];
    for (const type of types) {
      if (
        type?.binaryName === "com.demcha.compose.font.FontName" ||
        (pkg?.name === "com.demcha.compose.font" && type?.name === "FontName")
      ) {
        fontNameType = type;
        break;
      }
      if (!fallbackType && type?.name === "FontName") {
        fallbackType = type;
      }
    }
    if (fontNameType) break;
  }

  const target = fontNameType ?? fallbackType;
  if (!target || !Array.isArray(target.members)) return null;

  const families = {};
  let count = 0;
  for (const member of target.members) {
    if (
      member?.kind !== "constant" ||
      member?.type !== "FontName" ||
      typeof member?.name !== "string" ||
      member.name.length === 0
    ) {
      continue;
    }
    if (BUILTIN_FONT_NAME_CONSTANTS.has(member.name)) continue;
    const familyKey = normalizeFamilyKey(member.name.replace(/_/g, " "));
    if (!familyKey) continue;
    families[familyKey] = member.name;
    count += 1;
  }

  return count > 0 ? Object.freeze(families) : null;
}

function readBundledGoogleFamiliesFromPack(packDir) {
  if (!packDir) return null;
  const surfaceCandidates = [
    path.join(packDir, "api", "authoring.json"),
    path.join(packDir, "api-surface.json"),
  ];

  for (const surfaceFile of surfaceCandidates) {
    if (!fs.existsSync(surfaceFile)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(surfaceFile, "utf8"));
      const families = extractBundledGoogleFamiliesFromSurface(doc);
      if (!families) continue;
      const packName = path.basename(packDir);
      const version =
        typeof doc.targetVersion === "string" && doc.targetVersion.trim()
          ? doc.targetVersion.trim()
          : (parsePackLine(packName)?.line ?? null);
      return {
        families,
        source: "pack",
        packName,
        surfaceFile,
        version,
      };
    } catch {
      // Unreadable or malformed surface JSON; try next candidate.
    }
  }
  return null;
}

function listAvailable22PlusPacks(versionsDir) {
  let entries;
  try {
    entries = fs.readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, parsed: parsePackLine(entry.name) }))
    .filter(({ parsed }) => parsed && (parsed.major > 2 || (parsed.major === 2 && parsed.minor >= 2)))
    .sort((a, b) => b.parsed.major - a.parsed.major || b.parsed.minor - a.parsed.minor)
    .map(({ name }) => path.join(versionsDir, name));
}

/**
 * Load the bundled Google Font family map for the active GraphCompose pack.
 *
 * Resolution order:
 *   1. explicit `options.skillPack` or `options.version`
 *   2. `env.GRAPHCOMPOSE_SKILL_PACK` or `env.GRAPHCOMPOSE_VERSION`
 *   3. nearest `resolved-version.json` walking up from `options.revisionDir`
 *   4. highest available 2.2+ pack under `skills/versions/`
 *   5. frozen 35-family 2.2+ fallback when `skills/versions/` is absent
 *
 * @param {object} [options]
 * @param {string} [options.revisionDir]  revision or project dir to search upward for resolved-version.json
 * @param {string} [options.version]      explicit GraphCompose version or line (e.g. "2.2.2" or "2.5")
 * @param {string} [options.skillPack]    explicit pack name or path (e.g. "graphcompose-2.2")
 * @param {string} [options.versionsDir]  override `skills/versions` root directory
 * @param {NodeJS.ProcessEnv} [options.env] environment variables override
 * @returns {{families: Readonly<Record<string, string>>, source: "pack"|"fallback",
 *            packName: string|null, surfaceFile: string|null, version: string|null}}
 */
export function loadBundledGoogleFamilies(options = {}) {
  const versionsDir = options?.versionsDir ? path.resolve(options.versionsDir) : DEFAULT_VERSIONS_DIR;
  const env = options?.env ?? process.env;

  const candidates = [];
  const addCandidate = (dir) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir);
  };

  addCandidate(resolvePackCandidate(options?.skillPack, versionsDir, true));
  addCandidate(resolvePackCandidate(options?.version, versionsDir, false));
  addCandidate(resolvePackCandidate(env?.GRAPHCOMPOSE_SKILL_PACK, versionsDir, true));
  addCandidate(resolvePackCandidate(env?.GRAPHCOMPOSE_VERSION, versionsDir, false));

  if (options?.revisionDir) {
    const resolved = findResolvedVersion(options.revisionDir);
    if (resolved) {
      addCandidate(resolvePackCandidate(resolved.skillPack, versionsDir, false));
      addCandidate(resolvePackCandidate(resolved.line, versionsDir, false));
      addCandidate(resolvePackCandidate(resolved.version, versionsDir, false));
    }
  }

  for (const packDir of candidates) {
    const loaded = readBundledGoogleFamiliesFromPack(packDir);
    if (loaded) return loaded;
  }

  for (const packDir of listAvailable22PlusPacks(versionsDir)) {
    const loaded = readBundledGoogleFamiliesFromPack(packDir);
    if (loaded) return loaded;
  }

  return {
    families: FALLBACK_BUNDLED_GOOGLE_FAMILIES,
    source: "fallback",
    packName: null,
    surfaceFile: null,
    version: "2.2+",
  };
}

const DEFAULT_BUNDLED_INFO = loadBundledGoogleFamilies({ env: {} });

/**
 * Bundled Google Font family map derived from the highest installed
 * GraphCompose 2.2+ API surface pack (or the frozen 35-family 2.2+ fallback if
 * packs are absent). Independent of ambient env vars; call `resolveFontRole` or
 * `loadBundledGoogleFamilies` for env/revision-aware selection.
 */
export const GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES = DEFAULT_BUNDLED_INFO.families;

function resolveActiveBundledFamilies(options) {
  if (options?.bundledFamilies && typeof options.bundledFamilies === "object") {
    return {
      families: options.bundledFamilies,
      version: options.versionLabel ?? null,
    };
  }
  const hasDynamicSelector = Boolean(
    options?.revisionDir ||
    options?.version ||
    options?.skillPack ||
    options?.versionsDir ||
    options?.env ||
    process.env.GRAPHCOMPOSE_SKILL_PACK ||
    process.env.GRAPHCOMPOSE_VERSION,
  );
  if (hasDynamicSelector) {
    return loadBundledGoogleFamilies(options);
  }
  return DEFAULT_BUNDLED_INFO;
}

/**
 * Resolve a single font role.
 *
 * @param {object} fontRequest                  asset-request font entry
 * @param {string} fontRequest.role             stable role id (e.g. "body", "heading")
 * @param {string} fontRequest.family           Google Fonts family name (e.g. "Poppins")
 * @param {number[]} [fontRequest.weights]      requested weights, e.g. [400, 700]
 * @param {("graphcompose-bundled"|"google-fonts"|"standard14")} [fontRequest.source]
 *        - graphcompose-bundled: verify the family is in DefaultFonts.googleFamilies()
 *        - standard14: verify the family is one of the standard 14 PDF fonts
 *        - google-fonts: family must be dropped in manually for non-bundled fonts
 * @param {object} [options]                    optional pack-selection context
 * @param {string} [options.revisionDir]        revision directory for resolved-version.json lookup
 * @param {string} [options.version]            explicit GraphCompose version or line
 * @param {string} [options.skillPack]          explicit skill pack name or path
 * @param {string} [options.versionsDir]        override `skills/versions` directory
 * @param {NodeJS.ProcessEnv} [options.env]     environment variables override
 * @param {Record<string, string>} [options.bundledFamilies] pre-loaded bundled family map
 * @param {string|null} [options.versionLabel]  version label paired with bundledFamilies
 *
 * @returns {{role:string, family:string, fontName:string|null, weights:number[],
 *            source:string, status:"ok"|"manual_drop_required",
 *            registration:"default-fonts"|"standard14"|"file-resource"|null,
 *            notes?:string}}
 */
export function resolveFontRole(fontRequest, options = {}) {
  const role = fontRequest.role;
  const family = (fontRequest.family || "").trim();
  const weights = Array.isArray(fontRequest.weights) && fontRequest.weights.length > 0
    ? [...fontRequest.weights]
    : [400, 700];

  if (!role) {
    throw new Error(`font request ${JSON.stringify(fontRequest)} is missing "role"`);
  }
  if (!family) {
    throw new Error(`font request for role "${role}" is missing "family"`);
  }

  const active = resolveActiveBundledFamilies(options);
  const source = fontRequest.source || autoSource(family, active.families);
  const lowerFamily = normalizeFamilyKey(family);

  if (source === "standard14") {
    const fontName = Object.hasOwn(STANDARD14_FAMILIES, lowerFamily)
      ? STANDARD14_FAMILIES[lowerFamily]
      : null;
    if (!fontName) {
      return failure(role, family, weights, source,
        `family "${family}" is not one of the standard 14 PDF base fonts`);
    }
    return {
      role,
      family,
      fontName,
      weights,
      source,
      status: "ok",
      registration: "standard14",
    };
  }

  if (source === "graphcompose-bundled") {
    const fontName = Object.hasOwn(active.families, lowerFamily)
      ? active.families[lowerFamily]
      : null;
    if (!fontName) {
      const versionText = active.version ? `GraphCompose ${active.version}` : "GraphCompose";
      return failure(role, family, weights, source,
        `family "${family}" is not bundled in ${versionText} DefaultFonts; `
        + `pick a bundled family from DefaultFonts.googleFamilies() or set `
        + `source="google-fonts" and drop TTF files in assets/fonts/`);
    }
    return {
      role,
      family,
      fontName,
      weights,
      source,
      status: "ok",
      registration: "default-fonts",
    };
  }

  if (source === "google-fonts") {
    return {
      role,
      family,
      fontName: null,
      weights,
      source,
      status: "manual_drop_required",
      registration: "file-resource",
      notes: `download TTF for "${family}" weights ${weights.join(",")} and drop into assets/fonts/. `
        + `Template must register via FontFamilyDefinition.files(...).`,
    };
  }

  throw new Error(`unknown font source "${source}" for role "${role}"`);
}

/**
 * Best-guess source when the request omits it: prefer the cheapest registration.
 */
function autoSource(family, bundledFamilies = GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES) {
  const lower = normalizeFamilyKey(family);
  if (Object.hasOwn(STANDARD14_FAMILIES, lower)) return "standard14";
  if (Object.hasOwn(bundledFamilies, lower)) return "graphcompose-bundled";
  return "google-fonts";
}

function failure(role, family, weights, source, message) {
  return {
    role,
    family,
    fontName: null,
    weights,
    source,
    status: "manual_drop_required",
    registration: null,
    notes: message,
  };
}
