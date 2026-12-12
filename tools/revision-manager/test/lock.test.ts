import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from './helpers.js';
import {
  REVISION_LOCK_FILE,
  RevisionLockTimeoutError,
  isPidAlive,
  withProjectRevisionLock,
} from '../src/lock.js';

let root: string;

beforeEach(async () => {
  root = await makeTempDir();
});

afterEach(async () => {
  await rmrf(root);
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('withProjectRevisionLock', () => {
  it('enforces mutual exclusion across concurrent callers in the same process', async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const runTask = (name: string) =>
      withProjectRevisionLock(root, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`enter:${name}`);
        await delay(30);
        order.push(`exit:${name}`);
        active -= 1;
        return name;
      });

    const results = await Promise.all([runTask('a'), runTask('b'), runTask('c')]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(maxActive).toBe(1);
    // Every enter must be immediately followed by its matching exit.
    expect(order[0]!.replace('enter:', '')).toBe(order[1]!.replace('exit:', ''));
    expect(order[2]!.replace('enter:', '')).toBe(order[3]!.replace('exit:', ''));
    expect(order[4]!.replace('enter:', '')).toBe(order[5]!.replace('exit:', ''));

    // Lock file is cleaned up after all callers finish.
    await expect(fs.access(path.join(root, REVISION_LOCK_FILE))).rejects.toThrow();
  });

  it('reclaims a stale lock whose PID is dead', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999_999, token: 'dead-token', createdAt: '2026-01-01T00:00:00Z' }),
      'utf8',
    );

    const result = await withProjectRevisionLock(
      root,
      async () => {
        const raw = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { pid: number; token: string };
        expect(raw.pid).toBe(process.pid);
        expect(raw.token).not.toBe('dead-token');
        return 'acquired';
      },
      { isPidAlive: (pid) => pid === process.pid },
    );

    expect(result).toBe('acquired');
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('reclaims a corrupt/unreadable lock after the grace period', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await fs.writeFile(lockPath, '{truncated', 'utf8');

    const result = await withProjectRevisionLock(root, async () => 'recovered', {
      unreadableGraceMs: 40,
      initialDelayMs: 10,
      timeoutMs: 1_000,
    });

    expect(result).toBe('recovered');
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('times out when a live process holds the lock and leaves that lock untouched', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    const livePayload = JSON.stringify(
      { pid: process.pid, token: 'other-holder', createdAt: '2026-12-12T00:00:00Z' },
      null,
      2,
    );
    await fs.writeFile(lockPath, livePayload, 'utf8');

    await expect(
      withProjectRevisionLock(root, async () => 'should-not-run', {
        timeoutMs: 60,
        initialDelayMs: 10,
        maxDelayMs: 25,
      }),
    ).rejects.toThrow(RevisionLockTimeoutError);

    // The live holder's lock file must still be intact.
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(livePayload);
  });

  it('releases the lock when the callback throws', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await expect(
      withProjectRevisionLock(root, async () => {
        await fs.access(lockPath);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('does not remove a lock file replaced by a different owner token', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    const replacement = JSON.stringify({
      pid: process.pid,
      token: 'new-owner-token',
      createdAt: new Date().toISOString(),
    });

    await withProjectRevisionLock(root, async () => {
      // Simulate external takeover replacing the lock file with a new token.
      await fs.writeFile(lockPath, replacement, 'utf8');
    });

    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(replacement);
  });

  it('isPidAlive guards non-positive and non-integer PIDs and recognizes current process', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
    expect(isPidAlive(Number.NaN)).toBe(false);
  });

  it('does not reclaim a newly written empty lock before unreadableGraceMs elapses', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    // Simulate a live writer that created the lock file and finishes writing
    // its payload 25ms later (well inside unreadableGraceMs).
    await fs.writeFile(lockPath, '', 'utf8');
    const livePayload = JSON.stringify({
      pid: process.pid,
      token: 'just-flushed-holder',
      createdAt: new Date().toISOString(),
    });
    const writer = (async () => {
      await delay(25);
      await fs.writeFile(lockPath, livePayload, 'utf8');
    })();

    await expect(
      withProjectRevisionLock(root, async () => 'stole-lock', {
        unreadableGraceMs: 250,
        timeoutMs: 120,
        initialDelayMs: 10,
      }),
    ).rejects.toThrow(RevisionLockTimeoutError);

    await writer;
    // The writer's live lock must still be intact.
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(livePayload);
  });

  it('does not unlink a live lock when readFile persistently returns transient EBUSY past unreadableGraceMs', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    const livePayload = JSON.stringify({
      pid: process.pid,
      token: 'old-live-holder',
      createdAt: '2026-01-01T00:00:00Z',
    });
    await fs.writeFile(lockPath, livePayload, 'utf8');
    // Backdate mtime well past unreadableGraceMs.
    const oldTime = new Date(Date.now() - 10_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    let readCalls = 0;
    await expect(
      withProjectRevisionLock(root, async () => 'broke-mutex', {
        unreadableGraceMs: 30,
        timeoutMs: 120,
        initialDelayMs: 10,
        fsHooks: {
          readFile: async () => {
            readCalls += 1;
            const err = new Error('persistent sharing violation') as NodeJS.ErrnoException;
            err.code = 'EBUSY';
            throw err;
          },
        },
      }),
    ).rejects.toThrow(RevisionLockTimeoutError);

    expect(readCalls).toBeGreaterThanOrEqual(3);
    // Live holder's lock was NOT unlinked even though EBUSY lasted past unreadableGraceMs.
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(livePayload);
  });

  it('surfaces non-transient readFile errors immediately instead of waiting for timeoutMs', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await fs.writeFile(lockPath, 'placeholder', 'utf8');

    let readCalls = 0;
    await expect(
      withProjectRevisionLock(root, async () => 'never', {
        timeoutMs: 5_000,
        fsHooks: {
          readFile: async () => {
            readCalls += 1;
            const err = new Error('illegal operation on a directory') as NodeJS.ErrnoException;
            err.code = 'EISDIR';
            throw err;
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
    expect(readCalls).toBe(1);
  });

  it('does not bypass unreadableGraceMs using file mtime on an empty/corrupt lock', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await fs.writeFile(lockPath, '', 'utf8');
    // Simulate a coarse-mtime filesystem where a freshly created 0-byte lock has
    // an mtime older than unreadableGraceMs.
    const skewedTime = new Date(Date.now() - 5_000);
    await fs.utimes(lockPath, skewedTime, skewedTime);

    const livePayload = JSON.stringify({
      pid: process.pid,
      token: 'coarse-mtime-holder',
      createdAt: new Date().toISOString(),
    });
    const writer = (async () => {
      await delay(25);
      await fs.writeFile(lockPath, livePayload, 'utf8');
    })();

    await expect(
      withProjectRevisionLock(root, async () => 'stole-lock', {
        unreadableGraceMs: 250,
        timeoutMs: 120,
        initialDelayMs: 10,
      }),
    ).rejects.toThrow(RevisionLockTimeoutError);

    await writer;
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(livePayload);
  });

  it('retries transient Windows EPERM/EBUSY errors on open("wx") and fails fast on persistent EACCES', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    let openCalls = 0;

    const value = await withProjectRevisionLock(root, async () => 'acquired-after-delete-pending', {
      initialDelayMs: 5,
      fsHooks: {
        openExclusive: async (p) => {
          openCalls += 1;
          if (openCalls <= 2) {
            const err = new Error('STATUS_DELETE_PENDING') as NodeJS.ErrnoException;
            err.code = openCalls === 1 ? 'EPERM' : 'EBUSY';
            throw err;
          }
          return fs.open(p, 'wx');
        },
      },
    });
    expect(value).toBe('acquired-after-delete-pending');
    expect(openCalls).toBe(3);
    await expect(fs.access(lockPath)).rejects.toThrow();

    // Persistent EACCES fails with the underlying EACCES error (bounded retries, not 10s wait).
    let persistentCalls = 0;
    await expect(
      withProjectRevisionLock(root, async () => 'never', {
        initialDelayMs: 1,
        maxDelayMs: 5,
        timeoutMs: 5_000,
        fsHooks: {
          openExclusive: async () => {
            persistentCalls += 1;
            const err = new Error('read-only directory') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'EACCES' });
    expect(persistentCalls).toBe(9);
  });

  it('serializes concurrent waiters racing to reclaim a dead-PID lock without deleting the winner lock', async () => {
    const lockPath = path.join(root, REVISION_LOCK_FILE);
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999_999, token: 'dead-token', createdAt: '2026-01-01T00:00:00Z' }),
      'utf8',
    );

    let active = 0;
    let maxActive = 0;
    let waiterAInReclaimRead: (() => void) | null = null;
    const waiterAReachedReclaimRead = new Promise<void>((resolve) => {
      waiterAInReclaimRead = resolve;
    });
    let releaseWaiterAUnlink!: () => void;
    const waiterAUnlinkGate = new Promise<void>((resolve) => {
      releaseWaiterAUnlink = resolve;
    });

    let aReadCount = 0;
    const waiterA = withProjectRevisionLock(
      root,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(30);
        active -= 1;
        return 'A';
      },
      {
        isPidAlive: (pid) => pid === process.pid,
        initialDelayMs: 10,
        fsHooks: {
          // Pause Waiter A right after its reclaim re-read so Waiter B races
          // concurrently for the same stale lock before A unlinks it.
          readFile: async (p) => {
            const raw = await fs.readFile(p, 'utf8');
            if (p === lockPath) {
              aReadCount += 1;
              if (aReadCount === 2) {
                waiterAInReclaimRead?.();
                await waiterAUnlinkGate;
              }
            }
            return raw;
          },
        },
      },
    );

    await waiterAReachedReclaimRead;
    let waiterBRunning = false;
    const waiterB = withProjectRevisionLock(
      root,
      async () => {
        waiterBRunning = true;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(40);
        active -= 1;
        return 'B';
      },
      {
        isPidAlive: (pid) => pid === process.pid,
        initialDelayMs: 5,
      },
    );

    await delay(30);
    // Because Waiter A holds `.revision.lock.reclaim`, Waiter B could NOT
    // bypass reclaim serialization and enter fn() before A unlinks & runs.
    expect(waiterBRunning).toBe(false);
    releaseWaiterAUnlink();

    const results = await Promise.all([waiterA, waiterB]);
    expect(results).toEqual(['A', 'B']);
    expect(maxActive).toBe(1);
    await expect(fs.access(lockPath)).rejects.toThrow();
    await expect(fs.access(`${lockPath}.reclaim`)).rejects.toThrow();
  });
});
