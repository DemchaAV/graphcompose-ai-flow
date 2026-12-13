#!/usr/bin/env node
/**
 * scripts/test/pass.test.mjs — one loop pass as two commands and one screen.
 *
 * Renders need Maven, so the render half runs with --skip-render against
 * pre-made PNGs, as render-and-diff's own tests do. What is asserted is the
 * plumbing: --open carries the sources and records the report, a judged
 * revision is refused with the next command in the refusal, and the render
 * screen carries the figure, the loop line and the next step.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(repoRoot, "scripts", "pass.mjs");
const { PNG } = createRequire(path.join(repoRoot, "tools", "visual-diff", "package.json"))("pngjs");

// One exit listener for every workspace, not one each: past ten, node warns
// about a listener leak on every run of this file.
const tempDirs = [];
process.on("exit", () => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gcpass-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

function writePng(file, width, height, value) {
  const png = new PNG({ width, height });
  png.data.fill(value);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png));
}

/** A workspace with one draft revision that has sources and a render. */
function scenario({ reviewed = false, label = "ws" } = {}) {
  const host = tempDir(label);
  const root = path.join(host, "graphcompose-flow");
  const project = path.join(root, "projects", "demo");
  const revision = path.join(project, "revisions", "revision-001");

  writeJson(path.join(root, "flow.config.json"), { schemaVersion: 1 });
  writeJson(path.join(project, "template-project.json"), {
    id: "demo",
    displayName: "demo",
    docKind: "cv",
    targetGraphComposeVersion: "2.2.0",
    skillPack: "skills/versions/graphcompose-2.2",
    currentDraftRevisionId: "revision-001",
    currentApprovedRevisionId: null,
    createdAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:00:00.000Z",
    schemaVersion: 1,
  });
  writeJson(path.join(revision, "revision.json"), {
    id: "revision-001",
    parentRevisionId: null,
    status: "DRAFT",
    userRequest: "first",
    targetGraphComposeVersion: "2.2.0",
    skillPack: "skills/versions/graphcompose-2.2",
    createdAt: "2026-08-25T00:00:00.000Z",
    artifacts: { userRequest: "user-request.md" },
    schemaVersion: 1,
  });
  fs.writeFileSync(path.join(revision, "user-request.md"), "# User request\n\nfirst\n");
  fs.writeFileSync(path.join(revision, "GeneratedCvTemplate.java"), "class GeneratedCvTemplate {}\n");
  fs.writeFileSync(path.join(revision, "cv-data.json"), "{}\n");
  writePng(path.join(revision, "output.png"), 124, 175, 200);
  writePng(path.join(project, "reference", "reference.png"), 102, 144, 200);
  if (reviewed) {
    // A judged revision was measured first, or iterate-status would (rightly)
    // call it unmeasured and make that the focus.
    writeJson(path.join(revision, "visual-diff-stats.json"), {
      mismatchPx: 1200,
      percent: 5.5,
      reference: path.join(revision, "reference-scaled.png"),
    });
    writePng(path.join(revision, "reference-scaled.png"), 124, 175, 200);
    writeJson(path.join(revision, "visual-review.json"), {
      schemaVersion: 1,
      verdict: "REVISE",
      largestMismatch: "header-height",
      mismatches: [{ id: "header-height", severity: "MAJOR", reason: "r", action: "reduce the header padding" }],
    });
  }
  return { root, project, revision };
}

function runPass(root, extra) {
  const spawned = spawnSync(process.execPath, [CLI, "--project", "demo", "--root", root, ...extra], { encoding: "utf8" });
  let parsed = null;
  try {
    parsed = JSON.parse(spawned.stdout);
  } catch {
    /* text */
  }
  const stdout = spawned.stdout ?? "";
  const stderr = spawned.stderr ?? "";
  // `output` — not `stdout` — is what an assertion message should carry. pass.mjs
  // puts a failing child's reason on stderr and exits; asserting the exit code
  // with only stdout as the message printed the `[workspace]` banner and nothing
  // else, which is how `error: unknown option '--report'` from a stale
  // revision-manager dist/ stayed invisible through a whole debugging session.
  return { status: spawned.status, parsed, stdout, stderr, output: `${stdout}${stderr}` };
}

