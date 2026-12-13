/**
 * Skill validation gate for render scripts.
 *
 * Sits between the revision-existence check and the actual render
 * pipeline, and fails closed: every path that cannot establish a
 * `pass` verdict stops the render with exit status 4 — the symmetric
 * halt contract from skills/workflows/references/scope-routing.md
 * § "Skill validation applies to every scope".
 *
 * 1. The inputs are checked first. The project must pin a valid
 *    `targetGraphComposeVersion`, name a `skillPack` that is a
 *    `skills/versions/graphcompose-<major>.<minor>` folder of this
 *    install on the same minor line, and the install must carry the
 *    cache CLI and a skill manifest that lists skills.
 * 2. The verdict cache (tools/skill-validation-cache) is consulted, in
 *    the one directory the CLI resolves for this environment, which every
 *    command the gate prints names with `--cache`. The key is computed
 *    first, so a pack the CLI cannot hash halts as a pack error. On a HIT with verdict `pass`, the cached report is copied into the
 *    revision's skill-validation-report.md. A cached `halt` writes its
 *    report and stops the render; an unknown verdict, a malformed entry
 *    or a lookup that errors stops it too.
 * 3. On a clean MISS the pack is validated locally — every JSON file
 *    parses, and a bundle pack's routes name only symbols its API
 *    surfaces declare and constraints its claims assert. A pass is
 *    stored in the cache (only if the pack still hashes to the key that
 *    was checked), then written to the revision; a failed store stops
 *    the render. With GRAPHCOMPOSE_STRICT_SKILL_GATE=1 a MISS
 *    stops the render instead: only a verdict already in the cache is
 *    replayed. Cache entries do not record who stored them, so a pass an
 *    earlier non-strict render stored is replayed as well.
 *
 * Any other error inside the gate — a malformed pack shape, an
 * unwritable revision folder — also stops the render with exit 4.
 *
 * The report written on a MISS says what it rests on: the local checks
 * above, and the CI skill-fixtures matrix only when that matrix pins the
 * same GraphCompose version as the project. It never claims fixture
 * coverage for a coordinate no fixture builds against.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { assertPathInside, validateBuildVersion } from "./input-validation.mjs";
import { packLayout } from "./pack-surface.mjs";
import { compareVersions, readPinnedVersion } from "./version-resolver.mjs";

/** Set to "1" to refuse a render on a cache MISS instead of validating locally. */
export const STRICT_ENV = "GRAPHCOMPOSE_STRICT_SKILL_GATE";

/** Exit status of a render the gate stopped. */
export const HALT_EXIT_CODE = 4;

/** Where the strict-mode halt's printed `store` command wants the report file. */
export const STRICT_REPORT_PLACEHOLDER = "<report.md>";

const CACHE_KEY_PATTERN = /^[0-9a-f]{64}$/;

/** Why the gate stopped a render. Carries the line printed before exit 4. */
export class SkillGateHalt extends Error {
  constructor(message) {
    super(message);
    this.name = "SkillGateHalt";
  }
}

function halt(message) {
  throw new SkillGateHalt(message);
}

/**
 * Render-script entry point. Synchronous: render scripts are
 * spawnSync-shaped already, no async to thread.
 *
 * Exits the process with status 4 when the gate halts; returns only on pass.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot       absolute path to the repo root
 * @param {string} opts.revisionDir    absolute path to the revision folder
 * @param {object} opts.project        parsed template-project.json
 * @param {Record<string,string|undefined>} [opts.env] environment (default process.env)
 * @returns {{ verdict: "pass", source: "cache" | "fresh", key: string }}
 */
export function ensureSkillValidationVerdict(opts) {
  try {
    return evaluateSkillValidationGate(opts);
  } catch (err) {
    const reason =
      err instanceof SkillGateHalt
        ? err.message
        : `the skill validation gate failed: ${err instanceof Error ? err.message : String(err)}`;
    process.stderr.write(`[skill-cache] HALT: ${reason}\n`);
    process.exit(HALT_EXIT_CODE);
  }
}

