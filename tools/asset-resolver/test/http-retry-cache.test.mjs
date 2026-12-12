#!/usr/bin/env node
/**
 * Unit tests for:
 *   1. tools/asset-resolver/src/iconify.mjs — per-attempt AbortSignal.timeout,
 *      bounded exponential backoff retries on network/timeout/429/5xx,
 *      bounded Retry-After support, and fail-fast on non-429 4xx.
 *   2. tools/asset-resolver/src/icon-cache.mjs — dynamic cache root relocation
 *      (GRAPHCOMPOSE_CACHE_DIR > PLUGIN_DATA > CLAUDE_PLUGIN_DATA > ~/.cache),
 *      preserved _internal exports, unique temp filenames, Windows EPERM/EBUSY
 *      rename retries, and temp cleanup on failure.
 *
 * Uses Node built-ins only (zero npm dependencies), runs completely offline,
 * and never touches the real ~/.cache/graphcompose-flow directory.
 */

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HTTP_BASE_DELAY_MS,
  DEFAULT_HTTP_MAX_ATTEMPTS,
  DEFAULT_HTTP_MAX_DELAY_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  downloadIconPng,
  downloadIconSvg,
  fetchWithRetry,
  parseRetryAfterMs,
  pickIcon,
} from "../src/iconify.mjs";
import {
  _internal,
  cachedDownloadIconPng,
  cachedDownloadIconSvg,
  resolveCacheRoot,
  statsForCacheRoot,
} from "../src/icon-cache.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_CACHE_DIR = path.resolve(TEST_DIR, "..", ".cache");

function isInsideDir(candidate, parent) {
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Simulate an in-flight HTTP socket that stays open until `signal` aborts.
 *
 * `AbortSignal.timeout()` uses an unref'd internal timer, so a bare Promise
 * waiting only on `signal` holds no ref'd event-loop handle — on Node 20's
 * `node:test`, the event loop exits early with ERR_TEST_FAILURE before the
 * timeout fires. Holding a ref'd guard timer (cleared immediately on abort)
 * mirrors an open socket and also prevents hanging if a signal never fires.
 */
function waitForAbort(signal, guardMs = 5000) {
  if (!signal) {
    return Promise.reject(new Error("expected AbortSignal"));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((_resolve, reject) => {
    const onAbort = () => {
      clearTimeout(keepAlive);
      reject(signal.reason);
    };
    const keepAlive = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`expected signal to abort within ${guardMs}ms`));
    }, guardMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// --- iconify: fetchWithRetry -------------------------------------------------

test("fetchWithRetry attaches a fresh AbortSignal per attempt and retries 5xx with exponential backoff", async () => {
  const signals = [];
  const sleeps = [];
  const cancelledBodies = [];

  const statuses = [503, 502, 200];
  let attempt = 0;
  const fetchImpl = async (_url, init) => {
    signals.push(init?.signal);
    const status = statuses[attempt];
    attempt += 1;
    if (status !== 200) {
      return {
        ok: false,
        status,
        statusText: status === 503 ? "Service Unavailable" : "Bad Gateway",
        headers: new Headers(),
        body: {
          cancel: async () => {
            cancelledBodies.push(status);
          },
        },
      };
    }
    return new Response("ok-body", { status: 200 });
  };

  const res = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    fetchImpl,
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 500,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok-body");
  assert.equal(signals.length, 3);
  for (const sig of signals) {
    assert.ok(sig instanceof AbortSignal, "each attempt must receive an AbortSignal");
  }
  assert.notEqual(signals[0], signals[1], "attempt 2 must receive a fresh AbortSignal");
  assert.notEqual(signals[1], signals[2], "attempt 3 must receive a fresh AbortSignal");
  assert.deepEqual(sleeps, [100, 200], "backoff must double each attempt");
  assert.deepEqual(cancelledBodies, [503, 502], "retried responses must cancel unused bodies");
});

test("fetchWithRetry caps exponential backoff at maxDelayMs and does not sleep after final attempt", async () => {
  const sleeps = [];
  let calls = 0;

  const res = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    maxAttempts: 4,
    baseDelayMs: 200,
    maxDelayMs: 350,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      return new Response("down", { status: 500, statusText: "Internal Server Error" });
    },
  });

  assert.equal(calls, 4);
  assert.equal(res.status, 500);
  assert.deepEqual(sleeps, [200, 350, 350]);
});

