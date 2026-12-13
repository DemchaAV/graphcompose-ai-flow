/**
 * scripts/lib/atomic-write.mjs — a file is either the old one or the new one.
 *
 * Several terminals run the harness at once, and the workspace's records —
 * resolved-version.json, an observation, attempts.json, the accepted
 * limitations — were written with a plain writeFileSync: a reader arriving
 * mid-write gets a truncated file, and two writers interleave. The icon
 * cache already did the right thing (tmp + rename); this is that, for JSON,
 * in one place.
 *
 * Two strengths, because two kinds of file want different answers when the
 * rename cannot be made:
 *
 *   writeFileAtomic   a workspace record. Falls back to an in-place write —
 *                     losing the file would be worse than a brief window.
 *   replaceFileAtomic a canonical artifact someone joins on. Retries, then
 *                     throws, leaving the previous complete file in place. An
 *                     in-place write here would re-open the exact truncation
 *                     window the rename exists to close.
 *   stageAndCommit    the same, with a validation step between the complete
 *                     write and the rename: an invalid artifact never becomes
 *                     canonical at all.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Write `content` to `file` through a sibling temp file and an atomic rename.
 * The directory is created when missing.
 */
export function writeFileAtomic(file, content, encoding = "utf8") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, content, encoding);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows refuses to rename over a file another process holds open.
    // Fall back to an in-place write; a fallback that succeeded is a success,
    // whatever the rename said. The temp file goes either way.
    try {
      fs.writeFileSync(file, content, encoding);
      return;
    } catch (fallback) {
      throw fallback;
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
  }
}

/** JSON, two-space indented, trailing newline, written atomically. */
export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Raised when a strict replacement could not be made atomically. */
export class AtomicReplaceError extends Error {
  constructor(message, { file, tmp, cause } = {}) {
    super(message);
    this.name = "AtomicReplaceError";
    this.file = file ?? null;
    this.tmp = tmp ?? null;
    if (cause) this.cause = cause;
  }
}

/**
 * Windows refuses to rename over a file another process currently has open —
 * `EPERM: operation not permitted, rename` — and a scanner or a just-exited
 * process holds one for a moment too. Measured here: a reader polling a 50 KB
 * artifact clears in tens of milliseconds; a reader in a tight loop over an
 * 8 MB one can hold it for seconds, and that is not hypothetical, because the
 * coordinator reads all five artifacts every time it runs the barrier.
 *
 * So the ladder is patient — about five seconds in total, backing off — and then
 * the caller is told. It never degrades to an in-place write: that would put
 * back the exact truncation window the rename exists to close, in the one
 * situation where a reader is provably present.
 *
 * Anything that is not one of these codes — a missing directory, a full disk —
 * is not going to get better by waiting, so it is reported on the first try.
 */
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);
const RETRY_DELAYS_MS = [5, 15, 40, 100, 250, 500, 1000, 1500, 1500];

/**
 * Block for `ms` without a timer and without spinning, because every caller
 * here is synchronous: the thread sleeps in `Atomics.wait` on a private buffer
 * nobody notifies, so the wait always runs to its timeout. The one sleep
 * primitive for the harness's synchronous locks.
 */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Replace `file` with `content`, or leave the file exactly as it was.
 *
 * The difference from `writeFileAtomic` is what happens when the rename cannot
 * be made: that one falls back to writing in place, which is right for a
 * workspace record nobody joins on, and wrong for a canonical artifact — an
 * in-place write is the very truncation window the atomic rename exists to
 * close. Here the rename is retried and then the call throws, so the reader on
 * the other side of the barrier still sees the previous complete artifact
 * rather than half of the new one.
 *
 * @param {string} file the canonical path
 * @param {string} content
 * @param {{ encoding?: string, retries?: number[] }} [options]
 * @returns {{ replaced: boolean, tmp: string }} `replaced` is false when the
 *   canonical file did not exist before — a create rather than a replace
 * @throws {AtomicReplaceError} the canonical file is untouched
 */