/**
 * The gate without the process exit: returns on pass, throws
 * {@link SkillGateHalt} on every path that cannot establish one.
 *
 * @param {object} opts see {@link ensureSkillValidationVerdict}
 * @returns {{ verdict: "pass", source: "cache" | "fresh", key: string }}
 * @throws {SkillGateHalt}
 */
export function evaluateSkillValidationGate({ repoRoot, revisionDir, project, env = process.env }) {
  const log = (line) => process.stdout.write(`[skill-cache] ${line}\n`);

  const cacheCli = path.join(repoRoot, "tools", "skill-validation-cache", "bin", "skill-validation-cache.mjs");
  if (!fs.existsSync(cacheCli)) {
    halt(`the skill-validation cache CLI is missing from this install: ${cacheCli}`);
  }

  const version = checkTargetVersion(project);
  const { skillPackRel, skillPackDir } = checkSkillPack(repoRoot, project, version);
  const skillIds = readSkillIdsFromManifest(repoRoot);
  const targetCoordinate = deriveTargetCoordinate(version);
  const runCli = (args, input) =>
    spawnSync(process.execPath, [cacheCli, ...args], { cwd: repoRoot, encoding: "utf8", env, input });

  // One cache directory for every call below and for every command printed
  // for the user: a pasted command resolves the directory from the paster's
  // environment, which need not be the render's.
  const where = runCli(["cache-dir"]);
  const cacheDir = where.status === 0 ? safeParseJson(where.stdout)?.cacheDir : null;
  if (typeof cacheDir !== "string" || !path.isAbsolute(cacheDir)) {
    halt(`could not resolve the skill-validation cache directory (exit ${where.status ?? where.signal ?? "?"}): ${cliError(where)}`);
  }
  const baseArgs = [
    "--target", targetCoordinate,
    "--skills", skillIds.join(","),
    "--skill-pack", skillPackDir,
    "--cache", cacheDir,
  ];
  // A command the user can paste as printed: absolute paths, no PATH lookup,
  // the render's cache directory.
  const cliCommand = (args) => [`node "${cacheCli}"`, ...args, "--cache", `"${cacheDir}"`].join(" ");
  const removeHint = (key) => `Remove it with \`${cliCommand(["delete", "--key", key])}\`.`;

  // The key first: a pack the CLI cannot hash is a pack error, not a cache one.
  const keyResult = runCli(["key", ...baseArgs]);
  const parsedKey = keyResult.status === 0 ? safeParseJson(keyResult.stdout) : null;
  const key = parsedKey?.key;
  if (typeof key !== "string" || !CACHE_KEY_PATTERN.test(key)) {
    halt(`could not compute the cache key for ${skillPackRel} (exit ${keyResult.status}): ${cliError(keyResult)}`);
  }
  const fileCount = parsedKey.breakdown?.skillPackFileCount;
  if (!Number.isInteger(fileCount) || fileCount <= 0) {
    halt(`the skill pack ${skillPackRel} has no hashable files`);
  }

  log(`lookup target=${targetCoordinate} skills=${skillIds.length} pack=${skillPackRel} cache=${cacheDir}`);
  const lookup = runCli(["lookup", ...baseArgs]);

  if (lookup.status === 0) {
    const { key: hitKey, entry } = parseCacheHit(lookup.stdout, removeHint);
    if (hitKey !== key) {
      halt(`cache lookup answered for ${hitKey}, not ${key}: the pack changed during the check`);
    }
    if (entry.verdict === "halt") {
      writeReport(revisionDir, entry.reportBody, repoRoot);
      halt(`cached verdict blocks the render. reason: ${entry.reason || "<none>"}. See skill-fix-report.md.`);
    }
    if (entry.verdict !== "pass") {
      halt(`cached entry ${key} has an unknown verdict ${JSON.stringify(entry.verdict)}. ${removeHint(key)}`);
    }
    writeReport(revisionDir, entry.reportBody, repoRoot);
    log(`HIT key=${key.slice(0, 12)} verdict=pass`);
    return { verdict: "pass", source: "cache", key };
  }
  // Exit 1 is also how Node reports a CLI that failed to load; only the
  // CLI's own MISS line makes it a clean miss.
  if (lookup.status !== 1 || !/^cache MISS\b/.test(`${lookup.stderr ?? ""}`)) {
    halt(
      `cache lookup failed (exit ${lookup.status ?? lookup.signal ?? "?"}) in ${cacheDir}: ${cliError(lookup)}. ` +
        `If the entry for this key is corrupt: ${removeHint(key)}`,
    );
  }

  if (env?.[STRICT_ENV] === "1") {
    halt(
      `cache MISS for ${targetCoordinate} in ${cacheDir} with ${STRICT_ENV}=1 — only a verdict already in ` +
        "the cache may be replayed. Store the Skill Validator's verdict for exactly this key with `" +
        cliCommand([
          "store",
          "--target", targetCoordinate,
          "--skills", skillIds.join(","),
          "--skill-pack", `"${skillPackDir}"`,
          "--verdict", "pass",
          "--report", STRICT_REPORT_PLACEHOLDER,
        ]) +
        `\` (with \`--verdict halt\` for a failing report, and ${STRICT_REPORT_PLACEHOLDER} the report file), ` +
        "or unset the variable.",
    );
  }

  log("MISS — validating the skill pack locally");
  let checks;
  try {
    checks = validateSkillPackLocally(skillPackDir, fileCount);
  } catch (err) {
    if (err instanceof SkillGateHalt) throw err;
    halt(`skill pack ${skillPackRel} is malformed: ${err.message}`);
  }
  const report = buildLocalValidationReport({
    targetCoordinate,
    version,
    skillIds,
    skillPackRel,
    repoRoot,
    cacheKey: key,
    checks,
  });

  const store = runCli(
    [
      "store", ...baseArgs,
      "--verdict", "pass",
      "--reason", "local skill-pack validation by the render gate",
      "--expect-key", key,
    ],
    report,
  );
  const storedKey = store.status === 0 ? safeParseJson(store.stdout)?.key : null;
  if (store.status !== 0) {
    halt(`storing the verdict failed (exit ${store.status ?? store.signal ?? "?"}): ${cliError(store)}`);
  }
  if (storedKey !== key) {
    // The pass landed under a key nothing validated; take it back out.
    let stuck = "";
    if (typeof storedKey === "string" && CACHE_KEY_PATTERN.test(storedKey)) {
      const removed = runCli(["delete", "--key", storedKey, "--cache", cacheDir]);
      if (removed.status !== 0) {
        stuck = ` The unvalidated pass under ${storedKey} could not be removed (${cliError(removed)}). ${removeHint(storedKey)}`;
      }
    }
    halt(`the verdict was stored under ${String(storedKey).slice(0, 12)}, not ${key.slice(0, 12)}: the pack changed during the check.${stuck}`);
  }
  writeReport(revisionDir, report, repoRoot);
  log(`STORED key=${key.slice(0, 12)} (local validation: ${checks.layout} pack, ${fileCount} files)`);
  return { verdict: "pass", source: "fresh", key };
}

