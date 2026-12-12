/**
 * Per-project exclusive file lock for revision-creating transactions.
 *
 * Uses `<projectRoot>/.revision.lock` opened with `'wx'` (O_CREAT | O_EXCL) so
 * concurrent invocations (across processes or in-process Promises) serialize
 * their read-allocate-write cycle and never collide on `nextRevisionId` or
 * `template-project.json`.
 *
 * Each lock carries `{ pid, token, createdAt }`. A unique per-acquisition
 * `token` ensures two concurrent callers inside the same process still exclude
 * each other instead of mistaking a sibling call's lock for a stale self-lock,
 * and ensures `finally` releases the file only if we still own it.
 *
 * Stale-lock reclamation is serialized behind `<projectRoot>/.revision.lock.reclaim`
 * so two waiters racing to clean up a dead or expired corrupt lock cannot
 * interleave `readFile` + `unlink` and delete a fresh live lock acquired in
 * between.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const REVISION_LOCK_FILE = '.revision.lock';

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_INITIAL_DELAY_MS = 15;
const DEFAULT_MAX_DELAY_MS = 200;
const DEFAULT_UNREADABLE_GRACE_MS = 200;
const RECLAIM_LOCK_STALE_MS = 5_000;
const MAX_IMMEDIATE_RECLAIMS = 3;
const MAX_TRANSIENT_OPEN_ERRORS = 8;
const RELEASE_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200, 400];
const TRANSIENT_FS_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface RevisionLockRecord {
  pid: number;
  token: string;
  createdAt: string;
}

export interface RevisionLockFsHooks {
  /** Override `fs.open(lockPath, 'wx')` (for deterministic tests). */
  openExclusive?: (lockPath: string) => Promise<fs.FileHandle>;
  /** Override `fs.readFile(lockPath, 'utf8')` (for deterministic tests). */
  readFile?: (lockPath: string) => Promise<string>;
  /** Override `fs.unlink(lockPath)` (for deterministic tests). */
  unlink?: (lockPath: string) => Promise<void>;
}

export interface RevisionLockOptions {
  /** Maximum time to wait for a live lock before throwing (ms). Default: 10000. */
  timeoutMs?: number;
  /** Initial retry backoff delay (ms). Default: 15. */
  initialDelayMs?: number;
  /** Maximum retry backoff delay (ms). Default: 200. */
  maxDelayMs?: number;
  /** Wall-clock grace period (ms) before reclaiming a persistently corrupt/empty lock. Default: 200. */
  unreadableGraceMs?: number;
  /** Override PID liveness check (primarily for deterministic tests). */
  isPidAlive?: (pid: number) => boolean;
  /** Optional low-level filesystem hooks (primarily for deterministic tests). */
  fsHooks?: RevisionLockFsHooks;
}

export class RevisionLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly holder: RevisionLockRecord | null;

  constructor(lockPath: string, timeoutMs: number, holder: RevisionLockRecord | null) {
    const who = holder ? ` (held by pid ${holder.pid} since ${holder.createdAt})` : '';
    super(
      `timed out after ${timeoutMs}ms waiting for revision lock ${lockPath}${who}. ` +
        `If no other revision-manager process is running, delete ${lockPath}.`,
    );
    this.name = 'RevisionLockTimeoutError';
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user / privilege level.
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function isTransientFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_FS_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLockRecord(raw: string): RevisionLockRecord | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    if (typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0) {
      return null;
    }
    // `token` is always written by us, but accept external/legacy `{ pid, createdAt }`
    // records gracefully for inspection and liveness checks.
    const token = typeof parsed.token === 'string' ? parsed.token : '';
    return { pid: parsed.pid, token, createdAt: parsed.createdAt };
  } catch {
    return null;
  }
}

type LockInspection =
  | { kind: 'gone' }
  | { kind: 'valid'; record: RevisionLockRecord; raw: string }
  | { kind: 'corrupt'; raw: string }
  | { kind: 'read-error' };

