import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from './helpers.js';
import { readJson, writeJsonAtomic } from '../src/json.js';

let root: string;

beforeEach(async () => {
  root = await makeTempDir();
});

afterEach(async () => {
  await rmrf(root);
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('writeJsonAtomic', () => {
  it('retries transient EPERM, EBUSY, and EACCES rename errors and succeeds', async () => {
    const target = path.join(root, 'state.json');
    await fs.writeFile(target, JSON.stringify({ version: 1 }) + '\n', 'utf8');

    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
    let calls = 0;
    const sleeps: number[] = [];

    await writeJsonAtomic(
      target,
      { version: 2, ok: true },
      {
        retryDelaysMs: [5, 10, 20, 40],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async (src, dst) => {
          calls += 1;
          if (calls <= transientCodes.length) {
            throw errnoError(transientCodes[calls - 1]!, `simulated ${transientCodes[calls - 1]}`);
          }
          await fs.rename(src, dst);
        },
      },
    );

    expect(calls).toBe(4);
    expect(sleeps).toEqual([5, 10, 20]);
    expect(await readJson(target)).toEqual({ version: 2, ok: true });
    // No stray .tmp files left behind.
    const files = await fs.readdir(root);
    expect(files).toEqual(['state.json']);
  });

  it('fails immediately without retry on non-retryable errors and cleans up the temp file', async () => {
    const target = path.join(root, 'state.json');
    await fs.writeFile(target, JSON.stringify({ version: 1 }) + '\n', 'utf8');

    let calls = 0;
    const sleeps: number[] = [];
    let observedTmp = '';

    await expect(
      writeJsonAtomic(
        target,
        { version: 2 },
        {
          retryDelaysMs: [5, 10, 20],
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          renameFn: async (src) => {
            calls += 1;
            observedTmp = src;
            throw errnoError('ENOENT', 'simulated missing parent');
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(observedTmp).not.toBe('');
    await expect(fs.access(observedTmp)).rejects.toThrow();
    // Existing target file remains intact.
    expect(await readJson(target)).toEqual({ version: 1 });
    expect(await fs.readdir(root)).toEqual(['state.json']);
  });

  it('cleans up the temp file and preserves the existing target when retries are exhausted', async () => {
    const target = path.join(root, 'state.json');
    await fs.writeFile(target, JSON.stringify({ version: 1 }) + '\n', 'utf8');

    let calls = 0;
    const sleeps: number[] = [];
    let observedTmp = '';

    await expect(
      writeJsonAtomic(
        target,
        { version: 2 },
        {
          retryDelaysMs: [5, 10],
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          renameFn: async (src) => {
            calls += 1;
            observedTmp = src;
            throw errnoError('EPERM', 'persistent lock');
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'EPERM' });

    // Initial try + 2 retries = 3 attempts total.
    expect(calls).toBe(3);
    expect(sleeps).toEqual([5, 10]);
    await expect(fs.access(observedTmp)).rejects.toThrow();
    expect(await readJson(target)).toEqual({ version: 1 });
    expect(await fs.readdir(root)).toEqual(['state.json']);
  });
});