test("fetchWithRetry fails fast on non-429 4xx responses without retrying", async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    let calls = 0;
    const sleeps = [];
    const res = await fetchWithRetry("https://api.iconify.design/mdi/missing.svg", {
      maxAttempts: 3,
      baseDelayMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls += 1;
        return new Response("client error", { status, statusText: "Client Error" });
      },
    });

    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
    assert.equal(sleeps.length, 0, `HTTP ${status} must not sleep`);
    assert.equal(res.status, status);
  }
});

test("fetchWithRetry honors bounded Retry-After on HTTP 429 (seconds, HTTP-date, zero, cap, invalid)", async () => {
  const fixedNow = Date.parse("2026-06-01T12:00:00.000Z");

  assert.equal(parseRetryAfterMs("2", fixedNow), 2000);
  assert.equal(parseRetryAfterMs("0", fixedNow), 0);
  assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 12:00:03 GMT", fixedNow), 3000);
  assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 11:59:55 GMT", fixedNow), 0);
  assert.equal(parseRetryAfterMs("-5", fixedNow), null);
  assert.equal(parseRetryAfterMs("not-a-date", fixedNow), null);
  assert.equal(parseRetryAfterMs("9".repeat(310), fixedNow), null);
  assert.equal(parseRetryAfterMs("", fixedNow), null);
  assert.equal(parseRetryAfterMs(null, fixedNow), null);

  const sleeps = [];
  const responses = [
    new Response("rate limited", { status: 429, headers: { "Retry-After": "2" } }),
    new Response("rate limited", { status: 429, headers: { "Retry-After": "120" } }),
    new Response("rate limited", { status: 429, headers: { "Retry-After": "Mon, 01 Jun 2026 12:00:01 GMT" } }),
    new Response("rate limited", { status: 429, headers: { "Retry-After": "0" } }),
    new Response("rate limited", { status: 429, headers: { "Retry-After": "bogus" } }),
    new Response("ok", { status: 200 }),
  ];
  let idx = 0;

  const res = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    maxAttempts: 6,
    baseDelayMs: 100,
    maxDelayMs: 5000,
    now: () => fixedNow,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async () => {
      const next = responses[idx];
      idx += 1;
      return next;
    },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(
    sleeps,
    [
      2000, // Retry-After: 2
      5000, // Retry-After: 120 capped to maxDelayMs
      1000, // HTTP-date 1s after fixedNow
      0, // Retry-After: 0 honored without replacing by baseDelayMs
      1600, // bogus Retry-After falls back to backoff: 100 * 2^(5-1) = 1600
    ],
  );
});

test("fetchWithRetry retries network errors and real AbortSignal.timeout expirations", async () => {
  // 1. Network error recovers on retry
  let netCalls = 0;
  const netSleeps = [];
  const netRes = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    maxAttempts: 3,
    baseDelayMs: 25,
    sleep: async (ms) => {
      netSleeps.push(ms);
    },
    fetchImpl: async () => {
      netCalls += 1;
      if (netCalls === 1) {
        throw new TypeError("fetch failed: ECONNRESET");
      }
      return new Response("recovered", { status: 200 });
    },
  });
  assert.equal(netCalls, 2);
  assert.deepEqual(netSleeps, [25]);
  assert.equal(await netRes.text(), "recovered");

  // 2. Real AbortSignal.timeout triggers TimeoutError and retries with a fresh signal
  let timeoutCalls = 0;
  const timeoutSleeps = [];
  const timeoutRetryErrors = [];
  const timeoutRes = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    timeoutMs: 25,
    maxAttempts: 3,
    baseDelayMs: 0,
    onRetry: (info) => {
      timeoutRetryErrors.push(info.error?.name);
    },
    sleep: async (ms) => {
      timeoutSleeps.push(ms);
    },
    fetchImpl: async (_url, init) => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) {
        return waitForAbort(init.signal);
      }
      assert.equal(init.signal.aborted, false, "retry attempt must get an unaborted signal");
      return new Response("after-timeout", { status: 200 });
    },
  });
  assert.equal(timeoutCalls, 2);
  assert.deepEqual(timeoutSleeps, [0]);
  assert.deepEqual(timeoutRetryErrors, ["TimeoutError"]);
  assert.equal(await timeoutRes.text(), "after-timeout");

  // 3. Exhausted timeouts rethrow TimeoutError with no trailing sleep
  let exhaustedCalls = 0;
  const exhaustedSleeps = [];
  await assert.rejects(
    () =>
      fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
        timeoutMs: 15,
        maxAttempts: 2,
        baseDelayMs: 5,
        sleep: async (ms) => {
          exhaustedSleeps.push(ms);
        },
        fetchImpl: async (_url, init) => {
          exhaustedCalls += 1;
          return waitForAbort(init.signal);
        },
      }),
    (err) => err?.name === "TimeoutError",
  );
  assert.equal(exhaustedCalls, 2);
  assert.deepEqual(exhaustedSleeps, [5]);
});

