/**
 * Content-addressed cache for Iconify downloads, SVG and PNG.
 *
 * The cache key is sha256 over (prefix, name, size, color) — the
 * four parameters that determine the bytes Iconify returns. Same
 * tuple = same bytes = byte-equal PNG. Anything else (icon token
 * name in the asset-request, point size hint, picked-by source)
 * does NOT belong in the key because it does not change the PNG.
 *
 * Cache layout (resolved dynamically outside the install tree so
 * read-only plugin installs remain writable):
 *
 *   1. $GRAPHCOMPOSE_CACHE_DIR/icons
 *   2. $PLUGIN_DATA/cache/icons
 *   3. $CLAUDE_PLUGIN_DATA/cache/icons
 *   4. ~/.cache/graphcompose-flow/icons
 *
 *   <cache-root>/<hash>.svg
 *   <cache-root>/<hash>.png
 *
 * Lookup: read the file if it exists. Store: atomic tmp+rename with
 * unique temp names, Windows transient rename retries, and cleanup on
 * error so a partial download never poisons a future hit.
 *
 * The wrapper {@link cachedDownloadIconPng} is a drop-in replacement
 * for {@link downloadIconPng} from ./iconify.mjs — same signature,
 * same return type (Uint8Array), same exceptions on network failure.
 * The difference is two extra fields it sets on its returned object:
 *
 *   - .source — "cache" on hit, "iconify" on miss-then-download
 *   - .hash   — the cache key, useful for logs and tests
 */

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { downloadIconPng as iconifyDownload, downloadIconSvg as iconifySvgDownload } from "./iconify.mjs";

const HASH_ALGO = "sha256";
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);
const DEFAULT_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 250];

function nonEmptyTrim(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve the icon cache directory outside the install tree.
 *
 * Priority:
 *   1. GRAPHCOMPOSE_CACHE_DIR -> path.join(dir, "icons")
 *   2. PLUGIN_DATA            -> path.join(dir, "cache", "icons")
 *   3. CLAUDE_PLUGIN_DATA     -> path.join(dir, "cache", "icons")
 *   4. Fallback               -> path.join(homedir, ".cache", "graphcompose-flow", "icons")
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [homedir]
 * @returns {string}
 */
export function resolveCacheRoot(env = process.env, homedir) {
  const sourceEnv = env ?? {};

  const cacheDir = nonEmptyTrim(sourceEnv.GRAPHCOMPOSE_CACHE_DIR);
  if (cacheDir) {
    return path.join(cacheDir, "icons");
  }

  const pluginData = nonEmptyTrim(sourceEnv.PLUGIN_DATA);
  if (pluginData) {
    return path.join(pluginData, "cache", "icons");
  }

  const claudePluginData = nonEmptyTrim(sourceEnv.CLAUDE_PLUGIN_DATA);
  if (claudePluginData) {
    return path.join(claudePluginData, "cache", "icons");
  }

  let candidateHome = homedir;
  if (candidateHome === undefined) {
    try {
      candidateHome = os.homedir();
    } catch {
      candidateHome = "";
    }
  }
  const resolvedHome = nonEmptyTrim(candidateHome);
  if (resolvedHome) {
    return path.join(resolvedHome, ".cache", "graphcompose-flow", "icons");
  }
  return path.join(os.tmpdir(), "graphcompose-flow", "cache", "icons");
}

function hashIcon(prefix, name, options) {
  const size = options?.size ?? "default";
  const color = options?.color ?? "default";
  const payload = `${prefix}|${name}|${size}|${color}`;
  return createHash(HASH_ALGO).update(payload).digest("hex");
}

async function writeFileAtomic(filePath, bytes, options = {}) {
  const mkdirFn = options.mkdirFn ?? ((dir) => fs.mkdir(dir, { recursive: true }));
  const writeFileFn = options.writeFileFn ?? fs.writeFile;
  const renameFn = options.renameFn ?? fs.rename;
  const unlinkFn = options.unlinkFn ?? fs.unlink;
  const sleep = options.sleep ?? defaultSleep;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;

  await mkdirFn(path.dirname(filePath));
  const uniqueSuffix = `${process.pid}.${randomBytes(8).toString("hex")}`;
  const tmp = `${filePath}.tmp.${uniqueSuffix}`;

  let renamed = false;
  try {
    await writeFileFn(tmp, bytes);

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        await renameFn(tmp, filePath);
        renamed = true;
        return;
      } catch (err) {
        if (!TRANSIENT_RENAME_CODES.has(err?.code) || attempt === retryDelaysMs.length) {
          throw err;
        }
        await sleep(retryDelaysMs[attempt]);
      }
    }
  } finally {
    if (!renamed) {
      await unlinkFn(tmp).catch(() => {});
    }
  }
}

