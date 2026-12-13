#!/usr/bin/env node
/**
 * scripts/test/project-lock.test.mjs — one render per project at a time.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { acquireProjectLock, LOCK_FILE, lockHolder, ProjectLockedError } from "../lib/project-lock.mjs";

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gclock-${label}-`));
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return dir;
}

test("the lock records who holds it and is released on request", () => {
  const dir = tempDir("hold");
  const lock = acquireProjectLock(dir, { session: "s-1" });
  const record = JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), "utf8"));
  assert.equal(record.pid, process.pid);
  assert.equal(record.session, "s-1");
  assert.equal(lockHolder(dir).pid, process.pid);
  lock.release();
  assert.ok(!fs.existsSync(path.join(dir, LOCK_FILE)));
  assert.equal(lockHolder(dir), null);
});

test("a lock held by a live process refuses a second render, naming the holder", () => {
  const dir = tempDir("refuse");
  // Our own pid is alive; write it as if another session held it.
  fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: process.pid, session: "other", since: "2026-08-30T10:00:00Z" }));
  // Same pid is treated as ours (a re-entrant render in one process), so use a
  // different live pid: the parent process.
  fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: process.ppid, session: "other", since: "2026-08-30T10:00:00Z" }));
  assert.throws(() => acquireProjectLock(dir), ProjectLockedError);
  try {
    acquireProjectLock(dir);
  } catch (err) {
    assert.match(err.message, /another render holds/);
    assert.match(err.message, /session other/);
    assert.match(err.message, new RegExp(`pid ${process.ppid}`));
  }
});

test("a stale lock — dead pid or unreadable — is taken over", () => {
  const dir = tempDir("stale");
  fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 2147483000, session: "gone", since: "2026-08-30T10:00:00Z" }));
  const lock = acquireProjectLock(dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), "utf8")).pid, process.pid);
  lock.release();

  fs.writeFileSync(path.join(dir, LOCK_FILE), "not json");
  const again = acquireProjectLock(dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), "utf8")).pid, process.pid);
  again.release();
});

test("repeated acquire and release leaves no exit listener behind", () => {
  // A process that renders more than once — a pass that renders, then renders
  // the debug overlay — took and released the lock each time and kept one exit
  // listener per take: Node warned MaxListenersExceededWarning at the eleventh.
  const dir = tempDir("listeners");
  const before = process.listenerCount("exit");
  for (let i = 0; i < 12; i += 1) {
    const lock = acquireProjectLock(dir);
    assert.equal(process.listenerCount("exit"), before + 1, "a held lock keeps one exit listener to release it");
    lock.release();
    assert.equal(process.listenerCount("exit"), before, `release ${i + 1} left its exit listener behind`);
  }
  releaseTwiceIsHarmless(dir, before);
});

function releaseTwiceIsHarmless(dir, before) {
  const lock = acquireProjectLock(dir);
  lock.release();
  lock.release();
  assert.equal(process.listenerCount("exit"), before);
  assert.ok(!fs.existsSync(path.join(dir, LOCK_FILE)));
}

test("a lock nobody released is released when its process exits", () => {
  // The render runtime takes the lock and never calls release(): it relies on
  // the exit listener, whichever way the process leaves — through
  // process.exit, as here.
  const dir = tempDir("exit");
  const lib = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "project-lock.mjs")).href;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { acquireProjectLock } from ${JSON.stringify(lib)}; acquireProjectLock(process.argv[1]); process.stdout.write("held", () => process.exit(3));`, dir],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 3, child.stderr);
  assert.equal(child.stdout, "held");
  assert.ok(!fs.existsSync(path.join(dir, LOCK_FILE)), "the exiting process left its lock behind");
});

test("an unreadable lock is waited on without spinning the CPU", () => {
  // An unreadable lock may be a writer mid-write, so the taker waits a moment
  // before calling it stale. That wait used to be a busy loop: 150 ms of a core.
  const dir = tempDir("spin");
  fs.writeFileSync(path.join(dir, LOCK_FILE), "not json");
  const waits = [];
  const original = Atomics.wait;
  Atomics.wait = (...args) => {
    waits.push(args[3]);
    return original(...args);
  };
  let cpu;
  const started = Date.now();
  try {
    const usage = process.cpuUsage();
    acquireProjectLock(dir).release();
    cpu = process.cpuUsage(usage);
  } finally {
    Atomics.wait = original;
  }
  const wall = Date.now() - started;
  assert.ok(waits.some((ms) => ms >= 100), `the writer's grace was not a blocking wait (waits: ${JSON.stringify(waits)})`);
  assert.ok(wall >= 100, `the unreadable lock was not given its grace (${wall} ms)`);
  const busyMs = (cpu.user + cpu.system) / 1000;
  assert.ok(busyMs < wall / 2, `the wait burned ${busyMs.toFixed(0)} ms of CPU in ${wall} ms`);
});