export function replaceFileAtomic(file, content, { encoding = "utf8", retries = RETRY_DELAYS_MS } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const existed = fs.existsSync(file);
  // Same directory, so the rename stays inside one filesystem — a temp file in
  // the OS temp directory is a copy across devices, which is not atomic.
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(tmp, content, encoding);
  } catch (cause) {
    cleanup(tmp);
    throw new AtomicReplaceError(`could not write the temporary file beside ${file}: ${cause.message}`, { file, tmp, cause });
  }

  let last = null;
  for (let attempt = 0; attempt <= retries.length; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return { replaced: existed, tmp };
    } catch (cause) {
      last = cause;
      if (!TRANSIENT.has(cause.code) || attempt === retries.length) break;
      sleepSync(retries[attempt]);
    }
  }
  cleanup(tmp);
  throw new AtomicReplaceError(
    `could not replace ${file} atomically (${last?.code ?? "unknown"}: ${last?.message ?? "no reason given"}) — ` +
      "the previous file is untouched; close whatever holds it open and re-run",
    { file, tmp, cause: last },
  );
}

/** Remove a temp file, whatever state it is in. A failed write leaves nothing. */
export function cleanup(tmp) {
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* already gone, or never created */
  }
}

/**
 * Write to a temp file beside `file`, let `validate` inspect it, and only then
 * make it canonical. `validate` receives the temp path and the parsed content
 * and returns `{ ok, detail }`; a rejection removes the temp file and leaves
 * the canonical one exactly as it was.
 *
 * This is the whole "artifact.tmp -> complete write -> validation -> atomic
 * rename" sequence in one place, so no caller can perform three of the four
 * steps and believe it did all of them.
 *
 * @returns {{ ok: true, replaced: boolean } | { ok: false, detail: string }}
 */
export function stageAndCommit(file, content, validate, { encoding = "utf8" } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(tmp, content, encoding);
  } catch (cause) {
    cleanup(tmp);
    return { ok: false, detail: `could not stage the artifact: ${cause.message}` };
  }

  let verdict;
  try {
    verdict = validate(tmp, content);
  } catch (err) {
    cleanup(tmp);
    return { ok: false, detail: `validation threw: ${err.message}` };
  }
  if (!verdict?.ok) {
    cleanup(tmp);
    return { ok: false, detail: verdict?.detail ?? "the staged artifact did not validate" };
  }

  const existed = fs.existsSync(file);
  let last = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return { ok: true, replaced: existed };
    } catch (cause) {
      last = cause;
      if (!TRANSIENT.has(cause.code) || attempt === RETRY_DELAYS_MS.length) break;
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
  cleanup(tmp);
  return {
    ok: false,
    detail:
      `the artifact validated but could not replace ${path.basename(file)} atomically ` +
      `(${last?.code ?? "unknown"}) — the previous file is untouched`,
  };
}

/** How long a lock may be held before a later writer treats it as abandoned. */
const LOCK_STALE_MS = 30_000;

/**
 * What `mkdir` answers when another writer has the lock: EEXIST, and on
 * Windows now and then EPERM while that writer is removing the same directory
 * (measured at 23 of 3,200 attempts with eight processes in a tight loop). Both
 * are waited out; anything else is a path that cannot be locked at all.
 */
const CONTENDED = new Set(["EEXIST", ...TRANSIENT]);

/** Raised when {@link withFileLock} could not take the lock: the body was not run. */
export class FileLockTimeoutError extends Error {
  constructor({ file, lock, waitedMs, ageMs }) {
    const held = Number.isFinite(ageMs) ? `, held for ${Math.round(ageMs / 1000)} s` : "";
    super(
      `could not lock ${file}: another writer kept ${lock} for the ${waitedMs} ms this waited${held}. ` +
        "Nothing was written. Re-run once that writer finishes; a lock older than " +
        `${LOCK_STALE_MS / 1000} s is treated as abandoned and taken over, so if no harness process is writing, ` +
        `re-run after that or delete ${lock}.`,
    );
    this.name = "FileLockTimeoutError";
    this.file = file;
    this.lock = lock;
    this.waitedMs = waitedMs;
    this.ageMs = Number.isFinite(ageMs) ? ageMs : null;
  }
}

