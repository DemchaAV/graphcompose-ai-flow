#!/usr/bin/env node
/**
 * scripts/test/render-runtime.test.mjs — the staleness check that keeps the
 * shared renderer out of every render.
 *
 * The jar lives in the INSTALL, not in the project. Rebuilding it on every
 * render made it shared mutable state between anything else using the harness
 * at the same time — a second template session, or the test suite — and the
 * failure is not a missing file. Maven replaces the jar atomically, but a JVM
 * loads classes lazily, so swapping it under a live process kills the handle
 * it has not finished reading from:
 *
 *     NoClassDefFoundError: org/apache/pdfbox/.../SetTextHorizontalScaling
 *       at PDFRenderer.createPageDrawer(PDFRenderer.java:528)
 *
 * What is asserted here is the decision, not the build: given a jar and its
 * sources, does the check say rebuild, and does it say why.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { InputValidationError } from "../lib/input-validation.mjs";
import {
  buildRenderCommand,
  jarIsStale,
  parseSandboxOption,
  resolveSandboxInvocation,
} from "../lib/render-runtime.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RENDER_CLI = path.join(repoRoot, "scripts", "render.mjs");

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gcrt-${label}-`));
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return dir;
}

/** A jar and a source tree, with the jar built `ageMs` AFTER the sources. */
function scenario(label, ageMs = 10_000) {
  const dir = tempDir(label);
  const src = path.join(dir, "src", "main", "java");
  fs.mkdirSync(src, { recursive: true });
  const source = path.join(src, "Renderer.java");
  const pom = path.join(dir, "pom.xml");
  const jar = path.join(dir, "target.jar");
  fs.writeFileSync(source, "class Renderer {}", "utf8");
  fs.writeFileSync(pom, "<project/>", "utf8");
  fs.writeFileSync(jar, "jar", "utf8");

  const base = Date.now();
  fs.utimesSync(source, new Date(base), new Date(base));
  fs.utimesSync(pom, new Date(base), new Date(base));
  fs.utimesSync(jar, new Date(base + ageMs), new Date(base + ageMs));
  return { dir, source, pom, jar, inputs: [path.join(dir, "src"), pom], base };
}

test("a jar newer than its sources is not rebuilt", () => {
  const s = scenario("current");
  assert.equal(jarIsStale(s.jar, s.inputs), null);
});

test("a missing jar is stale, and says so rather than throwing", () => {
  const s = scenario("nojar");
  fs.rmSync(s.jar);
  assert.equal(jarIsStale(s.jar, s.inputs), "no jar yet");
});

test("a touched source makes the jar stale, and the reason names the file", () => {
  // The reason is carried on purpose: "rebuild" with no cause is a line a
  // reader stops seeing, and a rebuild should now be an event, not the norm.
  const s = scenario("touched");
  const later = new Date(s.base + 60_000);
  fs.utimesSync(s.source, later, later);

  const reason = jarIsStale(s.jar, s.inputs);
  assert.ok(reason, "a newer source did not mark the jar stale");
  assert.match(reason, /Renderer\.java/);
});

test("the pom counts as a source, not just the java tree", () => {
  // A dependency bump changes what the jar contains without touching a .java.
  const s = scenario("pom");
  const later = new Date(s.base + 60_000);
  fs.utimesSync(s.pom, later, later);

  assert.match(jarIsStale(s.jar, s.inputs) ?? "", /pom\.xml/);
});

test("a source nested deep in the tree still counts", () => {
  const s = scenario("nested");
  const deep = path.join(s.dir, "src", "main", "java", "com", "demcha", "Deep.java");
  fs.mkdirSync(path.dirname(deep), { recursive: true });
  fs.writeFileSync(deep, "class Deep {}", "utf8");
  const later = new Date(s.base + 60_000);
  fs.utimesSync(deep, later, later);

  assert.match(jarIsStale(s.jar, s.inputs) ?? "", /Deep\.java/);
});

