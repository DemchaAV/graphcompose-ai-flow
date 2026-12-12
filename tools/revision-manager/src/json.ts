/**
 * JSON I/O helpers.
 *
 * Reads are typed by the caller (we cast immediately at the parse boundary).
 * Writes go through a tmp file + rename to make updates atomic — a crash
 * mid-write leaves the previous good state untouched. Indentation is fixed at
 * two spaces and a trailing newline is appended to match the existing
 * examples/invoice-reference style.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200, 400];

export interface WriteJsonAtomicOptions {
  /** Backoff delays (ms) between retries on transient Windows rename lock errors. */
  retryDelaysMs?: readonly number[];
  /** Custom rename function (for deterministic unit testing). Defaults to fs.rename. */
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  /** Custom sleep function (for deterministic unit testing). */
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readJson<T>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8');
  // Cast at the parse boundary; callers immediately treat the result as T.
  return JSON.parse(raw) as T;
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${randomBytes(6).toString('hex')}.tmp`);
  const body = JSON.stringify(value, null, 2) + '\n';
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(tmp, body, 'utf8');
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }

  const retryDelays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  const renameFn = options.renameFn ?? ((src, dst) => fs.rename(src, dst));
  const sleepFn = options.sleepFn ?? defaultSleep;

  // fs.rename is atomic on POSIX and same-volume NTFS, but on Windows an
  // antivirus scanner or concurrent reader holding the target open can cause
  // transient EPERM/EBUSY/EACCES errors. Retry with short backoff and remove
  // the temp file only if retries are exhausted or a non-retryable error occurs.
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(tmp, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        const retryable = typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code);
        if (!retryable || attempt >= retryDelays.length) {
          throw err;
        }
        await sleepFn(retryDelays[attempt]!);
      }
    }
  } catch (err) {
    // Best-effort cleanup; bubble the original error.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