test("--open opens the next revision with the sources carried, records the report, and says what to edit", () => {
  const s = scenario({ reviewed: true, label: "open" });
  const { status, stdout, output } = runPass(s.root, ["--open", "fix the header", "--report", "the header looks too tall"]);
  assert.equal(status, 0, output);
  assert.match(stdout, /opened revision-002 from revision-001, 2 source file\(s\) carried forward/);
  assert.match(stdout, /report\s+"the header looks too tall"/);
  assert.match(stdout, /aimed at\s+"header-height"/);
  assert.match(stdout, /next: edit the one owning property in .*GeneratedCvTemplate\.java.*then: node scripts\/pass\.mjs --project demo/);

  const next = path.join(s.project, "revisions", "revision-002");
  assert.ok(fs.existsSync(path.join(next, "GeneratedCvTemplate.java")));
  assert.ok(fs.existsSync(path.join(next, "cv-data.json")));
  assert.ok(!fs.existsSync(path.join(next, "output.png")), "the parent's render must not travel");
  assert.ok(!fs.existsSync(path.join(next, "visual-review.json")), "the parent's review must not travel");
  const report = JSON.parse(fs.readFileSync(path.join(next, "human-report.json"), "utf8"));
  assert.equal(report.quote, "the header looks too tall");
  assert.equal(report.addressed, false);
});

test("--open --json carries the same facts as data", () => {
  const s = scenario({ reviewed: true, label: "open-json" });
  const { status, parsed, output } = runPass(s.root, ["--open", "fix the header", "--json"]);
  assert.equal(status, 0, output);
  assert.equal(parsed.opened, "revision-002");
  assert.equal(parsed.parent, "revision-001");
  assert.equal(parsed.carriedFiles, 2);
  assert.equal(parsed.aimedAt.focus, "header-height");
  assert.deepEqual(parsed.sources.sort(), ["GeneratedCvTemplate.java", "cv-data.json"]);
});

test("a judged revision is refused, with both ways forward in the refusal", () => {
  const s = scenario({ reviewed: true, label: "judged" });
  const { status, stderr, output } = runPass(s.root, []);
  assert.equal(status, 2, output);
  assert.match(stderr, /already carries a visual-review\.json/);
  assert.match(stderr, /--open/);
  assert.match(stderr, /--skip-render/);
});

test("a render pass prints one screen and exits with render-and-diff's verdict", () => {
  const s = scenario({ reviewed: false, label: "render" });
  const { status, stdout, output } = runPass(s.root, ["--skip-render"]);
  assert.equal(status, 2, output);
  assert.match(stdout, /^pass\s+demo \/ revision-001/m);
  assert.match(stdout, /diff\s+\d+\.\d{3}% \(\d+ px\) — \w+ vs reference/);
  assert.match(stdout, /checks\s+/);
  assert.match(stdout, /loop\s+REVISE — focus "awaiting-review"/);
  assert.match(stdout, /next: measured, not yet judged/);
  assert.ok(fs.existsSync(path.join(s.revision, "attempts.json")), "the pass was not recorded as an attempt");
});

test("--json returns the pass, the attempt summary and the next step as data", () => {
  const s = scenario({ reviewed: false, label: "render-json" });
  const { status, parsed, output } = runPass(s.root, ["--skip-render", "--json"]);
  assert.equal(status, 2, output);
  assert.equal(parsed.revision, "revision-001");
  assert.equal(parsed.pass.loop.focus, "awaiting-review");
  assert.equal(parsed.pass.attempt.n, 1);
  assert.equal(parsed.pass.attempt.rendered, false);
  assert.match(parsed.next, /visual-review\.json/);
});

