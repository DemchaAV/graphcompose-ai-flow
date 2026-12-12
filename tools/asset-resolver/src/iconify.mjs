/**
 * Iconify HTTP API client.
 *
 * Iconify serves SVG at:
 *   GET /search?query=<q>&limit=<n>&prefixes=<csv>            -> JSON
 *   GET /<prefix>/<name>.svg?color=<hex>&height=<h>           -> SVG bytes
 *
 * PDFBox (the GraphCompose backend) does not render SVG, so this client
 * downloads SVG from Iconify. The SVG is kept as-is wherever GraphCompose can
 * draw it — see svg-compat.mjs — and rasterized to PNG with ImageMagick's
 * `magick` CLI only as a fallback. ImageMagick is a robust SVG rasterizer
 * and avoids pulling in npm-side image libraries.
 *
 * The client is otherwise small and dependency-free; it uses the global
 * fetch available in Node >= 18. Returned objects use a stable shape that
 * the CLI persists into assets-manifest.json.
 */

import { spawn } from "node:child_process";

const API_ROOT = "https://api.iconify.design";
const MAGICK_BINARY = process.env.MAGICK_BINARY || "magick";

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_HTTP_MAX_ATTEMPTS = 3;
export const DEFAULT_HTTP_BASE_DELAY_MS = 250;
export const DEFAULT_HTTP_MAX_DELAY_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function resolveNumericOption(
  explicit,
  envValue,
  fallback,
  name,
  { integer = false, allowZero = false, max = Number.POSITIVE_INFINITY } = {},
) {
  const isValid = (value) =>
    typeof value === "number"
    && Number.isFinite(value)
    && (allowZero ? value >= 0 : value > 0)
    && value <= max
    && (!integer || Number.isInteger(value));

  if (explicit !== undefined) {
    if (!isValid(explicit)) {
      const kind = `${allowZero ? "non-negative" : "positive"} ${integer ? "integer" : "finite number"}`;
      const bound = Number.isFinite(max) ? ` <= ${max}` : "";
      throw new RangeError(`${name} must be a ${kind}${bound}, got ${String(explicit)}`);
    }
    return explicit;
  }

  if (envValue !== undefined && envValue !== null) {
    const trimmed = String(envValue).trim();
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (isValid(parsed)) {
        return parsed;
      }
    }
  }

  return fallback;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(error, callerSignal) {
  if (callerSignal?.aborted) {
    return false;
  }
  if (error?.code === "ERR_INVALID_URL" || error?.cause?.code === "ERR_INVALID_URL") {
    return false;
  }
  return true;
}

function computeBackoffMs(attempt, baseDelayMs, maxDelayMs) {
  const raw = baseDelayMs * (2 ** (attempt - 1));
  return Math.min(maxDelayMs, Math.max(0, raw));
}

/**
 * Parse an HTTP Retry-After header (RFC 9110 §10.2.3: delay-seconds or HTTP-date).
 * Returns delay in milliseconds (>= 0), or null if absent/unparseable.
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== "string") {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isFinite(ms) ? ms : null;
  }
  // Reject non-integer numeric values (e.g. "-5", "1.5") that V8's Date.parse
  // would otherwise interpret as partial dates; HTTP-dates always contain letters.
  if (!/[A-Za-z]/.test(trimmed)) {
    return null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

function createAttemptSignal(timeoutMs, callerSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([callerSignal, timeoutSignal]), cleanup: () => {} };
  }
  const controller = new AbortController();
  const onCallerAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(callerSignal.reason);
    }
  };
  const onTimeoutAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(timeoutSignal.reason);
    }
  };
  if (callerSignal.aborted) {
    onCallerAbort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
  const cleanup = () => {
    callerSignal.removeEventListener("abort", onCallerAbort);
    timeoutSignal.removeEventListener("abort", onTimeoutAbort);
  };
  return { signal: controller.signal, cleanup };
}

/**
 * Perform an HTTP fetch with a fresh per-attempt AbortSignal.timeout and
 * bounded exponential backoff retries on transient failures:
 *   - network/transport errors
 *   - per-attempt timeouts / aborts (unless cancelled by caller's signal)
 *   - HTTP 429 (honoring bounded Retry-After) and HTTP 5xx
 *
 * Non-429 4xx responses fail fast without retrying.
 *
 * @param {string|URL} url
 * @param {object} [options]
 * @param {RequestInit} [options.init]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxAttempts]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @param {Record<string,string|undefined>} [options.env]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(ms:number, signal?:AbortSignal)=>Promise<void>} [options.sleep]
 * @param {()=>number} [options.now]
 * @param {(info:object)=>void} [options.onRetry]
 * @returns {Promise<Response>}
 */
