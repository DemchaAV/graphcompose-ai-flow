#!/usr/bin/env node
/**
 * Smoke test for skill-validation-cache.
 *
 * Runs the CLI through its 5 subcommands against a temp cache dir
 * and asserts the round-trip works. Uses node:assert; no external
 * test runner.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeCacheKey } from '../src/hash.mjs';
import {
  CACHE_KEY_PATTERN,
  deleteEntry,
  listEntries,
  lookupEntry,
  resolveCacheDir,
  storeEntry,
} from '../src/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', 'bin', 'skill-validation-cache.mjs');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SKILL_PACK = path.join(REPO_ROOT, 'skills', 'versions', 'graphcompose-1.6');

const TARGET = 'io.github.demchaav:graph-compose:1.6.6';
const SKILLS = 'layout-primitives,tables,themes-and-colors';
const CACHE_ENV_VARS = [
  'GRAPHCOMPOSE_SKILL_CACHE_DIR',
  'GRAPHCOMPOSE_CACHE_DIR',
  'PLUGIN_DATA',
  'CLAUDE_PLUGIN_DATA',
];

function run(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    input: opts.input,
    env: opts.env ?? { ...process.env, NO_COLOR: '1' },
  });
}

/** Every .md/.json file under dir, at any depth, skipping hidden entries. */
async function countHashable(dir) {
  let n = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) n += await countHashable(p);
    else if (/\.(md|json)$/i.test(entry.name)) n += 1;
  }
  return n;
}

async function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, body);
  }
}

async function keyOf(skillPackDir, target = TARGET) {
  return computeCacheKey({ targetCoordinate: target, coveredSkills: ['tables'], skillPackDir });
}

async function rejects(promise, pattern, message) {
  await assert.rejects(promise, pattern, message);
}

/** Recursive hashing: every pack on disk, nested files, basenames, dotfiles, empties. */
async function hashingChecks(tmpRoot) {
  const versionsDir = path.join(REPO_ROOT, 'skills', 'versions');
  for (const name of (await fs.readdir(versionsDir)).sort()) {
    const pack = path.join(versionsDir, name);
    const expected = await countHashable(pack);
    const { breakdown } = await keyOf(pack);
    assert.equal(breakdown.skillPackFileCount, expected, `${name}: hashed ${breakdown.skillPackFileCount} of ${expected} .md/.json files`);
    assert.ok(breakdown.skillPackFiles.every((f) => !f.includes('\\')), `${name}: relative paths must be POSIX`);
  }
  console.log('smoke: recursive hashing covers every .md/.json in every pack = ok');

  const pack = path.join(tmpRoot, 'pack');
  await writeFiles(pack, {
    'readme.md': '# top\n',
    'api/surface.json': '{"a":1}\n',
    'routing/tasks.json': '{"tasks":[]}\n',
    'notes.txt': 'not pack content\n',
    '.cache/stale.json': '{"x":1}\n',
    '.hidden.md': 'hidden\n',
  });
  const base = await keyOf(pack);
  assert.deepEqual(base.breakdown.skillPackFiles, ['api/surface.json', 'readme.md', 'routing/tasks.json']);

  await fs.writeFile(path.join(pack, 'api', 'surface.json'), '{"a":2}\n');
  assert.notEqual((await keyOf(pack)).key, base.key, 'a nested .json change must flip the key');
  await fs.writeFile(path.join(pack, 'api', 'surface.json'), '{"a":1}\n');
  assert.equal((await keyOf(pack)).key, base.key, 'restoring the content must restore the key');

  await fs.writeFile(path.join(pack, 'notes.txt'), 'changed\n');
  await fs.writeFile(path.join(pack, '.cache', 'stale.json'), '{"x":2}\n');
  await fs.writeFile(path.join(pack, '.hidden.md'), 'changed\n');
  assert.equal((await keyOf(pack)).key, base.key, 'non-pack files and hidden entries must not move the key');
  console.log('smoke: nested change flips key, hidden/other files ignored = ok');

  // The same file in another folder is another pack: a key built from
  // basenames would let routing/x.json stand in for api/x.json.
  const inApi = path.join(tmpRoot, 'in-api');
  const inRouting = path.join(tmpRoot, 'in-routing');
  await writeFiles(inApi, { 'api/x.json': '{}\n' });
  await writeFiles(inRouting, { 'routing/x.json': '{}\n' });
  assert.notEqual((await keyOf(inApi)).key, (await keyOf(inRouting)).key, 'files sharing a basename must not stand in for each other');
  console.log('smoke: basename collision = ok');

  const empty = path.join(tmpRoot, 'empty');
  await writeFiles(empty, { 'notes.txt': 'x', '.hidden.md': 'x' });
  await rejects(keyOf(empty), /no \.md or \.json files/, 'a pack with nothing to hash must be refused');
  await rejects(keyOf(path.join(tmpRoot, 'missing')), /does not exist/, 'a missing pack must be refused');
  await rejects(keyOf(path.join(pack, 'readme.md')), /not a directory/, 'a file is not a pack');
  const cliEmpty = run(['key', '--target', TARGET, '--skills', 'tables', '--skill-pack', empty]);
  assert.equal(cliEmpty.status, 3, `key on an empty pack must exit 3, got ${cliEmpty.status}`);
  console.log('smoke: empty/missing/non-directory pack refused = ok');

  const linked = path.join(tmpRoot, 'linked');
  await writeFiles(linked, { 'readme.md': 'x\n' });
  try {
    await fs.symlink(path.join(pack, 'api'), path.join(linked, 'api'), 'junction');
  } catch (err) {
    console.log(`smoke: symlink check skipped (${err.code})`);
    return;
  }
  await rejects(keyOf(linked), /symbolic link/, 'a symbolic link must be refused, not skipped');
  console.log('smoke: symbolic link refused = ok');
}