function cliError(result) {
  if (result.error) return result.error.message;
  const text = `${result.stderr ?? ""}`.trim();
  return text ? text.split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, 3).join(" | ") : "<no output>";
}

/**
 * `targetGraphComposeVersion`, validated as X.Y.Z with an optional safe
 * prerelease. A leading `v` (how JitPack tags are pinned, and what the
 * version resolver records for them) is accepted and dropped.
 */
function checkTargetVersion(project) {
  const raw = project?.targetGraphComposeVersion;
  if (raw === undefined || raw === null || raw === "") {
    halt("template-project.json has no targetGraphComposeVersion");
  }
  try {
    return validateBuildVersion(typeof raw === "string" ? raw.replace(/^v/, "") : raw, "targetGraphComposeVersion");
  } catch (err) {
    halt(err.message);
  }
}

/**
 * `skillPack`, which must be `skills/versions/graphcompose-<line>` of this
 * install, an existing directory, on the same major.minor line as `version`.
 */
function checkSkillPack(repoRoot, project, version) {
  const skillPackRel = project?.skillPack;
  if (typeof skillPackRel !== "string" || skillPackRel.trim() === "") {
    halt("template-project.json has no skillPack");
  }
  const versionsDir = path.join(repoRoot, "skills", "versions");
  let skillPackDir;
  try {
    skillPackDir = assertPathInside(versionsDir, path.resolve(repoRoot, skillPackRel), {
      label: "skillPack",
      allowEqual: false,
    });
  } catch (err) {
    halt(err.message);
  }
  const [major, minor] = version.split(".");
  const expected = `graphcompose-${major}.${minor}`;
  if (path.dirname(skillPackDir) !== path.resolve(versionsDir) || path.basename(skillPackDir) !== expected) {
    halt(
      `skillPack ${JSON.stringify(skillPackRel)} does not match targetGraphComposeVersion ${version}: ` +
        `expected skills/versions/${expected}`,
    );
  }
  let stat;
  try {
    stat = fs.statSync(skillPackDir);
  } catch {
    halt(`skill pack does not exist: ${skillPackDir}`);
  }
  if (!stat.isDirectory()) halt(`skill pack is not a directory: ${skillPackDir}`);
  return { skillPackRel, skillPackDir };
}

function readSkillIdsFromManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, "skills", "skill-manifest.json");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    halt(`cannot read the skill manifest ${manifestPath}: ${err.message}`);
  }
  const ids = Array.isArray(data?.skills)
    ? data.skills.map((s) => s?.id).filter((id) => typeof id === "string" && id.trim() !== "")
    : [];
  if (ids.length === 0) halt(`the skill manifest ${manifestPath} lists no skills`);
  return ids;
}

/** Validate the shape of a `lookup` hit; anything off is a halt, not a MISS. */
function parseCacheHit(stdout, removeHint) {
  const parsed = safeParseJson(stdout);
  const key = parsed?.key;
  const entry = parsed?.entry;
  if (typeof key !== "string" || !CACHE_KEY_PATTERN.test(key)) {
    halt("cache lookup exited 0 without a valid key");
  }
  if (!entry || typeof entry !== "object") halt(`cached entry ${key} is not an object. ${removeHint(key)}`);
  if (typeof entry.reportBody !== "string" || entry.reportBody.replace(/^\uFEFF/, "").trim() === "") {
    halt(`cached entry ${key} has no reportBody. ${removeHint(key)}`);
  }
  return { key, entry };
}

function deriveTargetCoordinate(version) {
  // 1.6.7+ ships on Maven Central; pre-1.6.7 lives on JitPack.
  if (compareVersions(version, "1.6.7") >= 0) {
    return `io.github.demchaav:graph-compose:${version}`;
  }
  return `com.github.DemchaAV:GraphCompose:v${version}`;
}

/**
 * Structural checks the gate runs itself on a cache MISS.
 *
 * Every non-hidden .json file in the pack must parse. A bundle pack
 * (`api/` + `manifest.json`) must also carry `routing/tasks.json`, its
 * API surfaces must declare symbols, and every route must name only
 * symbols those surfaces declare and constraints `claims/index.json`
 * asserts as behaviour — the same rule `scripts/check-bundle-consistency.mjs`
 * applies. A flat pack must carry at least one .md file.
 *
 * @param {string} packDir absolute path to the pack
 * @param {number} fileCount hashable files the cache key covered
 * @returns {{ layout: string, fileCount: number, jsonFiles: number, routes: number, symbols: number, behaviours: number }}
 * @throws {SkillGateHalt}
 */
