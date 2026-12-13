#!/usr/bin/env node
/**
 * Unit tests for:
 *   1. tools/asset-resolver/src/svg-compat.mjs — scientific notation in path
 *      `d` data and root width/height lengths without relaxing stray `e`/`E`
 *      commands or relative units.
 *   2. tools/asset-resolver/src/google-fonts.mjs — deriving bundled Google
 *      Fonts dynamically from the active skills/versions/graphcompose-* pack
 *      (`api-surface.json` or `api/authoring.json`) with a 35-family 2.2+
 *      fallback, plus CLI font-resolution integration.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkSvgCompatibility } from "../src/svg-compat.mjs";
import {
  FALLBACK_BUNDLED_GOOGLE_FAMILIES,
  GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES,
  STANDARD14_FAMILIES,
  loadBundledGoogleFamilies,
  resolveFontRole,
} from "../src/google-fonts.mjs";
import { runCli } from "../src/cli.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..", "..");
const CLI_PATH = path.resolve(TEST_DIR, "..", "src", "cli.mjs");
const HAS_SCHEMA_VALIDATE = fs.existsSync(
  path.join(REPO_ROOT, "tools", "schema-validate", "node_modules"),
);

function strictStructuralManifestValidator(doc) {
  const allowedTop = new Set(["schemaVersion", "generatedAt", "revisionDir", "icons", "fonts"]);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { valid: false, errors: "manifest must be an object" };
  }
  for (const key of allowedTop) {
    if (!Object.hasOwn(doc, key)) {
      return { valid: false, errors: `missing required property "${key}"` };
    }
  }
  for (const key of Object.keys(doc)) {
    if (!allowedTop.has(key)) {
      return { valid: false, errors: `additional property "${key}" is not allowed` };
    }
  }
  if (typeof doc.schemaVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(doc.schemaVersion)) {
    return { valid: false, errors: "schemaVersion must be semver" };
  }
  if (typeof doc.generatedAt !== "string" || Number.isNaN(Date.parse(doc.generatedAt))) {
    return { valid: false, errors: "generatedAt must be ISO date-time" };
  }
  if (typeof doc.revisionDir !== "string" || doc.revisionDir.length === 0) {
    return { valid: false, errors: "revisionDir must be a non-empty string" };
  }
  if (!doc.icons || typeof doc.icons !== "object" || Array.isArray(doc.icons)) {
    return { valid: false, errors: "icons must be an object" };
  }
  if (!doc.fonts || typeof doc.fonts !== "object" || Array.isArray(doc.fonts)) {
    return { valid: false, errors: "fonts must be an object" };
  }
  return { valid: true, errors: null };
}

async function runCliForFontTest(args, revisionDir) {
  if (HAS_SCHEMA_VALIDATE) {
    const run = spawnSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      env: cleanFontEnv(),
    });
    assert.equal(run.status, 0, `CLI exited ${run.status}:\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    return;
  }

  // Bare CI (e.g. asset-resolver-cache job without tools/schema-validate/node_modules):
  // verify the real CLI fails closed, then run full CLI behavior assertions in-process
  // with a strict structural validator so zero test coverage is skipped.
  const manifestPath = path.join(revisionDir, "assets-manifest.json");
  const hadBefore = fs.existsSync(manifestPath);
  const failClosed = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    env: cleanFontEnv(),
  });
  assert.notEqual(failClosed.status, 0, "CLI must fail closed when schema-validate/node_modules is absent");
  assert.match(failClosed.stderr, /npm run setup/);
  if (!hadBefore) {
    assert.equal(fs.existsSync(manifestPath), false, "fail-closed CLI must not write assets-manifest.json");
  }

  await runCli(args, {
    env: cleanFontEnv(),
    log: () => {},
    validateManifest: strictStructuralManifestValidator,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSurfaceJson(targetVersion, fontConstants) {
  return {
    schemaVersion: 1,
    targetLibrary: "io.github.demchaav:graph-compose",
    targetVersion,
    packages: [
      {
        name: "com.demcha.compose.font",
        types: [
          {
            name: "FontName",
            binaryName: "com.demcha.compose.font.FontName",
            kind: "class",
            members: [
              ...fontConstants.map((name) => ({
                kind: "constant",
                name,
                static: true,
                type: "FontName",
              })),
              {
                kind: "method",
                name: "value",
                static: false,
                returns: "String",
                params: [],
              },
            ],
          },
        ],
      },
    ],
  };
}

// --- svg-compat: scientific notation in path `d` -----------------------------

test("svg-compat accepts scientific notation in path d attributes", () => {
  const cases = [
    '<svg viewBox="0 0 24 24"><path d="M0 0 l1e-5 2.5E+3 c.5e-4 -1.2e4 1.e-3 +3E2 1 1 Z"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0L1e-5-2e-5L1e-5.5e-4L1.2.3e-5Z"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0A10 10 0 0 1 1e-5 2e-5"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24">'
      + '<path fill="#181818" d="M12 2c-5.52 0-10 4.48-10 10 0 1e-5 1e-6 2e-5 0 0Z"/></svg>',
  ];

  for (const svg of cases) {
    const result = checkSvgCompatibility(svg);
    assert.equal(result.compatible, true, `expected compatible for ${svg}; got: ${result.reasons.join("; ")}`);
  }
});

test("svg-compat still rejects stray or malformed e/E commands in path d", () => {
  const refused = [
    ["spaced lowercase e command", '<svg viewBox="0 0 24 24"><path d="M0 0 e 1 1"/></svg>', /unsupported path command "e"/],
    ["spaced uppercase E command", '<svg viewBox="0 0 24 24"><path d="M0 0 E 1 1"/></svg>', /unsupported path command "E"/],
    ["tight uppercase E command", '<svg viewBox="0 0 24 24"><path d="M0 0 E1 1"/></svg>', /unsupported path command "E"/],
    ["stray e immediately after scientific literal", '<svg viewBox="0 0 24 24"><path d="M0 0 L1e-5e1 2"/></svg>', /unsupported path command "e"/],
    ["incomplete exponent without digits", '<svg viewBox="0 0 24 24"><path d="M0 0 L1e 2"/></svg>', /unsupported path command "e"/],
    ["incomplete exponent with sign only", '<svg viewBox="0 0 24 24"><path d="M0 0 L1e+ 2"/></svg>', /unsupported path command "e"/],
    ["bare dot before exponent", '<svg viewBox="0 0 24 24"><path d="M0 0 L.e-5 2"/></svg>', /unsupported path command "e"/],
    ["unsupported command alongside scientific literal", '<svg viewBox="0 0 24 24"><path d="M0 0 X1e-5 2"/></svg>', /unsupported path command "X"/],
  ];

  for (const [label, svg, pattern] of refused) {
    const result = checkSvgCompatibility(svg);
    assert.equal(result.compatible, false, `${label} must be rejected`);
    assert.ok(
      result.reasons.some((reason) => pattern.test(reason)),
      `${label}: expected reason matching ${pattern}, got: ${result.reasons.join("; ")}`,
    );
  }
});

// --- svg-compat: scientific notation in root width/height --------------------

test("svg-compat accepts scientific notation in root width/height without viewBox", () => {
  const accepted = [
    '<svg width="2.4e1" height="24px"><path d="M0 0 L1 1"/></svg>',
    '<svg width=".5e2" height="1E+2px"><path d="M0 0 L1 1"/></svg>',
    '<svg width="240e-1px" height="2.4e1"><path d="M0 0 L1 1"/></svg>',
  ];

  for (const svg of accepted) {
    const result = checkSvgCompatibility(svg);
    assert.equal(result.compatible, true, `expected compatible for ${svg}; got: ${result.reasons.join("; ")}`);
  }
});

test("svg-compat rejects relative units and malformed exponents in root width/height", () => {
  const refused = [
    '<svg width="1em" height="1em"><path d="M0 0 L1 1"/></svg>',
    '<svg width="1e2em" height="24"><path d="M0 0 L1 1"/></svg>',
    '<svg width="1ex" height="24"><path d="M0 0 L1 1"/></svg>',
    '<svg width="1e" height="24"><path d="M0 0 L1 1"/></svg>',
    '<svg width="-24" height="24"><path d="M0 0 L1 1"/></svg>',
  ];

  for (const svg of refused) {
    const result = checkSvgCompatibility(svg);
    assert.equal(result.compatible, false, `expected refusal for ${svg}`);
    assert.ok(
      result.reasons.some((reason) => /viewBox/.test(reason)),
      `expected viewBox/root-length reason for ${svg}, got: ${result.reasons.join("; ")}`,
    );
  }
});

// --- google-fonts: real repo packs & backwards-compatible exports ------------

test("GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES exposes all 35 2.2+ Google Fonts without built-ins", () => {
  assert.equal(Object.isFrozen(GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES), true);
  assert.equal(Object.keys(GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES).length, 35);
  assert.equal(Object.keys(FALLBACK_BUNDLED_GOOGLE_FAMILIES).length, 35);

  const addedIn22Plus = [
    ["JetBrains Mono", "JETBRAINS_MONO"],
    ["Amiri", "AMIRI"],
    ["David Libre", "DAVID_LIBRE"],
    ["Noto Sans Georgian", "NOTO_SANS_GEORGIAN"],
    ["Noto Sans Armenian", "NOTO_SANS_ARMENIAN"],
    ["Gothic A1", "GOTHIC_A1"],
  ];

  for (const [family, expectedConstant] of addedIn22Plus) {
    const explicit = resolveFontRole({ role: "test", family, source: "graphcompose-bundled" }, { env: {} });
    assert.equal(explicit.status, "ok", `${family} should resolve as bundled`);
    assert.equal(explicit.fontName, expectedConstant);
    assert.equal(explicit.registration, "default-fonts");

    const auto = resolveFontRole({ role: "test", family }, { env: {} });
    assert.equal(auto.source, "graphcompose-bundled", `${family} should auto-detect graphcompose-bundled`);
    assert.equal(auto.status, "ok");
    assert.equal(auto.fontName, expectedConstant);
  }

  // None of the 15 Standard14 / built-in constants should appear as bundled Google Fonts.
  const builtinKeys = [
    "helvetica",
    "helvetica bold",
    "times roman",
    "courier",
    "symbol",
    "default",
    "zapf dingbats",
  ];
  for (const key of builtinKeys) {
    assert.equal(Object.hasOwn(GRAPHCOMPOSE_BUNDLED_GOOGLE_FAMILIES, key), false, `${key} must not be in Google map`);
  }

  // Standard14 export stays backwards-compatible.
  assert.equal(Object.isFrozen(STANDARD14_FAMILIES), true);
  assert.equal(STANDARD14_FAMILIES.helvetica, "HELVETICA");
  assert.equal(STANDARD14_FAMILIES["times roman"], "TIMES_ROMAN");
  assert.equal(STANDARD14_FAMILIES.courier, "COURIER");

  // Object.prototype properties must never match as fonts.
  const protoBundled = resolveFontRole({ role: "x", family: "toString", source: "graphcompose-bundled" });
  assert.equal(protoBundled.status, "manual_drop_required");
  assert.equal(protoBundled.fontName, null);
  const protoStd14 = resolveFontRole({ role: "x", family: "constructor", source: "standard14" });
  assert.equal(protoStd14.status, "manual_drop_required");
  assert.equal(protoStd14.fontName, null);
});

test("loadBundledGoogleFamilies reads both 2.2 api-surface.json and 2.3+ api/authoring.json", () => {
  const pack22 = loadBundledGoogleFamilies({ version: "2.2.2", env: {} });
  assert.equal(pack22.source, "pack");
  assert.equal(pack22.packName, "graphcompose-2.2");
  assert.match(pack22.surfaceFile.replace(/\\/g, "/"), /graphcompose-2\.2\/api-surface\.json$/);
  assert.equal(Object.keys(pack22.families).length, 35);

  for (const line of ["2.3", "2.4", "2.5", "2.6"]) {
    const pack = loadBundledGoogleFamilies({ version: line, env: {} });
    assert.equal(pack.source, "pack");
    assert.equal(pack.packName, `graphcompose-${line}`);
    assert.match(pack.surfaceFile.replace(/\\/g, "/"), new RegExp(`graphcompose-${line.replace(".", "\\.")}/api/authoring\\.json$`));
    assert.equal(Object.keys(pack.families).length, 35);
  }
});

// --- google-fonts: dynamic pack resolution, resolved-version.json & fallback -

test("loadBundledGoogleFamilies selects active pack via options, env, resolved-version.json, numeric sort, and fallback", () => {
  const root = makeTempDir("gc-fonts-packs-");
  try {
    const versionsDir = path.join(root, "skills", "versions");
    const pack22 = path.join(versionsDir, "graphcompose-2.2");
    const pack25 = path.join(versionsDir, "graphcompose-2.5", "api");
    const pack210 = path.join(versionsDir, "graphcompose-2.10", "api");
    fs.mkdirSync(pack22, { recursive: true });
    fs.mkdirSync(pack25, { recursive: true });
    fs.mkdirSync(pack210, { recursive: true });

    fs.writeFileSync(
      path.join(pack22, "api-surface.json"),
      JSON.stringify(makeSurfaceJson("2.2.2", ["HELVETICA", "LATO", "PACK_TWO_TWO_ONLY"])),
    );
    fs.writeFileSync(
      path.join(pack25, "authoring.json"),
      JSON.stringify(makeSurfaceJson("2.5.0", ["DEFAULT", "LATO", "PACK_TWO_FIVE_ONLY"])),
    );
    fs.writeFileSync(
      path.join(pack210, "authoring.json"),
      JSON.stringify(makeSurfaceJson("2.10.0", ["TIMES_ROMAN", "LATO", "PACK_TWO_TEN_ONLY"])),
    );

    // 1. Default selects highest available 2.2+ pack numerically (2.10 > 2.5).
    const highest = loadBundledGoogleFamilies({ versionsDir, env: {} });
    assert.equal(highest.source, "pack");
    assert.equal(highest.packName, "graphcompose-2.10");
    assert.equal(highest.families["pack two ten only"], "PACK_TWO_TEN_ONLY");
    assert.equal(highest.families["pack two two only"], undefined);

    // 2. Explicit version selects 2.2 api-surface.json.
    const resolved22 = resolveFontRole(
      { role: "body", family: "Pack Two Two Only" },
      { versionsDir, version: "2.2.2", env: {} },
    );
    assert.equal(resolved22.source, "graphcompose-bundled");
    assert.equal(resolved22.status, "ok");
    assert.equal(resolved22.fontName, "PACK_TWO_TWO_ONLY");

    const missingIn22 = resolveFontRole(
      { role: "body", family: "Pack Two Five Only", source: "graphcompose-bundled" },
      { versionsDir, version: "2.2.2", env: {} },
    );
    assert.equal(missingIn22.status, "manual_drop_required");
    assert.match(missingIn22.notes, /GraphCompose 2\.2\.2 DefaultFonts/);

    // 3. resolved-version.json discovered by walking up from revisionDir.
    const workspaceDir = path.join(root, "workspace");
    const revisionDir = path.join(workspaceDir, "projects", "demo", "revisions", "revision-001");
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "resolved-version.json"),
      JSON.stringify({
        schemaVersion: 1,
        resolvedAt: "2026-12-11T00:00:00Z",
        version: "2.5.0",
        line: "2.5",
        skillPack: "skills/versions/graphcompose-2.5",
        build: null,
      }),
    );

    const fromRevision = resolveFontRole(
      { role: "heading", family: "Pack Two Five Only" },
      { versionsDir, revisionDir, env: {} },
    );
    assert.equal(fromRevision.source, "graphcompose-bundled");
    assert.equal(fromRevision.status, "ok");
    assert.equal(fromRevision.fontName, "PACK_TWO_FIVE_ONLY");

    // 4. Env overrides resolved-version.json; explicit option overrides env.
    const fromEnv = loadBundledGoogleFamilies({
      versionsDir,
      revisionDir,
      env: { GRAPHCOMPOSE_VERSION: "2.2" },
    });
    assert.equal(fromEnv.packName, "graphcompose-2.2");

    const explicitBeatsEnv = loadBundledGoogleFamilies({
      versionsDir,
      revisionDir,
      skillPack: "skills/versions/graphcompose-2.5",
      env: { GRAPHCOMPOSE_VERSION: "2.2" },
    });
    assert.equal(explicitBeatsEnv.packName, "graphcompose-2.5");

    // 5. Absolute skillPack inside resolved-version.json is refused (only relative packs inside versionsDir),
    //    whereas explicit options.skillPack allows an absolute directory.
    const externalPack = path.join(root, "external-pack");
    fs.mkdirSync(path.join(externalPack, "api"), { recursive: true });
    fs.writeFileSync(
      path.join(externalPack, "api", "authoring.json"),
      JSON.stringify(makeSurfaceJson("9.9.0", ["LATO", "EXTERNAL_ONLY_FONT"])),
    );
    fs.writeFileSync(
      path.join(workspaceDir, "resolved-version.json"),
      JSON.stringify({
        schemaVersion: 1,
        resolvedAt: "2026-12-11T00:00:00Z",
        version: "9.9.0",
        line: null,
        skillPack: externalPack,
        build: null,
      }),
    );
    const refusedExternal = loadBundledGoogleFamilies({ versionsDir, revisionDir, env: {} });
    assert.equal(refusedExternal.packName, "graphcompose-2.10");
    assert.equal(refusedExternal.families["external only font"], undefined);

    const allowedExplicitExternal = loadBundledGoogleFamilies({
      versionsDir,
      skillPack: externalPack,
      env: {},
    });
    assert.equal(allowedExplicitExternal.families["external only font"], "EXTERNAL_ONLY_FONT");

    // 6. Malformed resolved-version.json degrades cleanly to highest pack.
    fs.writeFileSync(path.join(workspaceDir, "resolved-version.json"), "{not-json");
    const degraded = loadBundledGoogleFamilies({ versionsDir, revisionDir, env: {} });
    assert.equal(degraded.source, "pack");
    assert.equal(degraded.packName, "graphcompose-2.10");

    // 7. Absent skills/versions falls back to frozen 35-family 2.2+ table.
    const missingVersionsDir = path.join(root, "does-not-exist");
    const fallback = loadBundledGoogleFamilies({ versionsDir: missingVersionsDir, env: {} });
    assert.equal(fallback.source, "fallback");
    assert.equal(fallback.version, "2.2+");
    assert.equal(Object.keys(fallback.families).length, 35);
    assert.equal(fallback.families["jetbrains mono"], "JETBRAINS_MONO");

    const fallbackRole = resolveFontRole(
      { role: "code", family: "JetBrains Mono", source: "graphcompose-bundled" },
      { versionsDir: missingVersionsDir, env: {} },
    );
    assert.equal(fallbackRole.status, "ok");
    assert.equal(fallbackRole.fontName, "JETBRAINS_MONO");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- CLI integration: font-only resolution without network -------------------

function cleanFontEnv() {
  const env = { ...process.env };
  delete env.GRAPHCOMPOSE_VERSION;
  delete env.GRAPHCOMPOSE_SKILL_PACK;
  return env;
}

test("asset-resolver CLI resolves 2.2+ bundled fonts using workspace resolved-version.json", async () => {
  const root = makeTempDir("gc-cli-fonts-");
  try {
    const revisionDir = path.join(root, "projects", "demo", "revisions", "revision-001");
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.writeFileSync(
      path.join(root, "resolved-version.json"),
      JSON.stringify({
        schemaVersion: 1,
        resolvedAt: "2026-12-11T00:00:00Z",
        version: "2.2.2",
        line: "2.2",
        skillPack: "skills/versions/graphcompose-2.2",
        build: null,
      }),
    );
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [],
        fonts: [
          { role: "code", family: "JetBrains Mono", weights: [400, 700], source: "graphcompose-bundled" },
          { role: "display", family: "Gothic A1" },
          { role: "body", family: "Helvetica", source: "standard14" },
          { role: "accent", family: "Inter", weights: [500], source: "google-fonts" },
          { role: "unbundled", family: "Inter", source: "graphcompose-bundled" },
        ],
      }),
    );

    await runCliForFontTest(["--revision", revisionDir], revisionDir);

    const manifest = JSON.parse(fs.readFileSync(path.join(revisionDir, "assets-manifest.json"), "utf8"));
    assert.equal(manifest.fonts.code.status, "ok");
    assert.equal(manifest.fonts.code.fontName, "JETBRAINS_MONO");
    assert.equal(manifest.fonts.display.status, "ok");
    assert.equal(manifest.fonts.display.source, "graphcompose-bundled");
    assert.equal(manifest.fonts.display.fontName, "GOTHIC_A1");
    assert.equal(manifest.fonts.body.status, "ok");
    assert.equal(manifest.fonts.body.fontName, "HELVETICA");
    assert.equal(manifest.fonts.accent.status, "manual_drop_required");
    assert.equal(manifest.fonts.accent.fontName, null);
    assert.equal(manifest.fonts.unbundled.status, "manual_drop_required");
    // Proves CLI actually read the 2.2 pack via resolved-version.json rather than defaulting to the highest installed pack.
    assert.match(manifest.fonts.unbundled.notes, /GraphCompose 2\.2\.[0-9x]+ DefaultFonts/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("asset-resolver CLI forwards --skill-pack and --version and rejects bare flags without values", async () => {
  const root = makeTempDir("gc-cli-flags-");
  try {
    const revisionDir = path.join(root, "revision-001");
    const customPackDir = path.join(root, "custom-pack");
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.mkdirSync(path.join(customPackDir, "api"), { recursive: true });
    fs.writeFileSync(
      path.join(customPackDir, "api", "authoring.json"),
      JSON.stringify(makeSurfaceJson("2.9.0", ["LATO", "CLI_SENTINEL_FONT"])),
    );
    fs.writeFileSync(
      path.join(revisionDir, "asset-request.json"),
      JSON.stringify({
        icons: [],
        fonts: [
          { role: "sentinel", family: "Cli Sentinel Font" },
          { role: "missing", family: "Not Present", source: "graphcompose-bundled" },
        ],
      }),
    );

    await runCliForFontTest(["--revision", revisionDir, "--skill-pack", customPackDir], revisionDir);
    const manifestByPack = JSON.parse(fs.readFileSync(path.join(revisionDir, "assets-manifest.json"), "utf8"));
    assert.equal(manifestByPack.fonts.sentinel.status, "ok");
    assert.equal(manifestByPack.fonts.sentinel.fontName, "CLI_SENTINEL_FONT");
    assert.match(manifestByPack.fonts.missing.notes, /GraphCompose 2\.9\.0 DefaultFonts/);

    await runCliForFontTest(["--revision", revisionDir, "--version", "2.2"], revisionDir);
    const manifestByVersion = JSON.parse(fs.readFileSync(path.join(revisionDir, "assets-manifest.json"), "utf8"));
    assert.equal(manifestByVersion.fonts.sentinel.status, "manual_drop_required");
    assert.match(manifestByVersion.fonts.missing.notes, /GraphCompose 2\.2\.[0-9x]+ DefaultFonts/);

    const bareVersion = spawnSync(
      process.execPath,
      [CLI_PATH, "--revision", revisionDir, "--version"],
      { encoding: "utf8", env: cleanFontEnv() },
    );
    assert.notEqual(bareVersion.status, 0);
    assert.match(bareVersion.stderr, /flag --version requires a value/);

    const barePack = spawnSync(
      process.execPath,
      [CLI_PATH, "--revision", revisionDir, "--skill-pack", "--playwright"],
      { encoding: "utf8", env: cleanFontEnv() },
    );
    assert.notEqual(barePack.status, 0);
    assert.match(barePack.stderr, /flag --skill-pack requires a value/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