test("with a review in place, --skip-render re-measures and reports the loop's budget and what was tried", () => {
  const s = scenario({ reviewed: true, label: "remeasure" });
  const { status, stdout, output } = runPass(s.root, ["--skip-render"]);
  assert.equal(status, 2, output);
  assert.match(stdout, /loop\s+REVISE — focus "header-height" \(measured\) · iterations 1\/8 · same cause 1\/3/);
  assert.match(stdout, /next: fix "header-height"/);
});

// ------------------------------------------------- the budget is a hard limit

/** A MAJOR mismatch per id: the blocking count an extension is granted on. */
const majors = (ids) => ({
  schemaVersion: 1,
  verdict: "REVISE",
  largestMismatch: ids[0],
  mismatches: ids.map((id) => ({ id, severity: "MAJOR", reason: "r", action: `fix ${id}` })),
});

/**
 * Fill a project with `n` reviewed autonomous revisions, so iterate-status sees
 * a real chain rather than a single draft.
 *
 * `reviewOf(i)` writes revision i's review (1-based; revision-001 included).
 * The default names a different mismatch on every pass, so the chain reaches
 * the iteration bound and not the same-cause bound on the way there.
 * `percentOf(i)` is revision i's measured page difference; a constant one is a
 * page that never moved, which refuses an extension whatever the ledger says.
 */
function withIterations(
  label,
  n,
  { reviewOf = (i) => majors([`mismatch-${i}`]), revisionOf = () => ({}), percentOf = () => 5.5 } = {},
) {
  const s = scenario({ reviewed: true, label });
  writeJson(path.join(s.revision, "visual-review.json"), reviewOf(1));
  writeJson(path.join(s.revision, "visual-diff-stats.json"), {
    mismatchPx: 1200,
    percent: percentOf(1),
    reference: path.join(s.revision, "reference-scaled.png"),
  });
  let parent = "revision-001";
  for (let i = 2; i <= n; i += 1) {
    const id = `revision-${String(i).padStart(3, "0")}`;
    const dir = path.join(s.project, "revisions", id);
    writeJson(path.join(dir, "revision.json"), {
      id,
      parentRevisionId: parent,
      status: "DRAFT",
      userRequest: "autonomous pass",
      targetGraphComposeVersion: "2.2.0",
      skillPack: "skills/versions/graphcompose-2.2",
      createdAt: "2026-08-25T00:00:00.000Z",
      artifacts: { userRequest: "user-request.md" },
      schemaVersion: 1,
      ...revisionOf(i),
    });
    fs.writeFileSync(path.join(dir, "user-request.md"), "# User request\n\nautonomous pass\n");
    fs.writeFileSync(path.join(dir, "GeneratedCvTemplate.java"), `class GeneratedCvTemplate { /* ${i} */ }\n`);
    fs.writeFileSync(path.join(dir, "cv-data.json"), "{}\n");
    writePng(path.join(dir, "output.png"), 124, 175, 200);
    writePng(path.join(dir, "reference-scaled.png"), 124, 175, 200);
    writeJson(path.join(dir, "visual-diff-stats.json"), {
      mismatchPx: 1200,
      percent: percentOf(i),
      reference: path.join(dir, "reference-scaled.png"),
    });
    const review = reviewOf(i);
    if (review) writeJson(path.join(dir, "visual-review.json"), review);
    parent = id;
  }
  const projectFile = path.join(s.project, "template-project.json");
  const doc = JSON.parse(fs.readFileSync(projectFile, "utf8"));
  doc.currentDraftRevisionId = parent;
  writeJson(projectFile, doc);
  return { ...s, latest: parent };
}

const countRevisions = (project) =>
  fs.readdirSync(path.join(project, "revisions")).filter((n) => /^revision-\d+$/.test(n)).length;

test("a pass inside the budget still opens", () => {
  const s = withIterations("budget-ok", 3);
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "another go"]);

  assert.equal(status, 0, output);
  assert.equal(countRevisions(s.project), before + 1);
});