export async function fetchWithRetry(url, options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = resolveNumericOption(
    options.timeoutMs,
    env.GRAPHCOMPOSE_HTTP_TIMEOUT_MS,
    DEFAULT_HTTP_TIMEOUT_MS,
    "timeoutMs",
    { integer: true, max: MAX_TIMER_MS },
  );
  const maxAttempts = resolveNumericOption(
    options.maxAttempts,
    env.GRAPHCOMPOSE_HTTP_MAX_ATTEMPTS,
    DEFAULT_HTTP_MAX_ATTEMPTS,
    "maxAttempts",
    { integer: true },
  );
  const baseDelayMs = resolveNumericOption(
    options.baseDelayMs,
    env.GRAPHCOMPOSE_HTTP_BASE_DELAY_MS,
    DEFAULT_HTTP_BASE_DELAY_MS,
    "baseDelayMs",
    { allowZero: true, max: MAX_TIMER_MS },
  );
  const maxDelayMs = resolveNumericOption(
    options.maxDelayMs,
    env.GRAPHCOMPOSE_HTTP_MAX_DELAY_MS,
    DEFAULT_HTTP_MAX_DELAY_MS,
    "maxDelayMs",
    { allowZero: true, max: MAX_TIMER_MS },
  );

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const baseInit = options.init ? { ...options.init } : {};
  const callerSignal = options.init?.signal ?? options.signal;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const { signal, cleanup } = createAttemptSignal(timeoutMs, callerSignal);
    let response;
    try {
      response = await fetchImpl(url, { ...baseInit, signal });
    } catch (error) {
      cleanup();
      if (attempt >= maxAttempts || !isRetryableError(error, callerSignal)) {
        throw error;
      }
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
      options.onRetry?.({ attempt, maxAttempts, delayMs, error, url });
      await sleep(delayMs, callerSignal);
      continue;
    }

    if (response.ok || !isRetryableStatus(response.status) || attempt >= maxAttempts) {
      cleanup();
      return response;
    }

    cleanup();
    const retryAfterHeader = (response.status === 429 || response.status === 503)
      ? response.headers?.get?.("retry-after")
      : null;
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, now());
    const delayMs = retryAfterMs !== null
      ? Math.min(maxDelayMs, Math.max(0, retryAfterMs))
      : computeBackoffMs(attempt, baseDelayMs, maxDelayMs);

    await response.body?.cancel?.().catch(() => {});
    options.onRetry?.({ attempt, maxAttempts, delayMs, status: response.status, url });
    await sleep(delayMs, callerSignal);
  }

  throw new Error(`fetchWithRetry exhausted without response for ${url}`);
}

function extractHttpOptions(options = {}) {
  const http = options.http && typeof options.http === "object" ? options.http : {};
  return {
    ...http,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.baseDelayMs !== undefined ? { baseDelayMs: options.baseDelayMs } : {}),
    ...(options.maxDelayMs !== undefined ? { maxDelayMs: options.maxDelayMs } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onRetry !== undefined ? { onRetry: options.onRetry } : {}),
  };
}