test("fetchWithRetry stops immediately when caller signal is aborted", async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error("caller-cancelled"));
  let calls = 0;

  await assert.rejects(
    () =>
      fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
        signal: preAborted.signal,
        fetchImpl: async () => {
          calls += 1;
          return new Response("ok", { status: 200 });
        },
      }),
    /caller-cancelled/,
  );
  assert.equal(calls, 0);

  const midController = new AbortController();
  let midCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
        signal: midController.signal,
        maxAttempts: 3,
        baseDelayMs: 0,
        fetchImpl: async (_url, init) => {
          midCalls += 1;
          midController.abort(new Error("mid-cancel"));
          throw init.signal.reason;
        },
      }),
    /mid-cancel/,
  );
  assert.equal(midCalls, 1, "caller cancellation must not retry");

  // Caller aborting during default backoff sleep rejects immediately without waiting for timer
  const sleepController = new AbortController();
  let sleepAbortCalls = 0;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
        signal: sleepController.signal,
        maxAttempts: 3,
        baseDelayMs: 5000,
        fetchImpl: async () => {
          sleepAbortCalls += 1;
          setTimeout(() => sleepController.abort(new Error("abort-during-backoff")), 15);
          return new Response("unavailable", { status: 503 });
        },
      }),
    /abort-during-backoff/,
  );
  assert.equal(sleepAbortCalls, 1);
  assert.ok(Date.now() - startedAt < 2000, "backoff sleep must abort promptly on callerSignal");

  // ERR_INVALID_URL (direct or wrapped in error.cause from undici) fails fast without retrying
  let invalidUrlCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry("not-a-valid-url", {
        maxAttempts: 3,
        baseDelayMs: 0,
        fetchImpl: async () => {
          invalidUrlCalls += 1;
          const cause = Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" });
          throw new TypeError("Failed to parse URL", { cause });
        },
      }),
    /Failed to parse URL/,
  );
  assert.equal(invalidUrlCalls, 1, "ERR_INVALID_URL must not be retried");
});