async function inspectLock(
  lockPath: string,
  readFileFn: (p: string) => Promise<string>,
): Promise<LockInspection> {
  let raw: string;
  try {
    raw = await readFileFn(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { kind: 'gone' };
    if (isTransientFsError(err)) return { kind: 'read-error' };
    // Non-transient errors (e.g. EISDIR, ELOOP) will not clear by waiting.
    throw err;
  }

  const record = parseLockRecord(raw);
  if (record) {
    return { kind: 'valid', record, raw };
  }
  return { kind: 'corrupt', raw };
}

type AcquireOutcome =
  | { kind: 'acquired' }
  | { kind: 'exists' }
  | { kind: 'retryable-error'; err: unknown };

async function tryAcquireLock(
  lockPath: string,
  token: string,
  openExclusiveFn: (p: string) => Promise<fs.FileHandle>,
  readFileFn: (p: string) => Promise<string>,
  unlinkFn: (p: string) => Promise<void>,
  unreadableGraceMs: number,
): Promise<AcquireOutcome> {
  const openedAt = Date.now();
  let fh: fs.FileHandle;
  try {
    fh = await openExclusiveFn(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EEXIST') return { kind: 'exists' };
    // On Windows (NTFS), opening a file right after a holder unlinks it while
    // another handle still observes it yields STATUS_DELETE_PENDING -> EPERM /
    // EACCES / EBUSY. Signal bounded retry so transient contention clears
    // without masking genuine read-only directory errors forever.
    if (isTransientFsError(err)) return { kind: 'retryable-error', err };
    throw err;
  }

  let closed = false;
  try {
    const record: RevisionLockRecord = {
      pid: process.pid,
      token,
      createdAt: new Date().toISOString(),
    };
    await fh.writeFile(JSON.stringify(record, null, 2) + '\n', 'utf8');
    await fh.close();
    closed = true;
    return { kind: 'acquired' };
  } catch (err) {
    if (!closed) {
      await fh.close().catch(() => undefined);
    }
    // Only unlink if we can verify we still own the file. Never unlink when
    // readFile fails (could be a transient sharing lock) or when another holder
    // has already taken over after unreadableGraceMs.
    try {
      const currentRaw = await readFileFn(lockPath);
      const parsed = parseLockRecord(currentRaw);
      const isOurs = parsed !== null && parsed.token === token && parsed.pid === process.pid;
      const isOurFreshPartial =
        parsed === null && !closed && Date.now() - openedAt < unreadableGraceMs;
      if (isOurs || isOurFreshPartial) {
        await unlinkFn(lockPath).catch(() => undefined);
      }
    } catch {
      // File already gone (ENOENT) or unreadable: leave unverified file intact.
    }
    throw err;
  }
}

async function cleanupDeadReclaimLock(
  reclaimLockPath: string,
  readFileFn: (p: string) => Promise<string>,
  unlinkFn: (p: string) => Promise<void>,
  checkAlive: (pid: number) => boolean,
): Promise<void> {
  try {
    const raw = await readFileFn(reclaimLockPath);
    const parsed = parseLockRecord(raw);
    if (parsed) {
      if (!checkAlive(parsed.pid)) {
        await unlinkFn(reclaimLockPath).catch(() => undefined);
      }
      return;
    }
    // Corrupt reclaim lock: only clean up if clearly abandoned well past write time.
    const stat = await fs.stat(reclaimLockPath).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs >= RECLAIM_LOCK_STALE_MS) {
      await unlinkFn(reclaimLockPath).catch(() => undefined);
    }
  } catch {
    /* already gone or busy */
  }
}

async function reclaimStaleLock(
  lockPath: string,
  expectedRaw: string,
  openExclusiveFn: (p: string) => Promise<fs.FileHandle>,
  readFileFn: (p: string) => Promise<string>,
  unlinkFn: (p: string) => Promise<void>,
  checkAlive: (pid: number) => boolean,
  unreadableGraceMs: number,
): Promise<boolean> {
  // Serialize stale-lock reclamation behind `<lockPath>.reclaim` so two waiters
  // racing to recover the same stale lock cannot interleave readFile + unlink
  // and delete a fresh live lock acquired by the winner in between.
  const reclaimLockPath = `${lockPath}.reclaim`;
  const reclaimToken = randomBytes(12).toString('hex');
  const outcome = await tryAcquireLock(
    reclaimLockPath,
    reclaimToken,
    openExclusiveFn,
    readFileFn,
    unlinkFn,
    unreadableGraceMs,
  );
  if (outcome.kind !== 'acquired') {
    if (outcome.kind === 'exists') {
      await cleanupDeadReclaimLock(reclaimLockPath, readFileFn, unlinkFn, checkAlive);
    }
    return false;
  }

  try {
    try {
      const currentRaw = await readFileFn(lockPath);
      if (currentRaw !== expectedRaw) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === 'ENOENT';
    }
    try {
      await unlinkFn(lockPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === 'ENOENT';
    }
  } finally {
    await releaseLock(reclaimLockPath, reclaimToken, readFileFn, unlinkFn);
  }
}

async function releaseLock(
  lockPath: string,
  token: string,
  readFileFn: (p: string) => Promise<string>,
  unlinkFn: (p: string) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const raw = await readFileFn(lockPath);
      const parsed = parseLockRecord(raw);
      if (!parsed || parsed.token !== token || parsed.pid !== process.pid) {
        return;
      }
      await unlinkFn(lockPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return;
      if (!isTransientFsError(err) || attempt >= RELEASE_RETRY_DELAYS_MS.length) return;
      await sleep(RELEASE_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

/**
 * Execute `fn` while holding `<projectRoot>/.revision.lock`.
 */
export async function withProjectRevisionLock<T>(
  projectRoot: string,
  fn: () => Promise<T>,
  options: RevisionLockOptions = {},
): Promise<T> {
  const lockPath = path.join(projectRoot, REVISION_LOCK_FILE);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const unreadableGraceMs = options.unreadableGraceMs ?? DEFAULT_UNREADABLE_GRACE_MS;
  const checkAlive = options.isPidAlive ?? isPidAlive;
  const openExclusiveFn =
    options.fsHooks?.openExclusive ?? ((p: string) => fs.open(p, 'wx'));
  const readFileFn =
    options.fsHooks?.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  const unlinkFn = options.fsHooks?.unlink ?? ((p: string) => fs.unlink(p));

  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let delayMs = initialDelayMs;
  let lastHolder: RevisionLockRecord | null = null;
  let firstCorruptAt: number | null = null;
  let lastCorruptRaw: string | null = null;
  let reclaimAttempts = 0;
  let transientOpenErrors = 0;
  let consecutiveGone = 0;

  while (true) {
    const outcome = await tryAcquireLock(
      lockPath,
      token,
      openExclusiveFn,
      readFileFn,
      unlinkFn,
      unreadableGraceMs,
    );
    if (outcome.kind === 'acquired') break;

    if (outcome.kind === 'retryable-error') {
      transientOpenErrors += 1;
      const remaining = deadline - Date.now();
      if (transientOpenErrors > MAX_TRANSIENT_OPEN_ERRORS || remaining <= 0) {
        throw outcome.err;
      }
      const waitMs = Math.max(1, Math.min(delayMs, remaining));
      await sleep(waitMs);
      delayMs = Math.min(Math.max(delayMs + 1, Math.round(delayMs * 1.5)), maxDelayMs);
      continue;
    }

    transientOpenErrors = 0;
    const inspection = await inspectLock(lockPath, readFileFn);
    if (inspection.kind === 'gone') {
      firstCorruptAt = null;
      lastCorruptRaw = null;
      consecutiveGone += 1;
      if (Date.now() >= deadline) {
        throw new RevisionLockTimeoutError(lockPath, timeoutMs, lastHolder);
      }
      if (consecutiveGone <= MAX_IMMEDIATE_RECLAIMS) {
        continue;
      }
    } else {
      consecutiveGone = 0;
    }

    if (inspection.kind === 'valid') {
      firstCorruptAt = null;
      lastCorruptRaw = null;
      lastHolder = inspection.record;
      if (!checkAlive(inspection.record.pid)) {
        const reclaimed = await reclaimStaleLock(
          lockPath,
          inspection.raw,
          openExclusiveFn,
          readFileFn,
          unlinkFn,
          checkAlive,
          unreadableGraceMs,
        );
        reclaimAttempts += 1;
        if (reclaimed && reclaimAttempts <= MAX_IMMEDIATE_RECLAIMS) {
          continue;
        }
      }
    } else if (inspection.kind === 'corrupt') {
      lastHolder = null;
      const now = Date.now();
      if (firstCorruptAt === null || lastCorruptRaw !== inspection.raw) {
        firstCorruptAt = now;
        lastCorruptRaw = inspection.raw;
      }
      // Require full wall-clock observation of the same corrupt payload rather
      // than trusting filesystem mtime (which can be coarse or skewed).
      if (now - firstCorruptAt >= unreadableGraceMs) {
        const reclaimed = await reclaimStaleLock(
          lockPath,
          inspection.raw,
          openExclusiveFn,
          readFileFn,
          unlinkFn,
          checkAlive,
          unreadableGraceMs,
        );
        firstCorruptAt = null;
        lastCorruptRaw = null;
        reclaimAttempts += 1;
        if (reclaimed && reclaimAttempts <= MAX_IMMEDIATE_RECLAIMS) {
          continue;
        }
      }
    } else if (inspection.kind === 'read-error') {
      // Transient EBUSY/EACCES/EPERM on readFile (e.g. Windows AV scanner or
      // cross-user lock): never unlink an unreadable file whose PID could not
      // be verified dead; keep backing off until readable or deadline expires.
      firstCorruptAt = null;
      lastCorruptRaw = null;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new RevisionLockTimeoutError(lockPath, timeoutMs, lastHolder);
    }
    const waitMs = Math.max(1, Math.min(delayMs, remaining));
    await sleep(waitMs);
    delayMs = Math.min(Math.max(delayMs + 1, Math.round(delayMs * 1.5)), maxDelayMs);
  }

  try {
    return await fn();
  } finally {
    await releaseLock(lockPath, token, readFileFn, unlinkFn);
  }
}
