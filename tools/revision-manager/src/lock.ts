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
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const REVISION_LOCK_FILE = '.revision.lock';

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_INITIAL_DELAY_MS = 15;
const DEFAULT_MAX_DELAY_MS = 200;
const DEFAULT_UNREADABLE_GRACE_MS = 200;
const MAX_IMMEDIATE_RECLAIMS = 3;
const MAX_TRANSIENT_OPEN_ERRORS = 8;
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
}

export interface RevisionLockOptions {
  /** Maximum time to wait for a live lock before throwing (ms). Default: 10000. */
  timeoutMs?: number;
  /** Initial retry backoff delay (ms). Default: 15. */
  initialDelayMs?: number;
  /** Maximum retry backoff delay (ms). Default: 200. */
  maxDelayMs?: number;
  /** Grace period (ms) before reclaiming a corrupt or persistently unreadable lock. Default: 200. */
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
  | { kind: 'corrupt'; raw: string; mtimeMs: number | null }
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
    return { kind: 'read-error' };
  }

  const record = parseLockRecord(raw);
  if (record) {
    return { kind: 'valid', record, raw };
  }
  const mtimeMs = await readMtimeMs(lockPath);
  return { kind: 'corrupt', raw, mtimeMs };
}

async function readMtimeMs(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.stat(filePath);
    return stat.mtimeMs;
  } catch {
    return null;
  }
}

type AcquireOutcome =
  | { kind: 'acquired' }
  | { kind: 'exists' }
  | { kind: 'retryable-error'; err: unknown };

async function tryAcquireLock(
  lockPath: string,
  token: string,
  openExclusiveFn: (p: string) => Promise<fs.FileHandle>,
): Promise<AcquireOutcome> {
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
    await fs.unlink(lockPath).catch(() => undefined);
    throw err;
  }
}

async function reclaimStaleLock(
  lockPath: string,
  expectedRaw: string | null,
  readFileFn: (p: string) => Promise<string>,
  checkAlive: (pid: number) => boolean,
): Promise<boolean> {
  // Re-verify the lock content before unlinking so two waiters racing to clean
  // up a dead lock (or recovering from a transient read error) never unlink a
  // fresh live lock written in between.
  if (expectedRaw !== null) {
    try {
      const currentRaw = await readFileFn(lockPath);
      if (currentRaw !== expectedRaw) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return true;
      return false;
    }
  } else {
    try {
      const currentRaw = await readFileFn(lockPath);
      const parsed = parseLockRecord(currentRaw);
      if (parsed && checkAlive(parsed.pid)) {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return true;
      // Still unreadable after the full observation grace period: fall through
      // to unlink attempt.
    }
  }
  try {
    await fs.unlink(lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT';
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const retryDelays = [5, 15, 40, 100];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const raw = await fs.readFile(lockPath, 'utf8');
      const parsed = parseLockRecord(raw);
      if (!parsed || parsed.token !== token || parsed.pid !== process.pid) {
        return;
      }
      await fs.unlink(lockPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return;
      if (!isTransientFsError(err) || attempt >= retryDelays.length) return;
      await sleep(retryDelays[attempt]!);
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

  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let delayMs = initialDelayMs;
  let lastHolder: RevisionLockRecord | null = null;
  let firstUnreadableAt: number | null = null;
  let reclaimAttempts = 0;
  let transientOpenErrors = 0;

  while (true) {
    const outcome = await tryAcquireLock(lockPath, token, openExclusiveFn);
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
      firstUnreadableAt = null;
      if (Date.now() >= deadline) {
        throw new RevisionLockTimeoutError(lockPath, timeoutMs, lastHolder);
      }
      continue;
    }

    if (inspection.kind === 'valid') {
      firstUnreadableAt = null;
      lastHolder = inspection.record;
      if (!checkAlive(inspection.record.pid)) {
        const reclaimed = await reclaimStaleLock(
          lockPath,
          inspection.raw,
          readFileFn,
          checkAlive,
        );
        reclaimAttempts += 1;
        if (reclaimed && reclaimAttempts <= MAX_IMMEDIATE_RECLAIMS) {
          continue;
        }
      }
    } else if (inspection.kind === 'corrupt') {
      lastHolder = null;
      const now = Date.now();
      if (firstUnreadableAt === null) firstUnreadableAt = now;
      const observedMs = now - firstUnreadableAt;
      const mtimeAgeMs = inspection.mtimeMs !== null ? now - inspection.mtimeMs : 0;
      if (observedMs >= unreadableGraceMs || mtimeAgeMs >= unreadableGraceMs) {
        const reclaimed = await reclaimStaleLock(
          lockPath,
          inspection.raw,
          readFileFn,
          checkAlive,
        );
        firstUnreadableAt = null;
        reclaimAttempts += 1;
        if (reclaimed && reclaimAttempts <= MAX_IMMEDIATE_RECLAIMS) {
          continue;
        }
      }
    } else {
      // Transient read error (e.g. Windows EBUSY/EACCES/EPERM): never use file
      // mtime to short-circuit the grace period, because a healthy lock older
      // than unreadableGraceMs would be falsely unlinked on a single read glitch.
      const now = Date.now();
      if (firstUnreadableAt === null) firstUnreadableAt = now;
      const observedMs = now - firstUnreadableAt;
      if (observedMs >= unreadableGraceMs) {
        const reclaimed = await reclaimStaleLock(lockPath, null, readFileFn, checkAlive);
        firstUnreadableAt = null;
        reclaimAttempts += 1;
        if (reclaimed && reclaimAttempts <= MAX_IMMEDIATE_RECLAIMS) {
          continue;
        }
      }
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
    await releaseLock(lockPath, token);
  }
}