export function validateSkillPackLocally(packDir, fileCount) {
  const files = listPackFiles(packDir);
  const json = new Map();
  const ext = (f) => path.extname(f).toLowerCase();
  for (const rel of files.filter((f) => ext(f) === ".json")) {
    try {
      json.set(rel, JSON.parse(fs.readFileSync(path.join(packDir, ...rel.split("/")), "utf8")));
    } catch (err) {
      halt(`skill pack file ${rel} does not parse: ${err.message}`);
    }
  }
  const isBundle = packLayout(packDir) === "bundle";
  const result = { layout: isBundle ? "bundle" : "flat", fileCount, jsonFiles: json.size, routes: 0, symbols: 0, behaviours: 0 };

  if (!isBundle) {
    if (!files.some((f) => ext(f) === ".md")) halt(`skill pack ${packDir} has no .md skill files`);
    return result;
  }

  const manifest = json.get("manifest.json");
  if (manifest === undefined) halt("bundle pack has no readable manifest.json");
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    halt("bundle manifest.json is not a JSON object");
  }
  const tasksDoc = json.get("routing/tasks.json");
  if (!tasksDoc) halt("bundle pack has no routing/tasks.json");
  if (!Array.isArray(tasksDoc.tasks)) halt("routing/tasks.json has no tasks array");
  const listOf = (value, what) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) halt(`bundle pack is malformed: ${what} is not an array`);
    return value;
  };
  const claimsDoc = json.get("claims/index.json");
  const behaviours = new Set(Object.keys(claimsDoc?.claims?.behavior ?? {}));

  const symbols = new Set();
  for (const [rel, doc] of json) {
    if (!/^api\/[^/]+\.json$/.test(rel) || rel === "api/excluded.json") continue;
    for (const pkg of listOf(doc?.packages, `${rel} packages`)) {
      for (const type of listOf(pkg?.types, `${rel} types`)) {
        if (type?.name) symbols.add(type.name);
        for (const member of listOf(type?.members, `${rel} members`)) {
          if (member?.name) {
            symbols.add(member.name);
            if (type?.name) symbols.add(`${type.name}.${member.name}`);
          }
        }
      }
    }
  }
  if (symbols.size === 0) halt("bundle pack API surfaces (api/*.json) declare no symbols");

  const problems = [];
  for (const route of tasksDoc.tasks) {
    for (const id of listOf(route?.constraints, `route "${route?.task}" constraints`)) {
      if (!behaviours.has(id)) problems.push(`route "${route.task}" names the constraint "${id}", which no claim asserts`);
    }
    for (const symbol of listOf(route?.symbols, `route "${route?.task}" symbols`)) {
      if (!symbols.has(symbol)) problems.push(`route "${route.task}" names the symbol "${symbol}", which the API surfaces do not declare`);
    }
  }
  if (problems.length > 0) {
    halt(`bundle pack is inconsistent: ${problems.join("; ")}`);
  }
  return { ...result, routes: tasksDoc.tasks.length, symbols: symbols.size, behaviours: behaviours.size };
}

/** Non-hidden files under `packDir`, as POSIX relative paths. */
function listPackFiles(packDir) {
  const out = [];
  const pending = [""];
  while (pending.length > 0) {
    const rel = pending.pop();
    for (const entry of fs.readdirSync(path.join(packDir, rel), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) pending.push(childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  }
  return out.sort();
}

function writeReport(revisionDir, body, repoRoot) {
  const reportPath = path.join(revisionDir, "skill-validation-report.md");
  fs.writeFileSync(reportPath, retargetChecklistLink(body, revisionDir, repoRoot), "utf8");
}

/** `[…api-compatibility-checklist.md](<anything>)`, however deep it was written. */
const CHECKLIST_LINK_RE = /\[([^\]]*api-compatibility-checklist\.md)\]\(([^)]*)\)/g;

/**
 * Point the report's checklist link at the checklist, from where the report is.
 *
 * <p>The link used to be the constant `../../../../validation/…`, which is four
 * levels because that is what `<install>/examples/<project>/revisions/<id>/`
 * needs. A workspace is one level deeper —
 * `<host>/graphcompose-flow/projects/<project>/revisions/<id>/` — so every
 * report written in the canonical layout has carried a link to nothing, and the
 * repository-contract link check fails on it the moment the workspace sits
 * inside a clone of the harness.</p>
 *
 * <p>A workspace in the user's own tree cannot reach the checklist with dots at
 * all: it lives in the harness install, which is a plugin cache directory whose
 * path carries a version. There the checklist is named and not linked — a
 * broken link and a machine-specific one are both worse than a filename.</p>
 *
 * <p>Applied at write time rather than where the body is built, so a body
 * replayed from the verdict cache — including one cached by a version that
 * hardcoded the four levels — is retargeted for the revision it lands in.</p>
 *
 * @param {string} body report markdown
 * @param {string} revisionDir absolute path to the revision folder
 * @param {string} repoRoot absolute path to the harness root
 * @returns {string} the body, with the checklist reference resolved
 */