test("an input that does not exist is skipped rather than fatal", () => {
  // Inputs are resolved from config and a checkout may legitimately lack one.
  // Throwing here would fail a render over a question about a build.
  const s = scenario("missing");
  const reason = jarIsStale(s.jar, [...s.inputs, path.join(s.dir, "not-here")]);
  assert.equal(reason, null);
});

// ------------------------------------------------ sandbox hook & validation ---

test("parseSandboxOption handles CLI flags, env fallback, opt-out, and rejects unsafe modes", () => {
  assert.deepEqual(parseSandboxOption(null, {}), { enabled: false, mode: null });
  assert.deepEqual(parseSandboxOption(undefined, { GRAPHCOMPOSE_SANDBOX: "0" }), { enabled: false, mode: null });
  assert.deepEqual(parseSandboxOption(undefined, { GRAPHCOMPOSE_SANDBOX: "off" }), { enabled: false, mode: null });
  assert.deepEqual(parseSandboxOption(undefined, { GRAPHCOMPOSE_SANDBOX: "1" }), { enabled: true, mode: "default" });
  assert.deepEqual(parseSandboxOption(undefined, { GRAPHCOMPOSE_SANDBOX: "docker" }), { enabled: true, mode: "docker" });
  assert.deepEqual(parseSandboxOption(false, { GRAPHCOMPOSE_SANDBOX: "docker" }), { enabled: false, mode: null });
  assert.deepEqual(parseSandboxOption(true, {}), { enabled: true, mode: "default" });
  assert.deepEqual(parseSandboxOption("Docker", {}), { enabled: true, mode: "docker" });

  for (const bad of ["", "   ", "../docker", "docker&calc", "docker/run", "docker mode"]) {
    assert.throws(
      () => parseSandboxOption(bad, {}),
      (err) => err instanceof InputValidationError && err.code === "INVALID_SANDBOX_MODE",
      `expected rejection for sandbox mode ${JSON.stringify(bad)}`,
    );
  }
});

test("buildRenderCommand defaults to direct java when sandbox is omitted", () => {
  const cmd = buildRenderCommand({
    repoRoot,
    sandbox: null,
    javaArgs: ["-jar", "renderer.jar", "render"],
    env: {},
  });
  assert.equal(cmd.sandboxed, false);
  assert.equal(cmd.mode, null);
  assert.equal(cmd.runner, null);
  assert.equal(cmd.command, "java");
  assert.deepEqual(cmd.args, ["-jar", "renderer.jar", "render"]);
});

test("resolveSandboxInvocation fails closed when --sandbox is enabled and no runner exists (or candidate is a directory)", () => {
  const emptyRepo = tempDir("nosandbox");
  const fakeDirRunner = path.join(emptyRepo, "tools", "preview-renderer", "sandbox", "run-docker.mjs");
  fs.mkdirSync(fakeDirRunner, { recursive: true });
  assert.throws(
    () =>
      resolveSandboxInvocation({
        repoRoot: emptyRepo,
        sandbox: "docker",
        javaArgs: ["-jar", "renderer.jar"],
        env: {},
      }),
    (err) => err.code === "SANDBOX_RUNNER_MISSING" && /mode=docker/.test(err.message),
  );
});

test("buildRenderCommand dispatches to a runner under tools/preview-renderer/sandbox/ when present", () => {
  const fakeRepo = tempDir("withsandbox");
  const sandboxDir = path.join(fakeRepo, "tools", "preview-renderer", "sandbox");
  fs.mkdirSync(sandboxDir, { recursive: true });
  const dockerRunner = path.join(sandboxDir, "run-docker.mjs");
  fs.writeFileSync(dockerRunner, "// mock runner\n", "utf8");

  const cmd = buildRenderCommand({
    repoRoot: fakeRepo,
    sandbox: "docker",
    javaArgs: ["-jar", "renderer.jar", "render"],
    revisionDir: "/ws/projects/demo/revisions/revision-001",
    projectDir: "/ws/projects/demo",
    rendererJar: "/tmp/renderer.jar",
    renderClasspathFile: "/ws/cp.txt",
    env: {},
  });

  assert.equal(cmd.sandboxed, true);
  assert.equal(cmd.mode, "docker");
  assert.equal(cmd.runner, dockerRunner);
  assert.equal(cmd.command, process.execPath);
  assert.equal(cmd.args[0], dockerRunner);
  assert.ok(cmd.args.includes("--mode"));
  assert.ok(cmd.args.includes("docker"));
  assert.deepEqual(cmd.args.slice(-5), ["--", "java", "-jar", "renderer.jar", "render"]);
});