test("an autonomous pass past the budget is refused, and creates nothing", () => {
  // The defect this closes: a real run reached iteration 10 against a limit of
  // 8 because the bound was only checked when the agent asked afterwards. Two
  // full compile/render/diff passes were spent before anything said stop.
  const s = withIterations("budget-spent", 12);
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "one more"]);

  assert.equal(status, 4, output);
  assert.match(output, /CONVERGENCE_LIMIT_REACHED/);
  assert.match(output, /No revision opened, nothing rendered/);
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("the refusal names the human-directed route rather than just saying no", () => {
  const s = withIterations("budget-route", 12);
  const { output } = runPass(s.root, ["--open", "one more"]);
  assert.match(output, /--report/, "the refusal does not say how a user-asked change proceeds");
  assert.match(output, /iterate-status/, "the refusal does not name what explains the budget");
});

test("a human-directed pass is not bound by the autonomous budget", () => {
  // A person asking for a change is not the runaway this guards against.
  const s = withIterations("budget-human", 12);
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, [
    "--open",
    "fix the masthead",
    "--report",
    "the line under the name is too thick",
  ]);

  assert.equal(status, 0, output);
  assert.equal(countRevisions(s.project), before + 1, "the human-directed exemption was lost");
});

// ------------------------------------- one decision: may another pass open?

test("a converging loop at the ceiling opens the pass its extension granted", () => {
  // Eight autonomous passes, each closing one blocking mismatch: iterate-status
  // grants an extension at 8/8, so the ninth pass is the one the loop earned.
  // remaining.iterations reads 0 at that point — the extension is reported
  // beside it, not added to it — and gating on that count alone refused the
  // pass the verdict had just granted.
  const s = withIterations("granted", 8, {
    reviewOf: (i) => majors(Array.from({ length: 10 - i }, (_, k) => `blocker-${i}-${k + 1}`)),
    percentOf: (i) => 10 - i,
  });
  const budget = JSON.parse(
    spawnSync(process.execPath, [path.join(repoRoot, "scripts", "iterate-status.mjs"), "demo", "--root", s.root, "--json"], {
      encoding: "utf8",
    }).stdout,
  );
  assert.ok(budget.grantedExtension, `the fixture did not earn an extension: ${budget.reasons.join(" | ")}`);
  assert.equal(budget.remaining.iterations, 0, "the fixture is not at the ceiling");

  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "close the next blocker"]);
  assert.equal(status, 0, output);
  assert.equal(countRevisions(s.project), before + 1, "the granted pass was not opened");
  assert.match(output, /extension 1 of \d+ — past the iteration limit/, "the screen does not say the pass runs on an extension");
});