test("fetchWithRetry reads env overrides and validates explicit numeric options", async () => {
  assert.equal(DEFAULT_HTTP_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_HTTP_MAX_ATTEMPTS, 3);
  assert.equal(DEFAULT_HTTP_BASE_DELAY_MS, 250);
  assert.equal(DEFAULT_HTTP_MAX_DELAY_MS, 5_000);

  let envCalls = 0;
  const envSleeps = [];
  const res = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    env: {
      GRAPHCOMPOSE_HTTP_MAX_ATTEMPTS: "2",
      GRAPHCOMPOSE_HTTP_BASE_DELAY_MS: "15",
      GRAPHCOMPOSE_HTTP_MAX_DELAY_MS: "30",
      GRAPHCOMPOSE_HTTP_TIMEOUT_MS: "5000",
    },
    sleep: async (ms) => {
      envSleeps.push(ms);
    },
    fetchImpl: async () => {
      envCalls += 1;
      return new Response("unavailable", { status: 503 });
    },
  });
  assert.equal(res.status, 503);
  assert.equal(envCalls, 2);
  assert.deepEqual(envSleeps, [15]);

  // Malformed env values (non-numeric, negative, fractional, > 32-bit timer max) fall back cleanly
  let fallbackCalls = 0;
  const fallbackRes = await fetchWithRetry("https://api.iconify.design/mdi/phone.svg", {
    env: {
      GRAPHCOMPOSE_HTTP_MAX_ATTEMPTS: "not-a-number",
      GRAPHCOMPOSE_HTTP_TIMEOUT_MS: "1.5",
      GRAPHCOMPOSE_HTTP_BASE_DELAY_MS: "2147483648",
    },
    sleep: async () => {},
    fetchImpl: async () => {
      fallbackCalls += 1;
      return new Response("unavailable", { status: 503 });
    },
  });
  assert.equal(fallbackRes.status, 503);
  assert.equal(fallbackCalls, DEFAULT_HTTP_MAX_ATTEMPTS);

  // Explicit invalid options reject with RangeError
  await assert.rejects(
    () => fetchWithRetry("https://api.iconify.design/mdi/phone.svg", { timeoutMs: 0 }),
    RangeError,
  );
  await assert.rejects(
    () => fetchWithRetry("https://api.iconify.design/mdi/phone.svg", { timeoutMs: 1.5 }),
    RangeError,
  );
  await assert.rejects(
    () => fetchWithRetry("https://api.iconify.design/mdi/phone.svg", { timeoutMs: 2_147_483_648 }),
    RangeError,
  );
  await assert.rejects(
    () => fetchWithRetry("https://api.iconify.design/mdi/phone.svg", { maxAttempts: 1.5 }),
    RangeError,
  );
  await assert.rejects(
    () => fetchWithRetry("https://api.iconify.design/mdi/phone.svg", { baseDelayMs: -1 }),
    RangeError,
  );
});