export function retargetChecklistLink(body, revisionDir, repoRoot) {
  const checklist = path.join(repoRoot, "validation", "api-compatibility-checklist.md");
  const inHarness = isInside(repoRoot, revisionDir);
  const target = path.relative(revisionDir, checklist).split(path.sep).join("/");
  return body.replace(CHECKLIST_LINK_RE, (_match, label) =>
    inHarness ? `[${label}](${target})` : `\`${label}\` (in the harness install)`,
  );
}

/** Whether `child` is `parent` or sits under it. */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The report a local validation writes. It names the checks that ran, and
 * counts a skill as fixture-backed only when the CI skill-fixtures matrix
 * builds against this very GraphCompose version.
 */
function buildLocalValidationReport({ targetCoordinate, version, skillIds, skillPackRel, repoRoot, cacheKey, checks }) {
  const fixtureMatrix = readFixtureMatrixFromCi(repoRoot);
  const fixtureVersions = readFixtureVersions(repoRoot, fixtureMatrix);
  const fixturesPinTarget =
    fixtureMatrix.length > 0 &&
    fixtureMatrix.every((f) => fixtureVersions.get(f) === version);
  const coverage = fixturesPinTarget ? readFixtureCoverageFromChecklist(repoRoot) : new Map();
  const { covered, uncovered } = splitSkillsByCoverage(skillIds, coverage);
  const list = (ids, none) => (ids.length ? ids.map((id) => `- \`${id}\``).join("\n") : none);

  const pinned = [...new Set(fixtureMatrix.map((f) => fixtureVersions.get(f) ?? "unknown"))];
  let fixtureSection;
  if (fixtureMatrix.length === 0) {
    fixtureSection =
      "No CI skill-fixtures matrix was found in this install, so no skill is\n" +
      "claimed to be fixture-validated.\n";
  } else if (fixturesPinTarget) {
    fixtureSection =
      `The CI skill-fixtures matrix in \`.github/workflows/ci.yml\` builds every\n` +
      `fixture below against GraphCompose \`${version}\`, the version this project\n` +
      "pins. A skill counts as fixture-backed when its row in\n" +
      "[validation/api-compatibility-checklist.md](validation/api-compatibility-checklist.md)\n" +
      "says `yes` for both `Fixture exists` and `Fixture executed`. A failing\n" +
      "fixture blocks the merge, so the list holds for a commit whose CI is green.\n\n" +
      fixtureMatrix.map((f) => `- \`examples/skill-fixtures/${f}\``).join("\n") +
      "\n";
  } else {
    fixtureSection =
      `The CI skill-fixtures matrix pins GraphCompose ${pinned.map((v) => `\`${v}\``).join(", ")},\n` +
      `not \`${version}\`. No CI fixture builds against this coordinate, so no\n` +
      "skill is fixture-validated for it; the verdict rests on the local checks\n" +
      "above alone.\n";
  }

  const bundleLines =
    checks.layout === "bundle"
      ? `- \`routing/tasks.json\`: ${checks.routes} route(s), each naming only symbols the\n` +
        `  API surfaces declare (${checks.symbols} symbol(s)) and constraints\n` +
        `  \`claims/index.json\` asserts (${checks.behaviours} behaviour claim(s)).\n`
      : "";

  return (
    "# Skill Validation Report (local validation)\n" +
    "\n" +
    (uncovered.length > 0
      ? "**partial: true** — not every skill is fixture-validated for this\n" +
        "coordinate; see \"Not fixture-validated\" below.\n\n"
      : "") +
    `Target coordinate: \`${targetCoordinate}\`  \n` +
    `Skill pack: \`${skillPackRel}\`  \n` +
    `Cache key: \`${cacheKey}\`\n` +
    "\n" +
    "## Source\n" +
    "\n" +
    "This report was written by the render gate on a verdict-cache miss, not\n" +
    "by the Skill Validator Agent. No fixture was compiled or run for it.\n" +
    "\n" +
    "## Local checks (all passed)\n" +
    "\n" +
    `- \`targetGraphComposeVersion\` \`${version}\` is a valid version, and the\n` +
    `  pack \`${skillPackRel}\` is a pack of this install on the same minor line.\n` +
    `- The cache key covers ${checks.fileCount} .md/.json file(s) in the pack.\n` +
    `- Every JSON file in the pack parses (${checks.jsonFiles} file(s); ${checks.layout} pack).\n` +
    bundleLines +
    "\n" +
    "## CI fixture coverage\n" +
    "\n" +
    fixtureSection +
    "\n" +
    "## Fixture-backed for this coordinate\n" +
    "\n" +
    list(covered, "- (none)") +
    "\n" +
    "\n" +
    "## Not fixture-validated (verdict pass on the local checks only)\n" +
    "\n" +
    list(uncovered, "- (none)") +
    "\n" +
    "\n" +
    "## Notes\n" +
    "\n" +
    "- An agent-driven Skill Validator pass writes a richer report and can\n" +
    "  catch per-skill drift these checks cannot. Set\n" +
    `  \`${STRICT_ENV}=1\` to refuse a render whose verdict is not already\n` +
    "  in the cache instead of running these checks.\n" +
    "\n" +
    "verdict: pass\n"
  );
}