/**
 * Pick a single icon for a token by following the request's preferredSets in
 * order, falling back to a free-form search if none of those sets contain a
 * matching name.
 *
 * @param {object} request                      asset-request icon entry
 * @param {string} request.token                 stable token id used by the template (e.g. "phone")
 * @param {string} [request.query]               iconify search query; defaults to the token
 * @param {string} [request.iconSet]             explicit "<prefix>:<name>" override; skips search
 * @param {string[]} [request.preferredSets]     prefix priority list (e.g. ["mdi","tabler","lucide"])
 * @param {object} [options]                     optional HTTP timeout/retry overrides
 * @returns {Promise<{prefix:string,name:string,source:"explicit"|"preferred"|"search"}>}
 */
export async function pickIcon(request, options = {}) {
  if (request.iconSet) {
    const { prefix, name } = parseIconSet(request.iconSet);
    return { prefix, name, source: "explicit" };
  }

  const query = (request.query || request.token || "").trim();
  if (!query) {
    throw new Error(`icon request ${JSON.stringify(request)} has no query/token`);
  }

  const preferred = Array.isArray(request.preferredSets) && request.preferredSets.length > 0
    ? request.preferredSets
    : ["mdi", "tabler", "lucide", "material-symbols", "ph"];

  const preferredResult = await searchIconify(query, preferred, 50, options);
  const fromPreferred = pickFromPreferred(preferredResult, preferred);
  if (fromPreferred) {
    return { ...fromPreferred, source: "preferred" };
  }

  const broadResult = await searchIconify(query, [], 10, options);
  if (broadResult.icons.length === 0) {
    throw new Error(`iconify search returned no results for query "${query}"`);
  }
  const first = parseIconSet(broadResult.icons[0]);
  return { prefix: first.prefix, name: first.name, source: "search" };
}

/**
 * Download an icon's SVG, unrasterised.
 *
 * No `height` is requested. The raw markup is resolution-independent, which is
 * the whole reason to keep it, and asking Iconify for a height bakes a pixel
 * size into a vector file and splits the cache by a number that does not change
 * the geometry.
 *
 * @param {string} prefix    icon set prefix (e.g. "mdi")
 * @param {string} name      icon name within the set
 * @param {object} options   { color, ...httpOptions } — hex, with or without a leading #
 * @returns {Promise<Buffer>} SVG bytes
 */
export async function downloadIconSvg(prefix, name, options = {}) {
  const rawColor = (options.color || "#181818").replace(/^#/, "");
  const url = `${API_ROOT}/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}.svg`
    + `?color=%23${rawColor}`;

  const response = await fetchWithRetry(url, extractHttpOptions(options));
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`iconify GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  const svg = Buffer.from(await response.arrayBuffer());
  if (svg.length === 0) {
    throw new Error(`iconify returned empty body for ${prefix}:${name}`);
  }
  return svg;
}

/** Rasterise SVG bytes already in hand — the fallback path. */
export async function rasterizeSvg(svgBytes, size = 64) {
  return rasterizeSvgWithImageMagick(svgBytes, size);
}

/**
 * Download an SVG from Iconify and rasterize it to a PNG.
 *
 * @param {string} prefix    icon set prefix (e.g. "mdi")
 * @param {string} name      icon name within the set
 * @param {object} options   render and optional HTTP options
 * @param {number} [options.size]   pixel height/width of the output PNG; default 64
 * @param {string} [options.color]  hex color, with or without leading #
 * @returns {Promise<Buffer>} PNG bytes
 */
export async function downloadIconPng(prefix, name, options = {}) {
  const size = options.size ?? 64;
  const rawColor = (options.color || "#181818").replace(/^#/, "");
  const url = `${API_ROOT}/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}.svg`
    + `?color=%23${rawColor}&height=${size * 4}`;

  const response = await fetchWithRetry(url, extractHttpOptions(options));
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`iconify GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  const svg = Buffer.from(await response.arrayBuffer());
  if (svg.length === 0) {
    throw new Error(`iconify returned empty body for ${prefix}:${name}`);
  }
  return rasterizeSvgWithImageMagick(svg, size);
}

