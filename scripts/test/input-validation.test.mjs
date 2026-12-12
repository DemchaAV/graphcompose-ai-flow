#!/usr/bin/env node
/**
 * scripts/test/input-validation.test.mjs — unit and live-process tests for the
 * shared allow-list validators and Windows-safe process spawning contract in
 * scripts/lib/input-validation.mjs.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  InputValidationError,
  assertNoCmdMetachars,
  assertPathInside,
  prepareToolSpawn,
  resolveNpmCliPath,
  runSafeCommand,
  spawnToolSync,
  validateBuildVersion,
  validateOutputSuffix,
  validateProjectId,
  validateRevisionId,
  validateSafePath,
  validateTemplateId,
  validateVersionLine,
} from "../lib/input-validation.mjs";

const temps = [];
process.on("exit", () => {
  for (const dir of temps) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gciv-${label}-`));
  temps.push(dir);
  return dir;
}

// ------------------------------------------------------------ revisionId ---

test("validateRevisionId accepts canonical revision-<digits> ids", () => {
  for (const valid of ["revision-001", "revision-1", "revision-42", "revision-99999"]) {
    assert.equal(validateRevisionId(valid), valid);
  }
});

test("validateRevisionId rejects traversal, whitespace, empty, non-strings, and suffixes", () => {
  const invalid = [
    "",
    " ",
    null,
    undefined,
    123,
    "revision-",
    "revision-abc",
    "revision-001a",
    "revision-001 ",
    " revision-001",
    "revision-001\n",
    "../revision-001",
    "revision-001/..",
    "revision-001\\..",
    "revision-001&calc",
    "rev-001",
    "REVISION-001",
  ];
  for (const bad of invalid) {
    assert.throws(
      () => validateRevisionId(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_REVISION_ID",
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
});

// ------------------------------------------------ templateId / projectId ---

test("validateTemplateId and validateProjectId accept real repository ids", () => {
  const repoIds = [
    "invoice-classic",
    "mint-editorial-cv",
    "cover-letter-reference",
    "cv-reference",
    "invoice-reference",
    "noir-corporate-cv",
    "proposal-reference",
    "skill-fixtures",
    "demo",
    "cv_v1.2",
  ];
  for (const id of repoIds) {
    assert.equal(validateTemplateId(id), id);
    assert.equal(validateProjectId(id), id);
  }
});

test("validateTemplateId and validateProjectId reject traversal, separators, metachars, and empties", () => {
  const invalid = [
    "",
    " ",
    null,
    undefined,
    42,
    ".",
    "..",
    "../escape",
    "a/b",
    "a\\b",
    "foo..bar",
    "-leading-dash",
    ".leading-dot",
    "has space",
    "foo&bar",
    "foo|bar",
    "foo;bar",
    "foo$bar",
    "foo`bar`",
    "foo\nbar",
    "foo\0bar",
    "demo.",
    "a".repeat(129),
  ];
  for (const bad of invalid) {
    assert.throws(
      () => validateTemplateId(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_TEMPLATE_ID",
      `validateTemplateId should reject ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => validateProjectId(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_PROJECT_ID",
      `validateProjectId should reject ${JSON.stringify(bad)}`,
    );
  }
});

// ------------------------------------------- buildVersion / versionLine ---

test("validateBuildVersion accepts strict semver and safe prereleases", () => {
  for (const valid of ["2.2.0", "2.2.1-SNAPSHOT", "2.3.0-rc.1", "1.9.4-beta-2", "10.12.34-alpha.1"]) {
    assert.equal(validateBuildVersion(valid), valid);
  }
});

test("validateBuildVersion rejects Maven flags, metachars, traversal, and malformed versions", () => {
  const invalid = [
    "",
    null,
    undefined,
    221,
    "2.2",
    "2.2.1-",
    "2.2.1..2",
    "2.2.1-SNAPSHOT..1",
    "-Dexec.executable=calc",
    "2.2.1 -Dfoo=bar",
    "2.2.1;calc",
    "2.2.1&calc",
    "2.2.1|calc",
    "2.2.1^calc",
    "2.2.1%PATH%",
    "2.2.1!PATH!",
    "2.2.1<in",
    "2.2.1>out",
    '2.2.1"quote',
    "2.2.1\ncalc",
    "../2.2.1",
    "2.2.1+build",
    "v2.2.1",
  ];
  for (const bad of invalid) {
    assert.throws(
      () => validateBuildVersion(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_BUILD_VERSION",
      `validateBuildVersion should reject ${JSON.stringify(bad)}`,
    );
  }
});

test("validateVersionLine accepts X.Y and rejects anything else", () => {
  for (const valid of ["1.9", "2.2", "2.3", "10.0"]) {
    assert.equal(validateVersionLine(valid), valid);
  }
  for (const bad of ["", null, "2", "2.2.0", "../2.2", "2.2 & calc", "2.2\n", `${"1".repeat(65)}.0`]) {
    assert.throws(
      () => validateVersionLine(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_VERSION_LINE",
      `validateVersionLine should reject ${JSON.stringify(bad)}`,
    );
  }
});

// ---------------------------------------------------------- outputSuffix ---

test("validateOutputSuffix accepts empty string and safe filename suffixes", () => {
  for (const valid of ["", "-overflow", "_fixture", ".v2", "page-2_clean"]) {
    assert.equal(validateOutputSuffix(valid), valid);
  }
});

test("validateOutputSuffix rejects traversal, separators, spaces, and metachars", () => {
  const invalid = [
    null,
    undefined,
    123,
    ".",
    "..",
    "-../escape",
    "a/b",
    "a\\b",
    "foo..bar",
    "has space",
    "-overflow&calc",
    "-overflow\n",
    "a".repeat(65),
  ];
  for (const bad of invalid) {
    assert.throws(
      () => validateOutputSuffix(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_OUTPUT_SUFFIX",
      `validateOutputSuffix should reject ${JSON.stringify(bad)}`,
    );
  }
});

// -------------------------------------------- assertPathInside / safePath ---

test("assertPathInside and validateSafePath allow contained paths and block escapes", () => {
  const base = tempDir("base");
  const nested = path.join(base, "revisions", "revision-001", "cv-data.json");

  assert.equal(assertPathInside(base, "revisions/revision-001/cv-data.json"), nested);
  assert.equal(assertPathInside(base, nested), nested);
  assert.equal(assertPathInside(base, base), path.resolve(base));
  assert.equal(
    assertPathInside(base, "..dotdot-named-file.json"),
    path.join(base, "..dotdot-named-file.json"),
    "a filename starting with .. inside baseDir is still inside baseDir",
  );

  assert.throws(
    () => assertPathInside(base, base, { allowEqual: false }),
    (err) => err instanceof InputValidationError && err.code === "PATH_TRAVERSAL",
  );
  for (const escape of ["..", "../outside.json", "revisions/../../outside.json", `${base}-sibling/file.json`]) {
    assert.throws(
      () => assertPathInside(base, escape),
      (err) => err instanceof InputValidationError && err.code === "PATH_TRAVERSAL",
      `expected traversal rejection for ${escape}`,
    );
  }

  // Containment must also hold lexically before baseDir exists on disk.
  const nonexistentBase = path.join(base, "not-created-yet");
  assert.throws(
    () => assertPathInside(nonexistentBase, "../outside.json"),
    (err) => err instanceof InputValidationError && err.code === "PATH_TRAVERSAL",
  );

  assert.equal(validateSafePath("relative/file.json"), "relative/file.json");
  assert.equal(validateSafePath("sub/file.json", { baseDir: base }), path.join(base, "sub", "file.json"));
  assert.throws(
    () => validateSafePath("relative/file.json", { allowRelative: false }),
    (err) => err instanceof InputValidationError && err.code === "INVALID_PATH",
  );
  for (const bad of ["", "   ", null, undefined, "foo\0bar", "foo\nbar", "foo\rbar", "foo\x07bar"]) {
    assert.throws(
      () => validateSafePath(bad),
      (err) => err instanceof InputValidationError && err.code === "INVALID_PATH",
      `validateSafePath should reject ${JSON.stringify(bad)}`,
    );
  }
});

test("assertPathInside blocks symlink and Windows directory junction escapes", () => {
  const base = tempDir("symlink-base");
  const outside = tempDir("symlink-outside");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8");

  const linkDir = path.join(base, "linked");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outside, linkDir, linkType);

  assert.throws(
    () => assertPathInside(base, path.join("linked", "secret.txt")),
    (err) => err instanceof InputValidationError && err.code === "PATH_TRAVERSAL" && /symlink\/junction/i.test(err.message),
  );
  assert.throws(
    () => assertPathInside(base, path.join("linked", "nonexistent-child.txt")),
    (err) => err instanceof InputValidationError && err.code === "PATH_TRAVERSAL",
  );
});

// --------------------------------------------------- assertNoCmdMetachars ---

test("assertNoCmdMetachars accepts normal paths and Maven flags, rejects shell metacharacters", () => {
  for (const safe of [
    "-q",
    "-B",
    "-Drevision.id=revision-001",
    "-Dgraphcompose.version=2.2.1-SNAPSHOT",
    "C:\\Program Files (x86)\\demo\\pom.xml",
    "/tmp/work/pom.xml",
    "dependency:build-classpath",
  ]) {
    assert.equal(assertNoCmdMetachars(safe), safe);
  }

  for (const unsafe of [
    "foo&calc",
    "foo&&calc",
    "foo|calc",
    "foo<in",
    "foo>out",
    "foo^bar",
    "%COMSPEC%",
    "!COMSPEC!",
    'foo"bar',
    "foo`bar`",
    "foo\nbar",
    "foo\rbar",
    "foo\0bar",
    123,
  ]) {
    assert.throws(
      () => assertNoCmdMetachars(unsafe),
      (err) => err instanceof InputValidationError,
      `assertNoCmdMetachars should reject ${JSON.stringify(unsafe)}`,
    );
  }
});

// ------------------------------------------------------ prepareToolSpawn ---

test("prepareToolSpawn runs native executables directly with shell:false on both Windows and Linux", () => {
  for (const platform of ["win32", "linux"]) {
    for (const tool of ["java", "javac", "magick", "convert", "C:\\Program Files\\ImageMagick\\magick.exe"]) {
      const plan = prepareToolSpawn(tool, ["-version", "file & name.jpg"], { platform });
      assert.equal(plan.mode, "direct");
      assert.equal(plan.command, tool);
      assert.deepEqual(plan.args, ["-version", "file & name.jpg"]);
      assert.equal(plan.options.shell, false);
    }
  }
});

test("prepareToolSpawn resolves npm to node + npm-cli.js with shell:false on Windows", () => {
  const fakeNode = "C:\\Program Files\\nodejs\\node.exe";
  const fakeNpmCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";

  const resolved = resolveNpmCliPath({
    platform: "win32",
    env: {},
    execPath: fakeNode,
    existsSync: (p) => p === fakeNpmCli,
  });
  assert.equal(resolved, fakeNpmCli);

  const plan = prepareToolSpawn("npm", ["run", "build", "--prefix", "tools/visual-diff"], {
    platform: "win32",
    env: {},
    execPath: fakeNode,
    existsSync: (p) => p === fakeNpmCli,
  });
  assert.equal(plan.mode, "npm-node");
  assert.equal(plan.command, fakeNode);
  assert.deepEqual(plan.args, [fakeNpmCli, "run", "build", "--prefix", "tools/visual-diff"]);
  assert.equal(plan.options.shell, false);

  // Explicit path to a custom npm.cmd must not be hijacked to host npm-cli.js.
  const explicitPlan = prepareToolSpawn("C:\\custom\\npm.cmd", ["--version"], {
    platform: "win32",
    env: { SystemRoot: "C:\\Windows" },
    execPath: fakeNode,
    existsSync: (p) => p === fakeNpmCli,
  });
  assert.equal(explicitPlan.mode, "win-cmd-shim");
  assert.equal(explicitPlan.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(explicitPlan.args[3], '"C:\\custom\\npm.cmd --version"');
});

test("prepareToolSpawn dispatches Windows .cmd shims safely and rejects cmd metacharacters", () => {
  const plan = prepareToolSpawn(
    "mvn",
    ["-q", "-B", "-f", "C:\\Program Files (x86)\\demo\\pom.xml", "-Drevision.id=revision-001", "package"],
    { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
  );
  assert.equal(plan.mode, "win-cmd-shim");
  assert.equal(plan.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(plan.options.shell, false);
  assert.equal(plan.options.windowsVerbatimArguments, true);
  assert.deepEqual(plan.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    plan.args[3],
    '"mvn -q -B -f "C:\\Program Files (x86)\\demo\\pom.xml" "-Drevision.id=revision-001" package"',
  );

  // Injection attempts through mvn args MUST throw before spawning.
  for (const evil of [
    "-Dgraphcompose.version=2.2.1&calc",
    "pom.xml|whoami",
    "pom.xml>pwned.txt",
    "%COMSPEC%",
    'foo" & calc',
  ]) {
    assert.throws(
      () => prepareToolSpawn("mvn", ["-q", evil], { platform: "win32" }),
      (err) => err instanceof InputValidationError && err.code === "UNSAFE_CMD_ARG",
      `expected rejection for Windows mvn arg ${JSON.stringify(evil)}`,
    );
  }

  // On Linux, mvn runs directly with shell: false.
  const linuxPlan = prepareToolSpawn("mvn", ["-q", "-B", "compile"], { platform: "linux" });
  assert.equal(linuxPlan.mode, "direct");
  assert.equal(linuxPlan.command, "mvn");
  assert.equal(linuxPlan.options.shell, false);
});

// -------------------------------------------------- live execution tests ---

test("spawnToolSync and runSafeCommand execute native commands without shell interpretation", () => {
  const dir = tempDir("live-direct");
  const sentinel = path.join(dir, "pwned.txt");
  const payload = `literal & echo hacked > ${sentinel}`;

  const res = runSafeCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1])", payload], {
    encoding: "utf8",
    // Verify caller cannot smuggle shell: true through options.
    shell: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, payload);
  assert.equal(fs.existsSync(sentinel), false, "shell metacharacters must never be interpreted");
});

test("spawnToolSync executes npm cleanly without shell:true on the current host", () => {
  const res = spawnToolSync("npm", ["--version"], { encoding: "utf8", timeout: 15_000 });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 0);
  assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("Windows .cmd shim execution preserves quoted = and spaces while blocking metacharacters", { skip: process.platform !== "win32" }, () => {
  const dir = tempDir("live-win-cmd");
  const shim = path.join(dir, "echo-args.cmd");
  fs.writeFileSync(shim, "@echo off\r\necho A1=%~1\r\necho A2=%~2\r\n", "utf8");

  const ok = runSafeCommand(shim, ["C:\\Program Files (x86)\\demo\\pom.xml", "-Drevision.id=revision-001"], {
    encoding: "utf8",
  });
  assert.equal(ok.ok, true, ok.stderr);
  assert.match(ok.stdout, /A1=C:\\Program Files \(x86\)\\demo\\pom\.xml/);
  assert.match(ok.stdout, /A2=-Drevision\.id=revision-001/);

  const sentinel = path.join(dir, "injected.txt");
  assert.throws(
    () => runSafeCommand(shim, [`ok & echo bad > ${sentinel}`], { encoding: "utf8" }),
    (err) => err instanceof InputValidationError && err.code === "UNSAFE_CMD_ARG",
  );
  assert.equal(fs.existsSync(sentinel), false);
});
