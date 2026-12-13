#!/usr/bin/env node
/**
 * scripts/test/skill-validation-gate.test.mjs — the one thing in the gate that
 * depends on where the revision is: the link to the API-compatibility checklist
 * the report says it parsed coverage from.
 *
 * It was the constant `../../../../validation/…`, right for the harness's own
 * `examples/<project>/revisions/<id>/` and wrong for every workspace, which is
 * one level deeper. The repository-contract link check finds it the moment a
 * workspace sits inside a clone of the harness.
 *
 *   node --test "scripts/test/**\/*.test.mjs"
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  HALT_EXIT_CODE,
  SkillGateHalt,
  STRICT_ENV,
  STRICT_REPORT_PLACEHOLDER,
  evaluateSkillValidationGate,
  retargetChecklistLink,
} from "../lib/skill-validation-gate.mjs";
import { availableSkillPacks } from "../lib/version-resolver.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const BODY =
  "Fixture coverage is parsed from\n" +
  "[validation/api-compatibility-checklist.md](validation/api-compatibility-checklist.md)\n" +
  "— rows whose `Fixture exists` column starts with `yes`.\n";

const HARNESS = path.resolve("C:", "harness");

/** Where the link points, as written in the report. */
function target(body) {
  return /\]\(([^)]*)\)/.exec(body)?.[1] ?? null;
}

test("the harness's own examples get the four levels they have always needed", () => {
  const revision = path.join(HARNESS, "examples", "cv-reference", "revisions", "revision-001");
  assert.equal(
    target(retargetChecklistLink(BODY, revision, HARNESS)),
    "../../../../validation/api-compatibility-checklist.md",
  );
});

test("a workspace inside the harness is one level deeper, and gets five", () => {
  const revision = path.join(
    HARNESS,
    "graphcompose-flow",
    "projects",
    "navy-gold-cv",
    "revisions",
    "revision-008",
  );
  assert.equal(
    target(retargetChecklistLink(BODY, revision, HARNESS)),
    "../../../../../validation/api-compatibility-checklist.md",
  );
});

test("a workspace in the user's own tree names the checklist instead of linking to it", () => {
  const revision = path.resolve(
    "C:",
    "Users",
    "someone",
    "app",
    "graphcompose-flow",
    "projects",
    "invoice",
    "revisions",
    "revision-001",
  );
  const written = retargetChecklistLink(BODY, revision, HARNESS);

  // A link out of the workspace and into a versioned plugin-cache directory
  // resolves on exactly one machine until the next update. A filename does not
  // pretend to.
  assert.equal(target(written), null);
  assert.match(written, /`validation\/api-compatibility-checklist\.md` \(in the harness install\)/);
});

test("a body replayed from the cache is retargeted for the revision it lands in", () => {
  // What every cached verdict written before this holds: the hardcoded four.
  const cached =
    "[validation/api-compatibility-checklist.md]" +
    "(../../../../validation/api-compatibility-checklist.md)\n";
  const revision = path.join(HARNESS, "graphcompose-flow", "projects", "x", "revisions", "revision-001");

  assert.equal(
    target(retargetChecklistLink(cached, revision, HARNESS)),
    "../../../../../validation/api-compatibility-checklist.md",
  );
});

test("a report with no checklist reference is left alone", () => {
  const body = "# Skill Validation Report\n\nverdict: pass\n";
  assert.equal(retargetChecklistLink(body, path.join(HARNESS, "examples", "x"), HARNESS), body);
});

// --- the fail-closed gate ---------------------------------------------------
//
// Each case builds a throwaway install (the cache CLI, the manifest and the
// packs it needs, copied from this repository) and a throwaway cache, so no
// verdict is ever read from or written to the user's real cache.