/** Keys are 64-hex only; no path built from anything else. */
async function keyValidationChecks(tmpRoot) {
  const cache = path.join(tmpRoot, 'kv', 'cache');
  await fs.mkdir(cache, { recursive: true });
  const victim = path.join(tmpRoot, 'kv', 'victim.json');
  await fs.writeFile(victim, '{"keep":true}\n');

  const del = run(['delete', '--key', '../victim', '--cache', cache]);
  assert.notEqual(del.status, 0, 'delete with a traversal key must fail');
  await fs.access(victim);
  for (const bad of ['../victim', 'ABC', 'a'.repeat(63), `${'a'.repeat(64)}/..`, 'A'.repeat(64)]) {
    await rejects(deleteEntry(cache, bad), /invalid cache key/, `delete must refuse ${bad}`);
    await rejects(lookupEntry(cache, bad), /invalid cache key/, `lookup must refuse ${bad}`);
    await rejects(storeEntry(cache, bad, {}), /invalid cache key/, `store must refuse ${bad}`);
  }
  await fs.access(victim);
  assert.match('f'.repeat(64), CACHE_KEY_PATTERN);
  console.log('smoke: key validation blocks traversal = ok');
}

/** Default cache directory precedence; never inside the install tree. */
async function cacheDirChecks(tmpRoot) {
  const home = path.join(tmpRoot, 'home');
  const all = {
    GRAPHCOMPOSE_SKILL_CACHE_DIR: path.join(tmpRoot, 'own'),
    GRAPHCOMPOSE_CACHE_DIR: path.join(tmpRoot, 'shared'),
    PLUGIN_DATA: path.join(tmpRoot, 'plugin'),
    CLAUDE_PLUGIN_DATA: path.join(tmpRoot, 'claude'),
  };
  assert.equal(resolveCacheDir(all, home), all.GRAPHCOMPOSE_SKILL_CACHE_DIR);
  const { GRAPHCOMPOSE_SKILL_CACHE_DIR: _1, ...noOwn } = all;
  assert.equal(resolveCacheDir(noOwn, home), path.join(all.GRAPHCOMPOSE_CACHE_DIR, 'skill-validation'));
  const { GRAPHCOMPOSE_CACHE_DIR: _2, ...noShared } = noOwn;
  assert.equal(resolveCacheDir(noShared, home), path.join(all.PLUGIN_DATA, 'cache', 'skill-validation'));
  const { PLUGIN_DATA: _3, ...noPlugin } = noShared;
  assert.equal(resolveCacheDir(noPlugin, home), path.join(all.CLAUDE_PLUGIN_DATA, 'cache', 'skill-validation'));
  assert.equal(resolveCacheDir({}, home), path.join(home, '.cache', 'graphcompose-flow', 'skill-validation'));
  assert.equal(resolveCacheDir({ GRAPHCOMPOSE_SKILL_CACHE_DIR: '   ' }, home), path.join(home, '.cache', 'graphcompose-flow', 'skill-validation'), 'blank values do not count');
  assert.equal(resolveCacheDir({}, ''), path.join(tmpdir(), 'graphcompose-flow', 'cache', 'skill-validation'));

  const toolRoot = path.resolve(__dirname, '..');
  const rel = path.relative(toolRoot, resolveCacheDir({}));
  assert.ok(rel.startsWith('..') || path.isAbsolute(rel), `the default cache must not sit in the install tree: ${resolveCacheDir({})}`);

  // The CLI uses it: store with no --cache lands under the env-selected dir.
  const env = { ...process.env, NO_COLOR: '1' };
  for (const name of CACHE_ENV_VARS) delete env[name];
  env.GRAPHCOMPOSE_CACHE_DIR = path.join(tmpRoot, 'cli-shared');
  const stored = run(['store', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK, '--verdict', 'pass'],
    { input: 'report\n', env });
  assert.equal(stored.status, 0, `store without --cache failed: ${stored.stderr}`);
  const { key } = JSON.parse(stored.stdout);
  await fs.access(path.join(tmpRoot, 'cli-shared', 'skill-validation', `${key}.json`));
  await assert.rejects(fs.access(path.join(toolRoot, '.cache', `${key}.json`)), 'nothing may be written into the install tree');
  const bare = run(['list', '--cache'], { env });
  assert.equal(bare.status, 2, '--cache with no value is a usage error');
  const bareReason = run(['store', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--verdict', 'pass', '--reason', '--cache', path.join(tmpRoot, 'unused')], { input: 'r', env });
  assert.equal(bareReason.status, 2, '--reason with no value is a usage error');
  console.log('smoke: cache dir precedence, out of install tree = ok');
}

/** Atomic store: unique temp names, cleanup on failure, retry on transient rename errors. */
async function atomicStoreChecks(tmpRoot) {
  const cache = path.join(tmpRoot, 'atomic');
  const key = 'c'.repeat(64);
  await Promise.all(Array.from({ length: 8 }, (_, i) => storeEntry(cache, key, { verdict: 'pass', i })));
  assert.deepEqual(await fs.readdir(cache), [`${key}.json`], 'concurrent stores leave one entry and no temp file');

  const failing = async () => {
    const err = new Error('disk gone');
    err.code = 'EIO';
    throw err;
  };
  await rejects(storeEntry(cache, 'd'.repeat(64), { verdict: 'pass' }, { renameFn: failing }), /disk gone/);
  assert.deepEqual(await fs.readdir(cache), [`${key}.json`], 'a failed store removes its temp file');

  let calls = 0;
  const flaky = async (from, to) => {
    calls += 1;
    if (calls < 3) {
      const err = new Error('busy');
      err.code = 'EPERM';
      throw err;
    }
    return fs.rename(from, to);
  };
  await storeEntry(cache, 'e'.repeat(64), { verdict: 'pass' }, { renameFn: flaky, retryDelaysMs: [1, 1, 1] });
  assert.equal(calls, 3, 'a transient rename error is retried');
  assert.deepEqual((await fs.readdir(cache)).sort(), [`${key}.json`, `${'e'.repeat(64)}.json`]);

  await fs.writeFile(path.join(cache, `${key}.json.tmp.1.abc`), 'junk');
  await fs.writeFile(path.join(cache, 'not-a-key.json'), '{}');
  assert.deepEqual((await listEntries(cache)).map((e) => e.key), [key, 'e'.repeat(64)], 'list skips non-key files');

  // A corrupt or non-object entry is an error that names the key, not a MISS.
  for (const body of ['{ truncated', 'null', '[1]']) {
    await fs.writeFile(path.join(cache, `${key}.json`), body);
    await rejects(lookupEntry(cache, key), /JSON|not a JSON object/, `lookup must refuse ${body}`);
  }
  const keyed = run(['key', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK]);
  const realKey = JSON.parse(keyed.stdout).key;
  await fs.writeFile(path.join(cache, `${realKey}.json`), 'null');
  const corrupt = run(['lookup', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK, '--cache', cache]);
  assert.equal(corrupt.status, 3, 'a corrupt entry exits 3, not a MISS');
  assert.match(corrupt.stderr, new RegExp(`cache entry ${realKey} is unreadable.*delete --key ${realKey}`));
  console.log('smoke: atomic store (unique temp, cleanup, retry) = ok');
}

// The render gate halts on a cached entry with no report body, and a HIT is
// final, so an empty store would block its key until someone deletes it.
async function emptyReportChecks(tmpRoot) {
  const cacheDir = path.join(tmpRoot, 'empty-report-cache');
  const base = ['store', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--verdict', 'pass', '--cache', cacheDir];
  for (const [label, args, input] of [
    ['empty stdin', base, ''],
    ['whitespace stdin', base, ' \n\t\n'],
    ['empty --report file', [...base, '--report', await writeEmpty(tmpRoot)], undefined],
  ]) {
    const result = run(args, { input });
    assert.equal(result.status, 2, `${label}: store must refuse an empty report (got ${result.status})`);
    assert.match(result.stderr, /the report is empty/, label);
  }
  const lookup = run(['lookup', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--cache', cacheDir]);
  assert.equal(lookup.status, 1, 'a refused store must leave nothing cached');
  console.log('smoke: empty report refused = ok');
}

// Windows PowerShell 5.1 writes `>` and Out-File as UTF-16LE with a BOM.
async function utf16ReportChecks(tmpRoot) {
  const cacheDir = path.join(tmpRoot, 'utf16-cache');
  const base = ['store', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--verdict', 'pass', '--cache', cacheDir];
  const emptyFile = path.join(tmpRoot, 'utf16-empty.md');
  await fs.writeFile(emptyFile, Buffer.from([0xff, 0xfe, 0x0d, 0x00, 0x0a, 0x00]));
  const refused = run([...base, '--report', emptyFile]);
  assert.equal(refused.status, 2, `an empty UTF-16 report must be refused (got ${refused.status})`);

  const body = '# Skill Validation Report\r\n\r\nverdict: pass\r\n';
  for (const [label, bytes] of [
    ['utf16le', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')])],
    ['utf16be', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(body, 'utf16le').swap16()])],
    ['utf8 bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')])],
  ]) {
    const file = path.join(tmpRoot, `report-${label.replace(' ', '-')}.md`);
    await fs.writeFile(file, bytes);
    const stored = run([...base, '--report', file]);
    assert.equal(stored.status, 0, `${label}: ${stored.stderr}`);
    const hit = run(['lookup', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK, '--cache', cacheDir]);
    assert.equal(JSON.parse(hit.stdout).entry.reportBody, body, `${label}: the report must be decoded, not stored as bytes`);
  }
  console.log('smoke: UTF-16 and BOM reports decoded, empty one refused = ok');
}

// The render gate stores with --expect-key: a pack that changed after it was
// checked must not overwrite whatever its new key already holds.
async function expectKeyChecks(tmpRoot) {
  const cacheDir = path.join(tmpRoot, 'expect-key-cache');
  const key = JSON.parse(run(['key', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK]).stdout).key;
  const base = ['store', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--verdict', 'pass', '--cache', cacheDir];
  const wrong = run([...base, '--expect-key', 'f'.repeat(64)], { input: 'report\n' });
  assert.equal(wrong.status, 3, `a stale --expect-key must be refused (got ${wrong.status})`);
  assert.match(wrong.stderr, /nothing was stored/);
  assert.equal(run(['lookup', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK,
    '--cache', cacheDir]).status, 1, 'a refused store must leave nothing cached');
  const right = run([...base, '--expect-key', key], { input: 'report\n' });
  assert.equal(right.status, 0, right.stderr);
  console.log('smoke: store --expect-key refuses a stale key = ok');
}

// The render gate asks the CLI where the cache is and prints that directory
// into every command it shows, so the two must agree.
function cacheDirCommandChecks(tmpRoot) {
  const env = { ...process.env };
  for (const name of CACHE_ENV_VARS) delete env[name];
  env.GRAPHCOMPOSE_SKILL_CACHE_DIR = path.join(tmpRoot, 'resolved-here');
  const where = run(['cache-dir'], { env });
  assert.equal(where.status, 0, where.stderr);
  assert.equal(JSON.parse(where.stdout).cacheDir, path.join(tmpRoot, 'resolved-here'));
  const explicit = run(['cache-dir', '--cache', path.join(tmpRoot, 'flag')], { env });
  assert.equal(JSON.parse(explicit.stdout).cacheDir, path.join(tmpRoot, 'flag'));
  console.log('smoke: cache-dir prints the resolved directory = ok');
}

async function writeEmpty(tmpRoot) {
  const file = path.join(tmpRoot, 'empty-report.md');
  await fs.writeFile(file, '\n');
  return file;
}

async function main() {
  const cacheDir = await fs.mkdtemp(path.join(tmpdir(), 'svc-smoke-'));
  console.log(`smoke: temp cache dir = ${cacheDir}`);

  // 1. key — deterministic computation
  const keyA = run(['key', '--target', TARGET, '--skills', SKILLS, '--skill-pack', SKILL_PACK]);
  assert.equal(keyA.status, 0, `key cmd failed: ${keyA.stderr}`);
  const keyAJson = JSON.parse(keyA.stdout);
  assert.match(keyAJson.key, /^[0-9a-f]{64}$/, 'key must be a 64-char hex sha256');
  console.log(`smoke: key = ${keyAJson.key.slice(0, 16)}...`);

  // 2. lookup BEFORE store — miss, exit 1
  const lookupMiss = run(['lookup', '--target', TARGET, '--skills', SKILLS,
    '--skill-pack', SKILL_PACK, '--cache', cacheDir]);
  assert.equal(lookupMiss.status, 1, `pre-store lookup should miss (exit 1), got ${lookupMiss.status}`);
  console.log('smoke: pre-store lookup = MISS (ok)');

  // 3. store — read reportBody from stdin
  const reportBody = '# Skill Validation Report\n\nall passed\n\nverdict: pass\n';
  const stored = run(['store', '--target', TARGET, '--skills', SKILLS,
    '--skill-pack', SKILL_PACK, '--verdict', 'pass', '--cache', cacheDir],
    { input: reportBody });
  assert.equal(stored.status, 0, `store cmd failed: ${stored.stderr}`);
  const storedJson = JSON.parse(stored.stdout);
  assert.equal(storedJson.key, keyAJson.key, 'store key must match key cmd');
  console.log('smoke: store = ok');

  // 4. lookup AFTER store — hit, exit 0, entry round-tripped
  const lookupHit = run(['lookup', '--target', TARGET, '--skills', SKILLS,
    '--skill-pack', SKILL_PACK, '--cache', cacheDir]);
  assert.equal(lookupHit.status, 0, `post-store lookup should hit (exit 0), got ${lookupHit.status}`);
  const hitJson = JSON.parse(lookupHit.stdout);
  assert.equal(hitJson.entry.verdict, 'pass');
  assert.equal(hitJson.entry.reportBody, reportBody);
  assert.deepEqual(hitJson.entry.coveredSkills.sort(), SKILLS.split(',').sort());
  console.log('smoke: post-store lookup = HIT (ok)');

  // 5. list — finds the one entry
  const list = run(['list', '--cache', cacheDir]);
  assert.equal(list.status, 0);
  const listed = list.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, keyAJson.key);
  console.log('smoke: list = 1 entry (ok)');

  // 6. delete — entry gone, follow-up lookup misses
  const del = run(['delete', '--key', keyAJson.key, '--cache', cacheDir]);
  assert.equal(del.status, 0);
  const lookupAfterDelete = run(['lookup', '--target', TARGET, '--skills', SKILLS,
    '--skill-pack', SKILL_PACK, '--cache', cacheDir]);
  assert.equal(lookupAfterDelete.status, 1, 'post-delete lookup should miss');
  console.log('smoke: delete = ok');

  // 7. key sensitivity — changing target version flips the key
  const keyB = run(['key', '--target', 'io.github.demchaav:graph-compose:1.6.5',
    '--skills', SKILLS, '--skill-pack', SKILL_PACK]);
  const keyBJson = JSON.parse(keyB.stdout);
  assert.notEqual(keyAJson.key, keyBJson.key, 'different target version must yield different key');
  console.log('smoke: key sensitivity (target version) = ok');

  // 8. key sensitivity — different skill order yields SAME key (sorted)
  const keyC = run(['key', '--target', TARGET,
    '--skills', SKILLS.split(',').reverse().join(','),
    '--skill-pack', SKILL_PACK]);
  const keyCJson = JSON.parse(keyC.stdout);
  assert.equal(keyAJson.key, keyCJson.key, 'skill order must not affect key');
  console.log('smoke: key insensitivity (skill order) = ok');

  const tmpRoot = await fs.mkdtemp(path.join(tmpdir(), 'svc-smoke-extra-'));
  try {
    await hashingChecks(tmpRoot);
    await keyValidationChecks(tmpRoot);
    await cacheDirChecks(tmpRoot);
    await atomicStoreChecks(tmpRoot);
    await emptyReportChecks(tmpRoot);
    await utf16ReportChecks(tmpRoot);
    await expectKeyChecks(tmpRoot);
    cacheDirCommandChecks(tmpRoot);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  // cleanup
  await fs.rm(cacheDir, { recursive: true, force: true });
  console.log('smoke: PASS');
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