test("downloadIconSvg, downloadIconPng, and pickIcon route all requests through fetchWithRetry", async () => {
  const sampleSvg = '<svg viewBox="0 0 24 24"><path d="M0 0L1 1"/></svg>';

  // downloadIconSvg retries 503 then succeeds
  let svgCalls = 0;
  const svgBytes = await downloadIconSvg("mdi", "phone", {
    color: "#112233",
    baseDelayMs: 0,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      svgCalls += 1;
      assert.ok(init?.signal instanceof AbortSignal);
      assert.match(String(url), /\/mdi\/phone\.svg\?color=%23112233$/);
      if (svgCalls === 1) {
        return new Response("busy", { status: 503, statusText: "Service Unavailable" });
      }
      return new Response(sampleSvg, { status: 200 });
    },
  });
  assert.equal(svgCalls, 2);
  assert.equal(svgBytes.toString("utf8"), sampleSvg);

  // downloadIconSvg fails fast on 404
  let svg404Calls = 0;
  await assert.rejects(
    () =>
      downloadIconSvg("mdi", "nope", {
        baseDelayMs: 0,
        sleep: async () => {},
        fetchImpl: async () => {
          svg404Calls += 1;
          return new Response("not found", { status: 404, statusText: "Not Found" });
        },
      }),
    /404 Not Found/,
  );
  assert.equal(svg404Calls, 1);

  // downloadIconPng retries 502 then fails fast on 404 (no ImageMagick needed)
  let pngCalls = 0;
  await assert.rejects(
    () =>
      downloadIconPng("mdi", "phone", {
        size: 32,
        baseDelayMs: 0,
        sleep: async () => {},
        fetchImpl: async (url, init) => {
          pngCalls += 1;
          assert.ok(init?.signal instanceof AbortSignal);
          assert.match(String(url), /height=128/);
          if (pngCalls === 1) {
            return new Response("bad gateway", { status: 502, statusText: "Bad Gateway" });
          }
          return new Response("not found", { status: 404, statusText: "Not Found" });
        },
      }),
    /404 Not Found/,
  );
  assert.equal(pngCalls, 2);

  // pickIcon retries 429 on /search and picks preferred set
  let searchCalls = 0;
  const picked = await pickIcon(
    { token: "phone", preferredSets: ["mdi", "tabler"] },
    {
      baseDelayMs: 0,
      sleep: async () => {},
      fetchImpl: async (url, init) => {
        searchCalls += 1;
        assert.ok(init?.signal instanceof AbortSignal);
        assert.match(String(url), /\/search\?/);
        if (searchCalls === 1) {
          return new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });
        }
        return new Response(JSON.stringify({ icons: ["tabler:phone", "mdi:phone"], total: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );
  assert.equal(searchCalls, 2);
  assert.deepEqual(picked, { prefix: "mdi", name: "phone", source: "preferred" });

  // pickIcon fails fast on 400
  let badSearchCalls = 0;
  await assert.rejects(
    () =>
      pickIcon(
        { token: "phone" },
        {
          baseDelayMs: 0,
          sleep: async () => {},
          fetchImpl: async () => {
            badSearchCalls += 1;
            return new Response("bad request", { status: 400, statusText: "Bad Request" });
          },
        },
      ),
    /400 Bad Request/,
  );
  assert.equal(badSearchCalls, 1);
});

// --- icon-cache: relocation and atomic writes --------------------------------

test("resolveCacheRoot enforces GRAPHCOMPOSE_CACHE_DIR > PLUGIN_DATA > CLAUDE_PLUGIN_DATA > homedir", () => {
  const fakeHome = path.join(os.tmpdir(), "fake-home-gc");

  // 1. GRAPHCOMPOSE_CACHE_DIR wins over everything and trims whitespace
  assert.equal(
    resolveCacheRoot(
      {
        GRAPHCOMPOSE_CACHE_DIR: "  /custom/cache  ",
        PLUGIN_DATA: "/plugin/data",
        CLAUDE_PLUGIN_DATA: "/claude/data",
      },
      fakeHome,
    ),
    path.join("/custom/cache", "icons"),
  );

  // 2. PLUGIN_DATA wins when GRAPHCOMPOSE_CACHE_DIR is blank/whitespace
  assert.equal(
    resolveCacheRoot(
      {
        GRAPHCOMPOSE_CACHE_DIR: "   ",
        PLUGIN_DATA: "  /plugin/data  ",
        CLAUDE_PLUGIN_DATA: "/claude/data",
      },
      fakeHome,
    ),
    path.join("/plugin/data", "cache", "icons"),
  );

  // 3. CLAUDE_PLUGIN_DATA wins when GRAPHCOMPOSE_CACHE_DIR and PLUGIN_DATA are absent/blank
  assert.equal(
    resolveCacheRoot(
      {
        GRAPHCOMPOSE_CACHE_DIR: "",
        PLUGIN_DATA: " \t ",
        CLAUDE_PLUGIN_DATA: " /claude/data ",
      },
      fakeHome,
    ),
    path.join("/claude/data", "cache", "icons"),
  );

  // 4. Fallback uses homedir/.cache/graphcompose-flow/icons
  assert.equal(
    resolveCacheRoot({}, fakeHome),
    path.join(fakeHome, ".cache", "graphcompose-flow", "icons"),
  );

  // 4b. Empty homedir falls back to os.tmpdir()
  assert.equal(
    resolveCacheRoot({}, ""),
    path.join(os.tmpdir(), "graphcompose-flow", "cache", "icons"),
  );

  // 5. Neither resolveCacheRoot nor _internal.DEFAULT_CACHE_ROOT ever points inside tools/asset-resolver/.cache
  assert.equal(isInsideDir(resolveCacheRoot({}, fakeHome), TOOL_CACHE_DIR), false);
  assert.equal(isInsideDir(_internal.DEFAULT_CACHE_ROOT, TOOL_CACHE_DIR), false);

  // 6. Preserved _internal contract
  for (const key of ["hashIcon", "hashIconSvg", "DEFAULT_CACHE_ROOT", "HASH_ALGO", "readCacheEntry", "writeCacheEntry"]) {
    assert.ok(Object.hasOwn(_internal, key), `_internal must preserve "${key}"`);
  }
});

test("cachedDownloadIconSvg, cachedDownloadIconPng, and statsForCacheRoot resolve cache root dynamically at call time", async () => {
  const tempBase = await makeTempDir("gc-cache-dyn-");
  const prevCacheDir = process.env.GRAPHCOMPOSE_CACHE_DIR;
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevClaudeData = process.env.CLAUDE_PLUGIN_DATA;
  const toolCacheExistedBefore = await fs
    .access(TOOL_CACHE_DIR)
    .then(() => true)
    .catch(() => false);

  try {
    // Dynamic resolution via process.env AFTER module import
    const envDirA = path.join(tempBase, "env-a");
    process.env.GRAPHCOMPOSE_CACHE_DIR = envDirA;
    delete process.env.PLUGIN_DATA;
    delete process.env.CLAUDE_PLUGIN_DATA;

    assert.equal(_internal.DEFAULT_CACHE_ROOT, path.join(envDirA, "icons"));

    let svgDownloadCount = 0;
    const svgSample = Buffer.from('<svg viewBox="0 0 24 24"><path d="M0 0L2 2"/></svg>');
    const firstSvg = await cachedDownloadIconSvg(
      "mdi",
      "phone",
      { color: "#181818" },
      {
        download: async () => {
          svgDownloadCount += 1;
          return svgSample;
        },
      },
    );
    assert.equal(firstSvg.source, "iconify");
    assert.equal(svgDownloadCount, 1);

    const secondSvg = await cachedDownloadIconSvg(
      "mdi",
      "phone",
      { color: "#181818" },
      {
        download: async () => {
          svgDownloadCount += 1;
          return svgSample;
        },
      },
    );
    assert.equal(secondSvg.source, "cache");
    assert.equal(svgDownloadCount, 1);

    const statsA = await statsForCacheRoot();
    assert.equal(statsA.entries, 1);
    assert.equal(statsA.svg, 1);
    assert.equal(statsA.png, 0);

    // Switch env dynamically to PLUGIN_DATA — new cache root is isolated and empty
    const pluginDataDir = path.join(tempBase, "plugin-data");
    delete process.env.GRAPHCOMPOSE_CACHE_DIR;
    process.env.PLUGIN_DATA = pluginDataDir;

    assert.equal(_internal.DEFAULT_CACHE_ROOT, path.join(pluginDataDir, "cache", "icons"));
    const statsPluginEmpty = await statsForCacheRoot();
    assert.equal(statsPluginEmpty.entries, 0);

    let pngDownloadCount = 0;
    const pngSample = Buffer.from("FAKE-PNG-PAYLOAD");
    const firstPng = await cachedDownloadIconPng(
      "mdi",
      "phone",
      { size: 64, color: "#181818" },
      {
        download: async () => {
          pngDownloadCount += 1;
          return pngSample;
        },
      },
    );
    assert.equal(firstPng.source, "iconify");
    assert.equal(pngDownloadCount, 1);

    const expectedPngPath = path.join(pluginDataDir, "cache", "icons", `${firstPng.hash}.png`);
    assert.deepEqual(await fs.readFile(expectedPngPath), pngSample);

    const statsPluginPopulated = await statsForCacheRoot();
    assert.equal(statsPluginPopulated.entries, 1);
    assert.equal(statsPluginPopulated.png, 1);

    // Verify nothing written by this test landed inside tools/asset-resolver/.cache
    if (!toolCacheExistedBefore) {
      const toolCacheExistsAfter = await fs
        .access(TOOL_CACHE_DIR)
        .then(() => true)
        .catch(() => false);
      assert.equal(toolCacheExistsAfter, false, "tests must not create tools/asset-resolver/.cache");
    } else {
      for (const rel of [`icons/${firstSvg.hash}.svg`, `icons/${firstPng.hash}.png`]) {
        const leaked = await fs
          .access(path.join(TOOL_CACHE_DIR, rel))
          .then(() => true)
          .catch(() => false);
        assert.equal(leaked, false, `test entry ${rel} must not be written under tools/asset-resolver/.cache`);
      }
    }
  } finally {
    if (prevCacheDir === undefined) delete process.env.GRAPHCOMPOSE_CACHE_DIR;
    else process.env.GRAPHCOMPOSE_CACHE_DIR = prevCacheDir;

    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;

    if (prevClaudeData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prevClaudeData;

    await fs.rm(tempBase, { recursive: true, force: true });
  }
});

test("atomic cache writes use unique temp filenames for concurrent writes and leave no .tmp files", async () => {
  const cacheRoot = await makeTempDir("gc-cache-concurrent-");
  try {
    const hash = _internal.hashIconSvg("mdi", "star", { color: "#000000" });
    const seenTmpNames = new Set();

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        _internal.writeSvgCacheEntry(cacheRoot, hash, Buffer.from(`<svg id="${idx}"/>`), {
          writeFileFn: async (tmpPath, data) => {
            seenTmpNames.add(path.basename(tmpPath));
            await fs.writeFile(tmpPath, data);
          },
        }),
      ),
    );

    assert.equal(seenTmpNames.size, 8, "every concurrent write must use a distinct temp filename");
    const files = await fs.readdir(cacheRoot);
    assert.deepEqual(files, [`${hash}.svg`]);
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true });
  }
});