const CLI_REL = path.join("tools", "skill-validation-cache", "bin", "skill-validation-cache.mjs");

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gcsvg-${label}-`));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copy(rel, root) {
  fs.cpSync(path.join(REPO_ROOT, rel), path.join(root, rel), { recursive: true });
}

/**
 * A minimal install: cache CLI, manifest, the named packs and, with
 * `fixtures`, the CI matrix + fixture poms + checklist the report reads.
 */
function install(label, { packs = [], fixtures = false } = {}) {
  const root = tempDir(label);
  for (const rel of [
    "tools/skill-validation-cache/bin",
    "tools/skill-validation-cache/src",
    "tools/skill-validation-cache/package.json",
    "skills/skill-manifest.json",
  ]) {
    copy(rel, root);
  }
  for (const pack of packs) copy(`skills/versions/graphcompose-${pack}`, root);
  if (fixtures) {
    copy(".github/workflows/ci.yml", root);
    copy("examples/skill-fixtures", root);
    copy("validation/api-compatibility-checklist.md", root);
  }
  const revision = path.join(root, "examples", "demo", "revisions", "revision-001");
  fs.mkdirSync(revision, { recursive: true });
  const cache = path.join(tempDir(`${label}-cache`), "cache");
  const env = { ...process.env, GRAPHCOMPOSE_SKILL_CACHE_DIR: cache };
  delete env[STRICT_ENV];
  return { root, revision, cache, env };
}

/**
 * Replace the cache CLI with a script that answers each subcommand as told,
 * appending every argv it was called with to `<root>/cli-calls.log`.
 * `cache-dir` and `key` answer as the real CLI would unless told otherwise.
 */
function fakeCli(root, given) {
  const log = path.join(root, "cli-calls.log");
  const answers = {
    "cache-dir": { status: 0, stdout: JSON.stringify({ cacheDir: path.join(root, "fake-cache") }) },
    key: { status: 0, stdout: JSON.stringify({ key: KEY, breakdown: { skillPackFileCount: 31 } }) },
    ...given,
  };
  const body =
    "const answers = " + JSON.stringify(answers) + ";\n" +
    "require('node:fs').appendFileSync(" + JSON.stringify(log) + ", JSON.stringify(process.argv.slice(2)) + '\\n');\n" +
    "const a = answers[process.argv[2]] ?? { status: 0, stdout: '' };\n" +
    "process.stdout.write(a.stdout ?? '');\n" +
    "process.stderr.write(a.stderr ?? '');\n" +
    "process.exitCode = a.status;\n";
  fs.writeFileSync(path.join(root, CLI_REL.replace(/\.mjs$/, ".cjs")), body);
  fs.writeFileSync(path.join(root, CLI_REL), "import './skill-validation-cache.cjs';\n");
}

function cliCalls(root) {
  const log = path.join(root, "cli-calls.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

function project(version, pack) {
  return {
    targetGraphComposeVersion: version,
    skillPack: pack === undefined ? undefined : `skills/versions/${pack}`,
  };
}

function gate(ctx, proj, extraEnv = {}) {
  return evaluateSkillValidationGate({
    repoRoot: ctx.root,
    revisionDir: ctx.revision,
    project: proj,
    env: { ...ctx.env, ...extraEnv },
  });
}

function reportPath(ctx) {
  return path.join(ctx.revision, "skill-validation-report.md");
}

function packFile(ctx, line, ...rel) {
  return path.join(ctx.root, "skills", "versions", `graphcompose-${line}`, ...rel);
}

function assertHalts(fn, pattern, message) {
  assert.throws(fn, (err) => err instanceof SkillGateHalt && pattern.test(err.message), message);
}

function cachedFiles(ctx) {
  return fs.existsSync(ctx.cache) ? fs.readdirSync(ctx.cache) : [];
}

const KEY = "a".repeat(64);

/** The first `node "…"` command in a halt message, as argv without `node`. */
function printedCommand(message) {
  const command = /`(node "[^`]+)`/.exec(message)?.[1];
  assert.ok(command, `no command in: ${message}`);
  const argv = command.match(/"[^"]*"|\S+/g).map((token) => token.replace(/^"(.*)"$/, "$1"));
  assert.equal(argv[0], "node");
  return argv.slice(1);
}

/** The halt message of `fn`, which must halt. */
function haltMessage(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SkillGateHalt, err.stack);
    return err.message;
  }
  assert.fail("expected a halt");
}

/**
 * Run a printed command the way someone pastes it: from another directory,
 * in an environment that says nothing about where the cache is.
 */
function paste(argv, cwd) {
  const env = { ...process.env };
  for (const name of ["GRAPHCOMPOSE_SKILL_CACHE_DIR", "GRAPHCOMPOSE_CACHE_DIR", "PLUGIN_DATA", "CLAUDE_PLUGIN_DATA"]) {
    delete env[name];
  }
  // A home of its own, so a command that ignored the printed --cache would
  // land somewhere this test can see is wrong instead of in the real cache.
  env.HOME = env.USERPROFILE = path.join(cwd, "home");
  return spawnSync(process.execPath, argv, { cwd, encoding: "utf8", env });
}
const REMOVE_KEY = new RegExp(`${KEY}\\b.*Remove it with \`node ".*skill-validation-cache\\.mjs" delete --key ${KEY} --cache ".*fake-cache"\``);