/**
 * Convert SVG bytes to a PNG buffer using ImageMagick's `magick` CLI.
 *
 * Reads SVG from stdin (svg:-) and writes PNG to stdout (png:-) so no
 * temporary files are created. The PNG keeps a transparent background and
 * is rendered at the requested pixel size.
 *
 * `-background none` has to come BEFORE the input. It is a setting the SVG
 * delegate reads while rasterising, not an operation applied to the result, and
 * it used to sit after `svg:-` where it did nothing at all. The SVG was
 * therefore rasterised onto white, and a trailing `-transparent white` knocked
 * that background out again — which works for a dark glyph and destroys a light
 * one. An icon requested with `color=#FFFFFF`, for a white glyph inside a
 * coloured badge, came back as a 542-byte image with not one opaque pixel in
 * it, because every pixel of it was white.
 *
 * Ordering the flag correctly removes the white background and the need to
 * strip it, so `-transparent white` is gone rather than moved. Measured on a
 * white square: 542 bytes and 0 opaque pixels before, 809 bytes and 4872 after.
 *
 * Since icons resolve as SVG this path is the fallback, taken only for an SVG
 * outside the reader's subset — but a fallback that silently produces nothing
 * is worse than one that fails.
 */
function rasterizeSvgWithImageMagick(svgBytes, size) {
  return new Promise((resolve, reject) => {
    const args = [
      "-background", "none",
      "svg:-",
      "-alpha", "on",
      "-resize", `${size}x${size}`,
      "-depth", "8",
      "png32:-",
    ];
    let stdout = Buffer.alloc(0);
    let stderr = "";
    let child;
    try {
      child = spawn(MAGICK_BINARY, args);
    } catch (cause) {
      reject(magickMissingError(cause));
      return;
    }
    child.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (cause) => {
      if (cause.code === "ENOENT") {
        reject(magickMissingError(cause));
      } else {
        reject(cause);
      }
    });
    child.on("close", (code) => {
      if (code === 0 && stdout.length > 0) {
        resolve(stdout);
      } else {
        reject(new Error(`ImageMagick ${MAGICK_BINARY} ${args.join(" ")} `
          + `exited with code ${code}. stderr: ${stderr.trim()}`));
      }
    });
    child.stdin.end(svgBytes);
  });
}

function magickMissingError(cause) {
  return new Error(
    `Could not run "${MAGICK_BINARY}" to rasterize Iconify SVGs. `
    + `Install ImageMagick from https://imagemagick.org/script/download.php `
    + `or set MAGICK_BINARY=<path> to the magick binary. Underlying error: ${cause.message}`,
  );
}

async function searchIconify(query, prefixes, limit, options = {}) {
  const url = new URL(`${API_ROOT}/search`);
  url.searchParams.set("query", query);
  url.searchParams.set("limit", String(limit));
  if (prefixes && prefixes.length > 0) {
    url.searchParams.set("prefixes", prefixes.join(","));
  }
  const response = await fetchWithRetry(url, extractHttpOptions(options));
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`iconify search GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  const body = await response.json();
  return {
    icons: Array.isArray(body.icons) ? body.icons : [],
    total: typeof body.total === "number" ? body.total : 0,
  };
}

function pickFromPreferred(searchResult, preferred) {
  for (const wantedPrefix of preferred) {
    for (const entry of searchResult.icons) {
      const parsed = parseIconSet(entry);
      if (parsed.prefix === wantedPrefix) {
        return parsed;
      }
    }
  }
  return null;
}

function parseIconSet(value) {
  if (!value || !value.includes(":")) {
    throw new Error(`iconify icon identifier must look like "prefix:name", got "${value}"`);
  }
  const [prefix, ...rest] = value.split(":");
  const name = rest.join(":");
  if (!prefix || !name) {
    throw new Error(`iconify icon identifier "${value}" is incomplete`);
  }
  return { prefix, name };
}

/**
 * Public string form of an icon identifier, useful for manifests and logs.
 */
export function formatIconRef(prefix, name) {
  return `${prefix}:${name}`;
}