test("a loop whose extensions are spent is refused at the ceiling, and creates nothing", () => {
  // Still closing one blocker per pass, but past every grant: converging is not
  // a way to iterate forever.
  const { maxIterations, maxIterationGrants } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "config", "pipeline.json"), "utf8"),
  ).limits;
  const total = maxIterations + maxIterationGrants;
  const s = withIterations("grants-spent", total, {
    reviewOf: (i) => majors(Array.from({ length: total + 2 - i }, (_, k) => `blocker-${i}-${k + 1}`)),
    percentOf: (i) => total + 2 - i,
  });
  const budget = JSON.parse(
    spawnSync(process.execPath, [path.join(repoRoot, "scripts", "iterate-status.mjs"), "demo", "--root", s.root, "--json"], {
      encoding: "utf8",
    }).stdout,
  );
  assert.equal(budget.remaining.iterationGrants, 0, "the fixture has grants left");
  assert.match(budget.reasons.join("\n"), /extensions are spent/, "the fixture stopped for another reason");
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "one more"]);

  assert.equal(status, 4, output);
  assert.match(output, /CONVERGENCE_LIMIT_REACHED/);
  assert.match(output, /iteration budget/);
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("a loop stopped by the same-cause bound is refused even with iterations left", () => {
  // Three passes on one cause: iterate-status says CONVERGENCE_LIMIT_REACHED
  // with five iterations still unspent. The verdict is the decision; the count
  // is only one of the bounds that can reach it.
  const s = withIterations("same-cause", 3, { reviewOf: () => majors(["header-height"]) });
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "try the header again"]);

  assert.equal(status, 4, output);
  assert.match(output, /CONVERGENCE_LIMIT_REACHED/);
  assert.match(output, /header-height/, "the refusal does not name the cause that stopped the loop");
  assert.match(output, /No revision opened, nothing rendered/);
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("a BLOCKED loop is refused with its own exit code, and creates nothing", () => {
  // Three compile failures in a row: no usable document on this path. Opening
  // another autonomous pass is the circling BLOCKED exists to stop.
  const failure = { stage: "compile", summary: "javac exit 1", category: "BUILD_FAILED" };
  const s = withIterations("blocked", 4, {
    reviewOf: (i) => (i === 1 ? majors(["header-height"]) : null),
    revisionOf: () => ({ status: "FAILED", failure }),
  });
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "try to compile again"]);

  assert.equal(status, 3, output);
  assert.match(output, /BLOCKED/);
  assert.match(output, /BUILD_FAILED/);
  assert.match(output, /No revision opened, nothing rendered/);
  assert.match(output, /--report/, "the refusal does not say how a user-asked change proceeds");
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("a BLOCKED loop still takes a pass the user asked for", () => {
  const failure = { stage: "compile", summary: "javac exit 1", category: "BUILD_FAILED" };
  const s = withIterations("blocked-human", 4, {
    reviewOf: (i) => (i === 1 ? majors(["header-height"]) : null),
    revisionOf: () => ({ status: "FAILED", failure }),
  });
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "fix the build", "--report", "it does not compile"]);

  assert.equal(status, 0, output);
  assert.equal(countRevisions(s.project), before + 1, "the human-directed exemption was lost");
});

test("a budget that cannot be read opens nothing, and shows why", () => {
  // The parent exists — the revision manager would branch from it — but its
  // ancestry loops, so iterate-status cannot count the budget. The pass is
  // refused on that, rather than opened on a bound nobody checked.
  const s = withIterations("no-status", 3);
  const second = path.join(s.project, "revisions", "revision-002", "revision.json");
  writeJson(second, { ...JSON.parse(fs.readFileSync(second, "utf8")), parentRevisionId: "revision-003" });
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "one more"]);

  assert.equal(status, 1, output);
  assert.match(output, /chain loops at/, "the refusal does not lead with what iterate-status said");
  assert.match(output, /could not answer for revision-003/);
  assert.match(output, /no revision was opened/);
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("a --revision that does not exist is refused with iterate-status's own words", () => {
  const s = withIterations("no-revision", 2);
  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "branch from nowhere", "--revision", "revision-099"]);

  assert.equal(status, 1, output);
  assert.match(output, /revision revision-099 not found/);
  assert.equal(countRevisions(s.project), before, "a revision was created for a refused pass");
});

test("a pass from an approved revision starts a new loop, whatever the old one ended on", () => {
  // The loop that ended in the approval stopped on the same-cause bound — a
  // verdict the user may approve over. Revising the approved template is a new
  // loop with its own budget, and it is not refused for the old one's spending.
  const s = withIterations("approved", 3, { reviewOf: () => majors(["header-height"]) });
  const projectFile = path.join(s.project, "template-project.json");
  const doc = JSON.parse(fs.readFileSync(projectFile, "utf8"));
  doc.currentDraftRevisionId = null;
  doc.currentApprovedRevisionId = s.latest;
  writeJson(projectFile, doc);
  const revisionFile = path.join(s.project, "revisions", s.latest, "revision.json");
  writeJson(revisionFile, { ...JSON.parse(fs.readFileSync(revisionFile, "utf8")), status: "APPROVED" });

  const before = countRevisions(s.project);
  const { status, output } = runPass(s.root, ["--open", "make the header navy"]);
  assert.equal(status, 0, output);
  assert.equal(countRevisions(s.project), before + 1, "a revise request on an approved template was refused");
});