test("atomic cache writes retry transient Windows EPERM/EBUSY renames and clean up temp files on failure", async () => {
  const cacheRoot = await makeTempDir("gc-cache-atomic-");
  try {
    const hash = _internal.hashIcon("mdi", "home", { size: 64, color: "#181818" });

    // 1. Transient EPERM then EBUSY then success
    let renameAttempts = 0;
    const sleeps = [];
    await _internal.writeCacheEntry(cacheRoot, hash, Buffer.from("PNG-V1"), {
      retryDelaysMs: [5, 10, 20],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      renameFn: async (from, to) => {
        renameAttempts += 1;
        if (renameAttempts === 1) {
          const err = new Error("busy");
          err.code = "EPERM";
          throw err;
        }
        if (renameAttempts === 2) {
          const err = new Error("locked");
          err.code = "EBUSY";
          throw err;
        }
        return fs.rename(from, to);
      },
    });
    assert.equal(renameAttempts, 3);
    assert.deepEqual(sleeps, [5, 10]);
    assert.equal((await _internal.readCacheEntry(cacheRoot, hash)).toString(), "PNG-V1");
    assert.equal((await fs.readdir(cacheRoot)).filter((n) => n.includes(".tmp.")).length, 0);

    // 2. Exhausted EBUSY retries clean up temp file and leave previous entry intact
    let exhaustedRenames = 0;
    await assert.rejects(
      () =>
        _internal.writeCacheEntry(cacheRoot, hash, Buffer.from("PNG-V2-PARTIAL"), {
          retryDelaysMs: [1, 2],
          sleep: async () => {},
          renameFn: async () => {
            exhaustedRenames += 1;
            const err = new Error("still locked");
            err.code = "EBUSY";
            throw err;
          },
        }),
      /still locked/,
    );
    assert.equal(exhaustedRenames, 3, "1 initial attempt + 2 retries");
    assert.equal((await _internal.readCacheEntry(cacheRoot, hash)).toString(), "PNG-V1", "existing file stays intact");
    assert.equal((await fs.readdir(cacheRoot)).filter((n) => n.includes(".tmp.")).length, 0, "temp file cleaned up");

    // 3. Non-transient rename error fails immediately without retrying and cleans up temp file
    let nonTransientAttempts = 0;
    const nonTransientSleeps = [];
    await assert.rejects(
      () =>
        _internal.writeSvgCacheEntry(cacheRoot, hash, Buffer.from("<svg/>"), {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            nonTransientSleeps.push(ms);
          },
          renameFn: async () => {
            nonTransientAttempts += 1;
            const err = new Error("read-only filesystem");
            err.code = "EROFS";
            throw err;
          },
        }),
      /read-only filesystem/,
    );
    assert.equal(nonTransientAttempts, 1, "non-transient errors must not retry");
    assert.equal(nonTransientSleeps.length, 0);
    assert.equal((await fs.readdir(cacheRoot)).filter((n) => n.includes(".tmp.")).length, 0, "temp file cleaned up");

    // 4. writeFile error cleans up partial temp file
    await assert.rejects(
      () =>
        _internal.writeSvgCacheEntry(cacheRoot, hash, Buffer.from("<svg/>"), {
          writeFileFn: async (tmpPath) => {
            await fs.writeFile(tmpPath, "PARTIAL");
            const err = new Error("disk full");
            err.code = "ENOSPC";
            throw err;
          },
        }),
      /disk full/,
    );
    assert.equal((await fs.readdir(cacheRoot)).filter((n) => n.includes(".tmp.")).length, 0, "partial temp file cleaned up");
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true });
  }
});