function renderWorkspace(label) {
  const host = tempDir(label);
  const root = path.join(host, "graphcompose-flow");
  const project = path.join(root, "projects", "demo");
  const revision = path.join(project, "revisions", "revision-001");
  fs.mkdirSync(revision, { recursive: true });
  fs.writeFileSync(path.join(root, "flow.config.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  fs.writeFileSync(
    path.join(project, "template-project.json"),
    JSON.stringify({ projectName: "demo", schemaVersion: 1, render: { templateClass: "com.example.Demo" } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(revision, "revision.json"),
    JSON.stringify({ id: "revision-001", status: "DRAFT", schemaVersion: 1 }),
    "utf8",
  );
  return { root, project, revision };
}

test("render.mjs rejects invalid revisionId, suffix, dataFile traversal, and missing sandbox runner with exit 2", () => {
  const ws = renderWorkspace("cli-validation");

  const badRev = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "../escape"],
    { encoding: "utf8" },
  );
  assert.equal(badRev.status, 2);
  assert.match(badRev.stderr, /invalid --revision/i);

  const emptyRev = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", ""],
    { encoding: "utf8" },
  );
  assert.equal(emptyRev.status, 2);
  assert.match(emptyRev.stderr, /invalid --revision/i);

  const unknownFlag = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--sandox"],
    { encoding: "utf8" },
  );
  assert.equal(unknownFlag.status, 2);
  assert.match(unknownFlag.stderr, /unknown argument: --sandox/i);

  const extraPositional = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--sandbox", "docker"],
    { encoding: "utf8" },
  );
  assert.equal(extraPositional.status, 2);
  assert.match(extraPositional.stderr, /unexpected positional argument/i);

  const badSuffix = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--suffix", "../bad"],
    { encoding: "utf8" },
  );
  assert.equal(badSuffix.status, 2);
  assert.match(badSuffix.stderr, /invalid --suffix/i);

  const badData = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--data-file", "../../../etc/passwd"],
    { encoding: "utf8" },
  );
  assert.equal(badData.status, 2);
  assert.match(badData.stderr, /resolves outside allowed base directory/i);

  const badSandbox = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--sandbox=../evil"],
    { encoding: "utf8" },
  );
  assert.equal(badSandbox.status, 2);
  assert.match(badSandbox.stderr, /invalid sandbox mode/i);

  const missingSandbox = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001", "--sandbox=nonexistent-mode"],
    { encoding: "utf8" },
  );
  assert.equal(missingSandbox.status, 2);
  assert.match(missingSandbox.stderr, /no sandbox runner was found/i);

  const envSandbox = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", ws.root, "--project", "demo", "--revision", "revision-001"],
    { encoding: "utf8", env: { ...process.env, GRAPHCOMPOSE_SANDBOX: "nonexistent-mode" } },
  );
  assert.equal(envSandbox.status, 2);
  assert.match(envSandbox.stderr, /no sandbox runner was found/i);

  // Tampered runnerPomRelPath escaping projectDir must also fail closed.
  const tamperedWs = renderWorkspace("cli-bad-pom");
  fs.writeFileSync(
    path.join(tamperedWs.project, "template-project.json"),
    JSON.stringify({
      projectName: "demo",
      schemaVersion: 1,
      render: { templateClass: "com.example.Demo", runnerPomRelPath: "../../../evil/pom.xml" },
    }),
    "utf8",
  );
  const badPom = spawnSync(
    process.execPath,
    [RENDER_CLI, "--root", tamperedWs.root, "--project", "demo", "--revision", "revision-001"],
    { encoding: "utf8" },
  );
  assert.equal(badPom.status, 2);
  assert.match(badPom.stderr, /invalid runnerPomRelPath/i);
});