/**
 * Run `body` with exclusive use of `file`, then return what it returned.
 *
 * An atomic rename makes a write all-or-nothing; it does nothing about two
 * writers who both READ first. `typography.mjs` records one role at a time by
 * reading the document, filtering its own role out and writing the whole thing
 * back, so two invocations against one revision each wrote a document missing
 * the other's entry — and the barrier then held on "claims to be measured and
 * no match was recorded for it", against work that had been done correctly.
 *
 * `mkdir` is the lock because it is atomic everywhere: it either creates the
 * directory or fails with EEXIST, with no window between the two. A lock older
 * than {@link LOCK_STALE_MS} is taken anyway — a process killed mid-write must
 * not stop the workspace forever, and the writes it guards are short.
 *
 * The body runs only under the lock. A lock another writer keeps past the
 * retry ladder (up to about five seconds) is a {@link FileLockTimeoutError}.
 * A lock path `mkdir` refuses for a reason other than contention throws
 * `mkdir`'s own error — at once, or after the ladder when one of the transient
 * codes never clears and no lock directory was ever there to explain it.
 * Either way the body is not run, so nothing is written.
 * Running it unlocked would be the very read-modify-write race the lock
 * exists to close, silently, in the one situation where a second writer is
 * provably present.
 *
 * @param {string} file the file being read and rewritten
 * @param {() => T} body
 * @param {{ retries?: number[] }} [options] the waits between attempts, in ms
 * @returns {T}
 * @throws {FileLockTimeoutError} another writer kept the lock; the body was not run
 * @template T
 */
export function withFileLock(file, body, { retries = RETRY_DELAYS_MS } = {}) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const started = Date.now();
  let held = false;
  let age = Number.NaN;
  let last = null;
  // Whether a lock directory was ever seen: a writer was there. Without one,
  // an EACCES or EPERM that never cleared is the directory refusing us.
  let sawLock = false;

  for (let attempt = 0; attempt <= retries.length; attempt += 1) {
    try {
      fs.mkdirSync(lock);
      held = true;
      break;
    } catch (cause) {
      if (!CONTENDED.has(cause.code)) throw cause;
      last = cause;
      if (cause.code === "EEXIST") sawLock = true;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
        sawLock = true;
      } catch {
        age = Number.NaN;
        if (cause.code === "EEXIST") continue; // released between the failure and the question
        if (attempt < retries.length) sleepSync(retries[attempt]);
        continue;
      }
      if (age > LOCK_STALE_MS) {
        try {
          fs.rmSync(lock, { recursive: true, force: true });
        } catch {
          /* someone else got there first, or it cannot be removed yet */
        }
        // A takeover that did not remove it waits like any other contention
        // rather than spending the ladder in a burst.
        if (fs.existsSync(lock) && attempt < retries.length) sleepSync(retries[attempt]);
        continue;
      }
      if (attempt < retries.length) sleepSync(retries[attempt]);
    }
  }

  if (!held && !fs.existsSync(lock)) {
    // The last attempt found the lock released, or took a stale one over, and
    // the ladder ended there: the lock is free, so take it rather than report
    // a writer who has gone.
    try {
      fs.mkdirSync(lock);
      held = true;
    } catch (cause) {
      if (!CONTENDED.has(cause.code)) throw cause;
      last = cause;
      if (cause.code === "EEXIST") sawLock = true;
    }
  }
  if (!held) {
    // No lock directory ever seen, and mkdir kept refusing it: the path cannot
    // be locked (a read-only directory answers EACCES or EPERM for good).
    if (!sawLock && last) throw last;
    // the lock is someone else's: the failure path never removes it
    throw new FileLockTimeoutError({ file, lock, waitedMs: Date.now() - started, ageMs: age });
  }
  try {
    return body();
  } finally {
    try {
      fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