async function readCacheEntry(cacheRoot, hash) {
  try {
    const buf = await fs.readFile(path.join(cacheRoot, `${hash}.png`));
    return buf;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function writeCacheEntry(cacheRoot, hash, bytes, options) {
  const file = path.join(cacheRoot, `${hash}.png`);
  await writeFileAtomic(file, bytes, options);
}

/**
 * Cached wrapper around {@link iconifyDownload}.
 *
 * @param {string} prefix    Iconify set prefix (mdi, tabler, lucide, ...)
 * @param {string} name      Icon name within the set
 * @param {object} options   { size, color } — same shape as iconify.mjs
 * @param {object} [hooks]   { cacheRoot?, env?, log?, download? } — test seam
 * @returns {Promise<Buffer & { source: "cache"|"iconify", hash: string }>}
 */
export async function cachedDownloadIconPng(prefix, name, options, hooks = {}) {
  const cacheRoot = hooks.cacheRoot ?? resolveCacheRoot(hooks.env);
  const log = hooks.log ?? (() => {});
  const download = hooks.download ?? iconifyDownload;

  const hash = hashIcon(prefix, name, options);
  const hit = await readCacheEntry(cacheRoot, hash);
  if (hit !== null) {
    log(`cache HIT ${prefix}:${name} -> ${hash.slice(0, 12)}`);
    const buf = Buffer.from(hit);
    Object.defineProperty(buf, "source", { value: "cache", enumerable: false });
    Object.defineProperty(buf, "hash", { value: hash, enumerable: false });
    return buf;
  }

  log(`cache MISS ${prefix}:${name} -> ${hash.slice(0, 12)} (downloading)`);
  const downloaded = await download(prefix, name, options);
  await writeCacheEntry(cacheRoot, hash, downloaded);
  const buf = Buffer.from(downloaded);
  Object.defineProperty(buf, "source", { value: "iconify", enumerable: false });
  Object.defineProperty(buf, "hash", { value: hash, enumerable: false });
  return buf;
}

/**
 * The same cache for raw SVG, keyed WITHOUT a size.
 *
 * A PNG's bytes depend on the pixel size it was rendered at, so size belongs in
 * that key. An SVG's do not — the markup is the same however large it will be
 * drawn — and including size there would split one cache entry into one per
 * requested dimension and re-download identical bytes for each.
 */
function hashIconSvg(prefix, name, options) {
  const color = options?.color ?? "default";
  return createHash(HASH_ALGO).update(`svg|${prefix}|${name}|${color}`).digest("hex");
}

async function readSvgCacheEntry(cacheRoot, hash) {
  try {
    return await fs.readFile(path.join(cacheRoot, `${hash}.svg`));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function writeSvgCacheEntry(cacheRoot, hash, bytes, options) {
  const file = path.join(cacheRoot, `${hash}.svg`);
  await writeFileAtomic(file, bytes, options);
}

/**
 * Cached wrapper around {@link iconifySvgDownload}, mirroring
 * {@link cachedDownloadIconPng}.
 *
 * @param {string} prefix
 * @param {string} name
 * @param {object} options   { color }
 * @param {object} [hooks]   { cacheRoot?, env?, log?, download? }
 * @returns {Promise<Buffer & { source: "cache"|"iconify", hash: string }>}
 */
export async function cachedDownloadIconSvg(prefix, name, options, hooks = {}) {
  const cacheRoot = hooks.cacheRoot ?? resolveCacheRoot(hooks.env);
  const log = hooks.log ?? (() => {});
  const download = hooks.download ?? iconifySvgDownload;

  const hash = hashIconSvg(prefix, name, options);
  const hit = await readSvgCacheEntry(cacheRoot, hash);
  if (hit !== null) {
    log(`cache HIT ${prefix}:${name} (svg) -> ${hash.slice(0, 12)}`);
    const buf = Buffer.from(hit);
    Object.defineProperty(buf, "source", { value: "cache", enumerable: false });
    Object.defineProperty(buf, "hash", { value: hash, enumerable: false });
    return buf;
  }

  log(`cache MISS ${prefix}:${name} (svg) -> ${hash.slice(0, 12)} (downloading)`);
  const downloaded = await download(prefix, name, options);
  await writeSvgCacheEntry(cacheRoot, hash, downloaded);
  const buf = Buffer.from(downloaded);
  Object.defineProperty(buf, "source", { value: "iconify", enumerable: false });
  Object.defineProperty(buf, "hash", { value: hash, enumerable: false });
  return buf;
}

/**
 * Inspection helpers — used by smoke tests and CLI `cache-stats`.
 */
export async function statsForCacheRoot(cacheRoot = resolveCacheRoot()) {
  let names;
  try {
    names = await fs.readdir(cacheRoot);
  } catch (err) {
    if (err.code === "ENOENT") return { entries: 0, bytes: 0 };
    throw err;
  }
  const cached = names.filter((n) => n.endsWith(".png") || n.endsWith(".svg"));
  let bytes = 0;
  for (const n of cached) {
    const s = await fs.stat(path.join(cacheRoot, n));
    bytes += s.size;
  }
  return {
    entries: cached.length,
    bytes,
    svg: cached.filter((n) => n.endsWith(".svg")).length,
    png: cached.filter((n) => n.endsWith(".png")).length,
  };
}

export const _internal = {
  hashIcon,
  hashIconSvg,
  get DEFAULT_CACHE_ROOT() {
    return resolveCacheRoot();
  },
  HASH_ALGO,
  readCacheEntry,
  writeCacheEntry,
  readSvgCacheEntry,
  writeSvgCacheEntry,
  writeFileAtomic,
};