test("a clean MISS on a flat 1.7 pack validates locally, stores, then HITs", () => {
  const ctx = install("flat", { packs: ["1.7"], fixtures: true });
  const first = gate(ctx, project("1.7.0", "graphcompose-1.7"));
  assert.equal(first.verdict, "pass");
  assert.equal(first.source, "fresh");
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.deepEqual(cachedFiles(ctx), [`${first.key}.json`]);

  const report = fs.readFileSync(reportPath(ctx), "utf8");
  assert.match(report, /verdict: pass\n$/);
  assert.match(report, /local validation/);
  assert.match(report, /pins GraphCompose `2\.2\.0`,\nnot `1\.7\.0`/, "the report must say no fixture builds against 1.7.0");
  assert.match(report, /## Fixture-backed for this coordinate\n\n- \(none\)/);
  assert.doesNotMatch(report, /the version this project\npins/);

  fs.rmSync(reportPath(ctx));
  const second = gate(ctx, project("1.7.0", "graphcompose-1.7"));
  assert.deepEqual(second, { verdict: "pass", source: "cache", key: first.key });
  assert.equal(fs.readFileSync(reportPath(ctx), "utf8"), report);
});

test("fixture coverage is claimed only when the CI fixtures pin the project's version", () => {
  const ctx = install("pinned", { packs: ["2.2"], fixtures: true });
  gate(ctx, project("2.2.0", "graphcompose-2.2"));
  const report = fs.readFileSync(reportPath(ctx), "utf8");
  assert.match(report, /against GraphCompose `2\.2\.0`, the version this project\npins/);
  assert.match(report, /## Fixture-backed for this coordinate\n\n- `layout-primitives`/);

  const other = install("snapshot", { packs: ["2.2"], fixtures: true });
  gate(other, project("2.2.1-SNAPSHOT", "graphcompose-2.2"));
  assert.match(fs.readFileSync(reportPath(other), "utf8"), /## Fixture-backed for this coordinate\n\n- \(none\)/);

  const bare = install("no-ci", { packs: ["2.2"] });
  gate(bare, project("2.2.0", "graphcompose-2.2"));
  assert.match(fs.readFileSync(reportPath(bare), "utf8"), /No CI skill-fixtures matrix was found/);
});

test("a fixture's version is the one its dependency uses, not the first one its pom mentions", () => {
  // A commented-out property before the real one: the version resolver skips
  // it, and the gate must read the pom the same way.
  const ctx = install("pom-comment", { packs: ["2.2"], fixtures: true });
  for (const fixture of fs.readdirSync(path.join(ctx.root, "examples", "skill-fixtures"))) {
    const pom = path.join(ctx.root, "examples", "skill-fixtures", fixture, "pom.xml");
    if (!fs.existsSync(pom)) continue;
    const xml = fs.readFileSync(pom, "utf8");
    fs.writeFileSync(pom, xml.replace("<properties>", "<properties>\n    <!-- <graphcompose.version>1.7.0</graphcompose.version> -->"));
  }
  gate(ctx, project("2.2.0", "graphcompose-2.2"));
  assert.match(fs.readFileSync(reportPath(ctx), "utf8"), /against GraphCompose `2\.2\.0`, the version this project\npins/);
});

for (const { line } of availableSkillPacks(REPO_ROOT)) {
  test(`the ${line} pack in this repository passes the gate on a cold cache, then replays`, () => {
    const ctx = install(`pack-${line}`, { packs: [line] });
    const first = gate(ctx, project(`${line}.0`, `graphcompose-${line}`));
    assert.equal(first.source, "fresh");
    assert.deepEqual(gate(ctx, project(`${line}.0`, `graphcompose-${line}`)), { ...first, source: "cache" });
  });
}

for (const line of ["2.3", "2.4", "2.5", "2.6"]) {
  test(`the ${line} bundle pack passes the local bundle checks on a cold cache`, () => {
    const ctx = install(`bundle-${line}`, { packs: [line] });
    const result = gate(ctx, project(`${line}.0`, `graphcompose-${line}`));
    assert.equal(result.source, "fresh");
    assert.match(fs.readFileSync(reportPath(ctx), "utf8"), /bundle pack\)\.\n- `routing\/tasks\.json`: [1-9]\d* route\(s\)/);
  });
}

function editTasks(ctx, edit) {
  const file = packFile(ctx, "2.6", "routing", "tasks.json");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  edit(doc.tasks[0]);
  fs.writeFileSync(file, JSON.stringify(doc));
}

test("a bundle route naming a symbol the surfaces do not declare halts", () => {
  const ctx = install("bad-symbol", { packs: ["2.6"] });
  editTasks(ctx, (task) => {
    task.symbols = [...(task.symbols ?? []), "NoSuchBuilder.noSuchMethod"];
  });
  assertHalts(() => gate(ctx, project("2.6.0", "graphcompose-2.6")), /NoSuchBuilder\.noSuchMethod/);
  assert.ok(!fs.existsSync(reportPath(ctx)));
  assert.deepEqual(cachedFiles(ctx), [], "a failed check must not be cached");
});

test("a bundle route naming a constraint no claim asserts halts", () => {
  const ctx = install("bad-constraint", { packs: ["2.6"] });
  editTasks(ctx, (task) => {
    task.constraints = [...(task.constraints ?? []), "made.up-behaviour"];
  });
  assertHalts(() => gate(ctx, project("2.6.0", "graphcompose-2.6")), /made\.up-behaviour/);
});

test("a bundle pack without routing/tasks.json or with empty surfaces halts", () => {
  const noRouting = install("no-routing", { packs: ["2.6"] });
  fs.rmSync(packFile(noRouting, "2.6", "routing"), { recursive: true });
  assertHalts(() => gate(noRouting, project("2.6.0", "graphcompose-2.6")), /no routing\/tasks\.json/);

  const noSymbols = install("no-symbols", { packs: ["2.6"] });
  const api = packFile(noSymbols, "2.6", "api");
  for (const f of fs.readdirSync(api).filter((n) => n.endsWith(".json"))) {
    fs.writeFileSync(path.join(api, f), JSON.stringify({ packages: [] }));
  }
  assertHalts(() => gate(noSymbols, project("2.6.0", "graphcompose-2.6")), /declare no symbols/);
});

test("a corrupt JSON file anywhere in the pack halts", () => {
  const surface = fs.readdirSync(path.join(REPO_ROOT, "skills", "versions", "graphcompose-2.6", "api"))
    .filter((n) => n.endsWith(".json") && n !== "excluded.json")[0];
  for (const rel of ["manifest.json", `api/${surface}`, "claims/index.json"]) {
    const ctx = install(`corrupt-${rel.replace(/\W/g, "-")}`, { packs: ["2.6"] });
    fs.writeFileSync(packFile(ctx, "2.6", ...rel.split("/")), "{ not json");
    const escaped = rel.replace(/[/.]/g, "\\$&");
    assertHalts(() => gate(ctx, project("2.6.0", "graphcompose-2.6")), new RegExp(`${escaped} does not parse`), rel);
  }
  const flat = install("corrupt-flat", { packs: ["2.2"] });
  const flatJson = fs.readdirSync(packFile(flat, "2.2")).find((n) => n.endsWith(".json"));
  fs.writeFileSync(packFile(flat, "2.2", flatJson), "[");
  assertHalts(() => gate(flat, project("2.2.0", "graphcompose-2.2")), /does not parse/);
});

test("invalid versions and packs halt before the cache is touched", () => {
  const ctx = install("inputs", { packs: ["2.2", "2.4"] });
  fs.writeFileSync(path.join(ctx.root, "skills", "versions", "graphcompose-2.5"), "a file, not a pack");
  const cases = [
    [{ skillPack: "skills/versions/graphcompose-2.2" }, /no targetGraphComposeVersion/],
    [project("9.9.9-bad;echo", "graphcompose-2.2"), /invalid targetGraphComposeVersion/],
    [project("vv2.2.0", "graphcompose-2.2"), /invalid targetGraphComposeVersion/],
    [project("2.2", "graphcompose-2.2"), /invalid targetGraphComposeVersion/],
    [project("2.2.0", undefined), /no skillPack/],
    [project("2.5.4", "graphcompose-2.2"), /does not match targetGraphComposeVersion 2\.5\.4/],
    [project("2.2.0", "graphcompose-2.4"), /expected skills\/versions\/graphcompose-2\.2/],
    [project("2.4.0", "graphcompose-2.4/api"), /does not match/],
    [{ targetGraphComposeVersion: "2.2.0", skillPack: "skills/versions/../../tools" }, /outside allowed base directory/],
    [{ targetGraphComposeVersion: "2.2.0", skillPack: path.join(os.tmpdir(), "graphcompose-2.2") }, /outside allowed base directory/],
    [project("2.3.0", "graphcompose-2.3"), /skill pack does not exist/],
    [project("2.5.0", "graphcompose-2.5"), /not a directory/],
  ];
  for (const [proj, pattern] of cases) {
    assertHalts(() => gate(ctx, proj), pattern, JSON.stringify(proj));
  }
  assert.deepEqual(cachedFiles(ctx), []);
  assert.ok(!fs.existsSync(reportPath(ctx)));
});

test("a JitPack-style v-prefixed pin is accepted and keeps its coordinate", () => {
  const ctx = install("v-pin", { packs: ["1.6", "2.2"] });
  const jitpack = gate(ctx, project("v1.6.5", "graphcompose-1.6"));
  assert.equal(jitpack.verdict, "pass");
  assert.match(fs.readFileSync(reportPath(ctx), "utf8"), /`com\.github\.DemchaAV:GraphCompose:v1\.6\.5`/);
  gate(ctx, project("v2.2.0", "graphcompose-2.2"));
  assert.match(fs.readFileSync(reportPath(ctx), "utf8"), /`io\.github\.demchaav:graph-compose:2\.2\.0`/);
});

test("a bundle pack with the wrong JSON shapes halts instead of throwing", () => {
  const packages = install("shape-packages", { packs: ["2.6"] });
  const api = packFile(packages, "2.6", "api");
  const surface = fs.readdirSync(api).filter((n) => n.endsWith(".json") && n !== "excluded.json")[0];
  fs.writeFileSync(path.join(api, surface), JSON.stringify({ packages: { not: "an array" } }));
  assertHalts(() => gate(packages, project("2.6.0", "graphcompose-2.6")), /malformed: .* packages is not an array/);

  const constraints = install("shape-constraints", { packs: ["2.6"] });
  editTasks(constraints, (task) => {
    task.constraints = 5;
  });
  assertHalts(() => gate(constraints, project("2.6.0", "graphcompose-2.6")), /malformed: route .* constraints is not an array/);

  const upper = install("shape-upper", { packs: ["2.2"] });
  fs.writeFileSync(packFile(upper, "2.2", "extra.JSON"), "{ broken");
  assertHalts(() => gate(upper, project("2.2.0", "graphcompose-2.2")), /extra\.JSON does not parse/);
});

test("a pack folder that is a link to somewhere outside skills/versions halts", (t) => {
  const ctx = install("linked-pack", { packs: [] });
  const outside = path.join(tempDir("outside-pack"), "graphcompose-2.2");
  fs.cpSync(path.join(REPO_ROOT, "skills", "versions", "graphcompose-2.2"), outside, { recursive: true });
  fs.mkdirSync(path.join(ctx.root, "skills", "versions"), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(ctx.root, "skills", "versions", "graphcompose-2.2"), "junction");
  } catch (err) {
    t.skip(`cannot create a link here (${err.code})`);
    return;
  }
  assertHalts(() => gate(ctx, project("2.2.0", "graphcompose-2.2")), /symlink\/junction resolves outside/);
  assert.deepEqual(cachedFiles(ctx), []);
});

test("a missing cache CLI or skill manifest halts", () => {
  const noCli = install("no-cli", { packs: ["2.2"] });
  fs.rmSync(path.join(noCli.root, CLI_REL));
  assertHalts(() => gate(noCli, project("2.2.0", "graphcompose-2.2")), /cache CLI is missing/);

  const manifest = (ctx) => path.join(ctx.root, "skills", "skill-manifest.json");
  const noManifest = install("no-manifest", { packs: ["2.2"] });
  fs.rmSync(manifest(noManifest));
  assertHalts(() => gate(noManifest, project("2.2.0", "graphcompose-2.2")), /cannot read the skill manifest/);

  const corrupt = install("corrupt-manifest", { packs: ["2.2"] });
  fs.writeFileSync(manifest(corrupt), "{");
  assertHalts(() => gate(corrupt, project("2.2.0", "graphcompose-2.2")), /cannot read the skill manifest/);

  const empty = install("empty-manifest", { packs: ["2.2"] });
  fs.writeFileSync(manifest(empty), JSON.stringify({ skills: [{ id: "" }, {}] }));
  assertHalts(() => gate(empty, project("2.2.0", "graphcompose-2.2")), /lists no skills/);
});

test("GRAPHCOMPOSE_STRICT_SKILL_GATE=1 refuses a clean MISS but replays a stored pass", () => {
  const ctx = install("strict", { packs: ["2.2"] });
  assertHalts(
    () => gate(ctx, project("2.2.0", "graphcompose-2.2"), { [STRICT_ENV]: "1" }),
    /cache MISS .* GRAPHCOMPOSE_STRICT_SKILL_GATE=1/,
  );
  assert.deepEqual(cachedFiles(ctx), [], "strict mode must not store anything");
  assert.ok(!fs.existsSync(reportPath(ctx)));

  // Any other value is not strict.
  assert.equal(gate(ctx, project("2.2.0", "graphcompose-2.2"), { [STRICT_ENV]: "0" }).source, "fresh");
  assert.equal(gate(ctx, project("2.2.0", "graphcompose-2.2"), { [STRICT_ENV]: "1" }).source, "cache");
});

test("the strict-mode halt prints a store command that runs as printed and unblocks the key", () => {
  const ctx = install("strict-remedy", { packs: ["2.2"] });
  const proj = project("2.2.0", "graphcompose-2.2");
  const message = haltMessage(() => gate(ctx, proj, { [STRICT_ENV]: "1" }));
  assert.ok(message.includes(ctx.cache), "the halt names the cache it looked in");
  const argv = printedCommand(message);
  assert.ok(argv.includes(STRICT_REPORT_PLACEHOLDER), argv.join(" "));

  const elsewhere = tempDir("strict-remedy-cwd");
  const withReport = (report) => argv.map((a) => (a === STRICT_REPORT_PLACEHOLDER ? report : a));
  const empty = path.join(elsewhere, "empty.md");
  fs.writeFileSync(empty, "");
  assert.equal(paste(withReport(empty), elsewhere).status, 2, "an empty report must be refused, not cached");
  assert.deepEqual(cachedFiles(ctx), []);

  const report = path.join(elsewhere, "validator-report.md");
  fs.writeFileSync(report, "# Skill Validation Report\n\nverdict: pass\n");
  const stored = paste(withReport(report), elsewhere);
  assert.equal(stored.status, 0, stored.stderr);
  assert.ok(!fs.existsSync(path.join(elsewhere, "home")), "the pasted store must use the render's cache");
  const replay = gate(ctx, proj, { [STRICT_ENV]: "1" });
  assert.equal(replay.source, "cache");
  assert.equal(replay.key, JSON.parse(stored.stdout).key);
  assert.equal(fs.readFileSync(reportPath(ctx), "utf8"), "# Skill Validation Report\n\nverdict: pass\n");
});

test("every lookup answer other than a well-formed pass or a clean MISS halts", () => {
  const hit = (entry) => ({ status: 0, stdout: JSON.stringify({ key: KEY, entry }) });
  const cases = [
    ["lookup error", { status: 3, stderr: "SyntaxError: Unexpected token" }, /cache lookup failed \(exit 3\).*Unexpected token/],
    ["usage error", { status: 2 }, /cache lookup failed \(exit 2\)/],
    ["exit 1 without a MISS line", { status: 1, stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module" }, /cache lookup failed \(exit 1\).*ERR_MODULE_NOT_FOUND/],
    ["hit for another key", { status: 0, stdout: JSON.stringify({ key: "c".repeat(64), entry: { verdict: "pass", reportBody: "r" } }) }, /answered for c{64}, not a{64}/],
    ["not JSON", { status: 0, stdout: "HIT" }, /without a valid key/],
    ["bad key", { status: 0, stdout: JSON.stringify({ key: "../x", entry: { verdict: "pass", reportBody: "r" } }) }, /without a valid key/],
    ["no entry", { status: 0, stdout: JSON.stringify({ key: KEY }) }, /is not an object/],
    ["no reportBody", hit({ verdict: "pass" }), /has no reportBody/],
    ["blank reportBody", hit({ verdict: "pass", reportBody: "  " }), /has no reportBody/],
    ["unknown verdict", hit({ verdict: "maybe", reportBody: "r" }), /unknown verdict "maybe"/],
    ["missing verdict", hit({ reportBody: "r" }), /unknown verdict undefined/],
  ];
  for (const [label, lookup, pattern] of cases) {
    const ctx = install(`lookup-${label.replace(/\W/g, "-")}`, { packs: ["2.2"] });
    fakeCli(ctx.root, { lookup });
    assertHalts(() => gate(ctx, project("2.2.0", "graphcompose-2.2")), pattern, label);
    assert.ok(!fs.existsSync(reportPath(ctx)), `${label}: no report may be written`);
    if (lookup.status === 0 && !/without a valid key|answered for/.test(pattern.source)) {
      // A HIT is final, so a bad entry blocks its key until it is deleted:
      // the halt names the whole key and the command that deletes it.
      assertHalts(() => gate(ctx, project("2.2.0", "graphcompose-2.2")), REMOVE_KEY, `${label}: remedy`);
    }
  }

  const halted = install("lookup-halt", { packs: ["2.2"] });
  fakeCli(halted.root, { lookup: hit({ verdict: "halt", reason: "drift in tables", reportBody: "# drift\n\nverdict: halt\n" }) });
  assertHalts(() => gate(halted, project("2.2.0", "graphcompose-2.2")), /cached verdict blocks the render.*drift in tables/);
  assert.equal(fs.readFileSync(reportPath(halted), "utf8"), "# drift\n\nverdict: halt\n", "a cached halt writes its own report");

  const ok = install("lookup-pass", { packs: ["2.2"] });
  fakeCli(ok.root, { lookup: hit({ verdict: "pass", reportBody: "# cached\n\nverdict: pass\n" }) });
  assert.deepEqual(gate(ok, project("2.2.0", "graphcompose-2.2")), { verdict: "pass", source: "cache", key: KEY });
  assert.equal(fs.readFileSync(reportPath(ok), "utf8"), "# cached\n\nverdict: pass\n");
});

test("a failed key or store on a MISS halts and leaves no report", () => {
  const miss = { status: 1, stderr: "cache MISS" };
  const keyOk = { status: 0, stdout: JSON.stringify({ key: KEY, breakdown: { skillPackFileCount: 31 } }) };
  const cases = [
    ["key error", { lookup: miss, key: { status: 3, stderr: "boom" } }, /could not compute the cache key for .* \(exit 3\)/],
    ["key not hex", { lookup: miss, key: { status: 0, stdout: JSON.stringify({ key: "xyz" }) } }, /could not compute the cache key/],
    ["no files", { lookup: miss, key: { status: 0, stdout: JSON.stringify({ key: KEY, breakdown: { skillPackFileCount: 0 } }) } }, /no hashable files/],
    ["store error", { lookup: miss, key: keyOk, store: { status: 3, stderr: "EACCES: permission denied" } }, /storing the verdict failed \(exit 3\).*EACCES/],
    ["store other key", { lookup: miss, key: keyOk, store: { status: 0, stdout: JSON.stringify({ key: "b".repeat(64) }) } }, /the pack changed during the check\.$/],
    [
      "store other key, delete fails",
      {
        lookup: miss,
        key: keyOk,
        store: { status: 0, stdout: JSON.stringify({ key: "b".repeat(64) }) },
        delete: { status: 3, stderr: "EPERM: operation not permitted" },
      },
      new RegExp(`the pack changed during the check\\. The unvalidated pass under ${"b".repeat(64)} could not be removed \\(EPERM.*delete --key ${"b".repeat(64)} --cache ".*fake-cache"\``),
    ],
  ];
  for (const [label, answers, pattern] of cases) {
    const ctx = install(`miss-${label.replace(/\W/g, "-")}`, { packs: ["2.2"] });
    fakeCli(ctx.root, answers);
    assertHalts(() => gate(ctx, project("2.2.0", "graphcompose-2.2")), pattern, label);
    assert.ok(!fs.existsSync(reportPath(ctx)), `${label}: no report may be written`);
    const deletes = cliCalls(ctx.root).filter((argv) => argv[0] === "delete");
    for (const argv of cliCalls(ctx.root).filter((call) => call[0] === "store")) {
      // The CLI refuses to write unless the pack still hashes to what was checked.
      assert.equal(argv[argv.indexOf("--expect-key") + 1], KEY, `${label}: store must pass --expect-key`);
    }
    if (label.startsWith("store other key")) {
      assert.deepEqual(deletes.map((argv) => argv.slice(0, 3)), [["delete", "--key", "b".repeat(64)]], "the pass stored under the wrong key is taken back out");
      assert.deepEqual(deletes[0].slice(3), ["--cache", path.join(ctx.root, "fake-cache")], "in the cache the render used");
    } else {
      assert.deepEqual(deletes, []);
    }
  }
});

test("a corrupt cached entry halts instead of being treated as a MISS", () => {
  const ctx = install("corrupt-entry", { packs: ["2.2"] });
  const { key } = gate(ctx, project("2.2.0", "graphcompose-2.2"));
  fs.writeFileSync(path.join(ctx.cache, `${key}.json`), "{ truncated");
  const message = haltMessage(() => gate(ctx, project("2.2.0", "graphcompose-2.2")));
  assert.match(message, new RegExp(`cache lookup failed \\(exit 3\\).*cache entry ${key} is unreadable`));

  // The printed delete, pasted elsewhere, removes that entry and nothing else.
  const elsewhere = tempDir("corrupt-entry-cwd");
  const argv = printedCommand(message);
  assert.deepEqual(argv.slice(1, 4), ["delete", "--key", key]);
  const removed = paste(argv, elsewhere);
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!fs.existsSync(path.join(ctx.cache, `${key}.json`)));
  assert.equal(gate(ctx, project("2.2.0", "graphcompose-2.2")).source, "fresh");
});

test("a pack the CLI cannot hash halts as a pack error, not a corrupt entry", () => {
  const ctx = install("unhashable", { packs: ["2.2"] });
  const pack = packFile(ctx, "2.2");
  fs.rmSync(pack, { recursive: true });
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, "notes.txt"), "nothing the key covers");
  const message = haltMessage(() => gate(ctx, project("2.2.0", "graphcompose-2.2")));
  assert.match(message, /could not compute the cache key for skills\/versions\/graphcompose-2\.2 \(exit 3\)/);
  assert.doesNotMatch(message, /corrupt/);
});