/** The GraphCompose version each fixture's pom.xml depends on, by fixture name. */
function readFixtureVersions(repoRoot, fixtures) {
  const out = new Map();
  for (const fixture of fixtures) {
    const pom = path.join(repoRoot, "examples", "skill-fixtures", fixture, "pom.xml");
    if (!fs.existsSync(pom)) continue;
    // The version resolver's reader: comments and dependencyManagement-only
    // pins do not count, and a property reference is resolved.
    const pinned = readPinnedVersion(pom);
    if (pinned?.version) out.set(fixture, pinned.version);
  }
  return out;
}

function readFixtureCoverageFromChecklist(repoRoot) {
  const checklistPath = path.join(repoRoot, "validation", "api-compatibility-checklist.md");
  if (!fs.existsSync(checklistPath)) return new Map();
  const text = fs.readFileSync(checklistPath, "utf8");
  const lines = text.split(/\r?\n/);
  const coverage = new Map();
  for (const raw of lines) {
    // Skip header / separator rows; only data rows have `| skill-id | ... |`.
    if (!raw.startsWith("|")) continue;
    if (/^\|\s*-+\s*\|/.test(raw)) continue;
    const cells = raw.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 5) continue;
    const skillId = cells[0];
    const fixtureExists = cells[3]?.toLowerCase();
    const fixtureExecuted = cells[4]?.toLowerCase();
    if (!skillId || skillId === "skill id") continue;
    const fixtureBacked = fixtureExists === "yes" && fixtureExecuted.startsWith("yes");
    coverage.set(skillId, fixtureBacked);
  }
  return coverage;
}

function splitSkillsByCoverage(skillIds, coverage) {
  const covered = [];
  const uncovered = [];
  for (const id of skillIds) {
    if (coverage.get(id) === true) covered.push(id);
    else uncovered.push(id);
  }
  return { covered, uncovered };
}

function readFixtureMatrixFromCi(repoRoot) {
  const ciYaml = path.join(repoRoot, ".github", "workflows", "ci.yml");
  if (!fs.existsSync(ciYaml)) return [];
  const text = fs.readFileSync(ciYaml, "utf8");
  // Naive read: pick lines in the skill-fixtures matrix block. Good
  // enough — the matrix list is explicit, no anchors.
  const lines = text.split(/\r?\n/);
  const out = [];
  let inFixtures = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*fixture:\s*$/.test(line)) {
      inFixtures = true;
      continue;
    }
    if (inFixtures) {
      const m = line.match(/^\s*-\s+([A-Za-z0-9_\-./]+)\s*$/);
      if (m) {
        out.push(m[1]);
        continue;
      }
      if (line.trim().length > 0 && !line.startsWith("        ")) {
        break;
      }
    }
  }
  return out;
}
