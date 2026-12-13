/**
 * Cache I/O for skill-validation verdicts.
 *
 * Cache entries live under `<cacheDir>/<key>.json`, where `<key>` is
 * the 64-hex sha256 from ./hash.mjs and nothing else: every function
 * here refuses any other key before it builds a path, so a key such as
 * `../victim` cannot reach a file outside the cache directory.
 *
 * Writes are atomic: the entry goes to a temp file with a unique name
 * (pid + random suffix, so two concurrent stores never share one), then
 * is renamed over the entry. A failed write removes its temp file.
 *
 * The default cache directory sits outside the install tree (see
 * {@link resolveCacheDir}), because a plugin install may be read-only
 * and is replaced wholesale on update.
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The only shape a cache key may take: a lowercase sha256 hex digest. */
export const CACHE_KEY_PATTERN = /^[0-9a-f]{64}$/;

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 250];

function nonEmptyTrim(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve the default cache directory, outside the install tree.
 *
 * Same precedence as the asset-resolver's icon cache, with one
 * tool-specific override in front:
 *   1. GRAPHCOMPOSE_SKILL_CACHE_DIR -> the directory itself
 *   2. GRAPHCOMPOSE_CACHE_DIR       -> <dir>/skill-validation
 *   3. PLUGIN_DATA                  -> <dir>/cache/skill-validation
 *   4. CLAUDE_PLUGIN_DATA           -> <dir>/cache/skill-validation
 *   5. home                         -> <home>/.cache/graphcompose-flow/skill-validation
 *   6. no home                      -> <tmpdir>/graphcompose-flow/cache/skill-validation
 *
 * An explicit `--cache <dir>` on the CLI wins over all of these.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [homedir] defaults to `os.homedir()`
 * @returns {string} absolute cache directory
 */
export function resolveCacheDir(env = process.env, homedir) {
  const source = env ?? {};
  const own = nonEmptyTrim(source.GRAPHCOMPOSE_SKILL_CACHE_DIR);
  if (own) return path.resolve(own);
  const shared = nonEmptyTrim(source.GRAPHCOMPOSE_CACHE_DIR);
  if (shared) return path.resolve(shared, 'skill-validation');
  const pluginData = nonEmptyTrim(source.PLUGIN_DATA) ?? nonEmptyTrim(source.CLAUDE_PLUGIN_DATA);
  if (pluginData) return path.resolve(pluginData, 'cache', 'skill-validation');

  let home = homedir;
  if (home === undefined) {
    try {
      home = os.homedir();
    } catch {
      home = '';
    }
  }
  const resolvedHome = nonEmptyTrim(home);
  if (resolvedHome) return path.resolve(resolvedHome, '.cache', 'graphcompose-flow', 'skill-validation');
  return path.resolve(os.tmpdir(), 'graphcompose-flow', 'cache', 'skill-validation');
}

/**
 * Refuse anything that is not a 64-hex cache key.
 *
 * @param {unknown} key
 * @returns {string} the key
 */
export function assertCacheKey(key) {
  if (typeof key !== 'string' || !CACHE_KEY_PATTERN.test(key)) {
    throw new Error(`invalid cache key ${JSON.stringify(key)}: expected 64 lowercase hex characters`);
  }
  return key;
}

function cacheFile(cacheDir, key) {
  return path.join(cacheDir, `${assertCacheKey(key)}.json`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Look up a cached verdict for the given key.
 *
 * @param {string} cacheDir
 * @param {string} key
 * @returns {Promise<object|null>} the cached entry, or null on miss
 * @throws when the key is invalid, or the entry exists but is not a JSON object
 */
export async function lookupEntry(cacheDir, key) {
  const file = cacheFile(cacheDir, key);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const entry = JSON.parse(raw);
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`cache entry ${key} is not a JSON object`);
  }
  return entry;
}

/**
 * Store a verdict entry under the given key. Atomic via tmp+rename.
 *
 * On Windows a rename over a file another process has open fails with
 * EPERM/EACCES/EBUSY for a moment; those are retried a few times before
 * the store gives up. Whatever fails, the temp file is removed.
 *
 * @param {string} cacheDir
 * @param {string} key
 * @param {object} entry  shape: { verdict, reason, targetCoordinate, coveredSkills, verifiedAt, reportBody }
 * @param {{ renameFn?: typeof fs.rename, retryDelaysMs?: number[] }} [options] test seams
 */
export async function storeEntry(cacheDir, key, entry, options = {}) {
  const renameFn = options.renameFn ?? fs.rename;
  const retryDelaysMs = options.retryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
  const file = cacheFile(cacheDir, key);
  await fs.mkdir(cacheDir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
  let renamed = false;
  try {
    await fs.writeFile(tmp, JSON.stringify(entry, null, 2) + '\n', 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(tmp, file);
        renamed = true;
        break;
      } catch (err) {
        if (!TRANSIENT_RENAME_CODES.has(err?.code) || attempt >= retryDelaysMs.length) throw err;
        await sleep(retryDelaysMs[attempt]);
      }
    }
  } finally {
    if (!renamed) await fs.rm(tmp, { force: true });
  }
}

/**
 * Delete a cached entry. Idempotent — missing entries are silently ignored.
 *
 * @throws when the key is not a 64-hex cache key
 */
export async function deleteEntry(cacheDir, key) {
  const file = cacheFile(cacheDir, key);
  try {
    await fs.unlink(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * List every cached entry under cacheDir. Files whose name is not
 * `<64-hex>.json` (temp files, anything dropped in by hand) are skipped.
 *
 * @returns {Promise<Array<{ key: string, entry: object }>>}
 */
export async function listEntries(cacheDir) {
  let names;
  try {
    names = await fs.readdir(cacheDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const key = name.slice(0, -'.json'.length);
    if (!CACHE_KEY_PATTERN.test(key)) continue;
    const entry = JSON.parse(await fs.readFile(path.join(cacheDir, name), 'utf8'));
    out.push({ key, entry });
  }
  return out;
}