test("the render entry point exits 4 with the reason on stderr", () => {
  const ctx = install("exit", { packs: ["2.2"] });
  const gateUrl = pathToFileURL(path.join(REPO_ROOT, "scripts", "lib", "skill-validation-gate.mjs")).href;
  const script =
    `const { ensureSkillValidationVerdict } = await import(${JSON.stringify(gateUrl)});\n` +
    "const [root, revision, proj] = process.argv.slice(-3);\n" +
    "const r = ensureSkillValidationVerdict({ repoRoot: root, revisionDir: revision, project: JSON.parse(proj) });\n" +
    "console.log('RESULT ' + JSON.stringify(r));\n";
  const run = (proj, env = ctx.env) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ctx.root, ctx.revision, JSON.stringify(proj)],
      { encoding: "utf8", env },
    );

  const halted = run(project("2.5.4", "graphcompose-2.2"));
  assert.equal(halted.status, HALT_EXIT_CODE, halted.stderr);
  assert.match(halted.stderr, /\[skill-cache\] HALT: skillPack .* does not match targetGraphComposeVersion 2\.5\.4/);
  assert.doesNotMatch(halted.stdout, /RESULT/);

  const strict = run(project("2.2.0", "graphcompose-2.2"), { ...ctx.env, [STRICT_ENV]: "1" });
  assert.equal(strict.status, HALT_EXIT_CODE);

  // Not a SkillGateHalt: the revision folder is gone, so writing the report throws.
  const other = install("exit-unexpected", { packs: ["2.2"] });
  const unexpected = spawnSync(
    process.execPath,
    [
      "--input-type=module", "-e", script, "--",
      other.root, path.join(other.root, "no", "such", "revision"), JSON.stringify(project("2.2.0", "graphcompose-2.2")),
    ],
    { encoding: "utf8", env: other.env },
  );
  assert.equal(unexpected.status, HALT_EXIT_CODE, unexpected.stderr);
  assert.match(unexpected.stderr, /\[skill-cache\] HALT: the skill validation gate failed: ENOENT/);

  const passed = run(project("2.2.0", "graphcompose-2.2"));
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /RESULT \{"verdict":"pass","source":"fresh"/);
});
