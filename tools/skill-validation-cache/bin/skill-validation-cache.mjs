#!/usr/bin/env node
/**
 * skill-validation-cache CLI.
 *
 * Subcommands:
 *
 *   lookup --target <coord> --skills <id,id,...> --skill-pack <dir> [--cache <dir>]
 *     Exit code 0 on hit, 1 on miss.
 *     On hit: prints the cached JSON entry to stdout.
 *
 *   store --target <coord> --skills <id,id,...> --skill-pack <dir>
 *         --verdict <pass|halt> [--reason <text>] [--report <path>] [--cache <dir>]
 *     Writes the verdict to cache. The report body is read from the
 *     given file path, or from piped stdin if --report is omitted (a
 *     terminal stdin needs --report). An empty report is a usage error:
 *     the render gate refuses a cached entry with no report body.
 *
 *   key --target <coord> --skills <id,id,...> --skill-pack <dir>
 *     Prints the cache key the other subcommands would compute.
 *
 *   list [--cache <dir>]
 *     Lists every cached entry as one JSON object per line.
 *
 *   delete --key <hex> [--cache <dir>]
 *     Deletes a cache entry by key.
 *
 * Default cache dir: outside the install tree, so a read-only or
 * replaced plugin install never holds verdicts. `--cache <dir>` wins;
 * otherwise GRAPHCOMPOSE_SKILL_CACHE_DIR, then
 * $GRAPHCOMPOSE_CACHE_DIR/skill-validation, then
 * $PLUGIN_DATA (or $CLAUDE_PLUGIN_DATA)/cache/skill-validation, then
 * ~/.cache/graphcompose-flow/skill-validation (see resolveCacheDir).
 *
 * Exit codes: 0 ok (lookup: hit), 1 lookup miss, 2 usage error,
 * 3 any other error (unreadable pack, invalid key, corrupt entry, I/O).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { computeCacheKey } from '../src/hash.mjs';
import {
  lookupEntry,
  storeEntry,
  listEntries,
  deleteEntry,
  resolveCacheDir,
} from '../src/store.mjs';

function cacheDirFrom(opts) {
  if (opts.cache === undefined) return resolveCacheDir(process.env);
  return path.resolve(requireOpt(opts, 'cache'));
}

function parseArgs(argv) {
  const out = { _: [], opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out.opts[key] = true;
      } else {
        out.opts[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function requireOpt(opts, name) {
  if (typeof opts[name] !== 'string' || opts[name] === '') {
    console.error(`error: --${name} <value> is required`);
    process.exit(2);
  }
  return opts[name];
}

function parseSkillList(raw) {
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

async function cmdKey(opts) {
  const targetCoordinate = requireOpt(opts, 'target');
  const skills = parseSkillList(requireOpt(opts, 'skills'));
  const skillPackDir = path.resolve(requireOpt(opts, 'skill-pack'));
  const { key, breakdown } = await computeCacheKey({
    targetCoordinate,
    coveredSkills: skills,
    skillPackDir,
  });
  process.stdout.write(JSON.stringify({ key, breakdown }, null, 2) + '\n');
}

async function cmdLookup(opts) {
  const targetCoordinate = requireOpt(opts, 'target');
  const skills = parseSkillList(requireOpt(opts, 'skills'));
  const skillPackDir = path.resolve(requireOpt(opts, 'skill-pack'));
  const cacheDir = cacheDirFrom(opts);
  const { key } = await computeCacheKey({
    targetCoordinate,
    coveredSkills: skills,
    skillPackDir,
  });
  let entry;
  try {
    entry = await lookupEntry(cacheDir, key);
  } catch (err) {
    throw new Error(`cache entry ${key} is unreadable (${err.message}); remove it with: delete --key ${key}`);
  }
  if (entry == null) {
    process.stderr.write(`cache MISS: ${key}\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ key, entry }, null, 2) + '\n');
  process.stderr.write(`cache HIT: ${key}\n`);
}

async function cmdStore(opts) {
  const targetCoordinate = requireOpt(opts, 'target');
  const skills = parseSkillList(requireOpt(opts, 'skills'));
  const skillPackDir = path.resolve(requireOpt(opts, 'skill-pack'));
  const verdict = requireOpt(opts, 'verdict');
  if (verdict !== 'pass' && verdict !== 'halt') {
    console.error('error: --verdict must be "pass" or "halt"');
    process.exit(2);
  }
  const cacheDir = cacheDirFrom(opts);
  if (opts.reason !== undefined) requireOpt(opts, 'reason');
  if (opts.report === undefined && process.stdin.isTTY) {
    console.error('error: --report <path> is required when stdin is a terminal');
    process.exit(2);
  }
  const reportBody = opts.report !== undefined
    ? await fs.readFile(path.resolve(requireOpt(opts, 'report')), 'utf8')
    : await readStdin();
  // The render gate halts on an entry without a report body, and a HIT is
  // final, so an empty store would block that key until it is deleted.
  if (reportBody.trim() === '') {
    console.error('error: the report is empty; pass --report <path> or pipe the report on stdin');
    process.exit(2);
  }

  const { key, breakdown } = await computeCacheKey({
    targetCoordinate,
    coveredSkills: skills,
    skillPackDir,
  });

  const entry = {
    verdict,
    reason: opts.reason || null,
    targetCoordinate,
    coveredSkills: breakdown.coveredSkills,
    skillPackFiles: breakdown.skillPackFiles,
    verifiedAt: new Date().toISOString(),
    reportBody,
  };
  await storeEntry(cacheDir, key, entry);
  process.stderr.write(`cache STORED: ${key}\n`);
  process.stdout.write(JSON.stringify({ key }, null, 2) + '\n');
}

async function cmdList(opts) {
  const cacheDir = cacheDirFrom(opts);
  const entries = await listEntries(cacheDir);
  for (const e of entries) {
    process.stdout.write(JSON.stringify(e) + '\n');
  }
  process.stderr.write(`${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}\n`);
}

async function cmdDelete(opts) {
  const key = requireOpt(opts, 'key');
  const cacheDir = cacheDirFrom(opts);
  await deleteEntry(cacheDir, key);
  process.stderr.write(`cache DELETED: ${key}\n`);
}

async function main() {
  const { _: positional, opts } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  switch (cmd) {
    case 'key':
      await cmdKey(opts);
      break;
    case 'lookup':
      await cmdLookup(opts);
      break;
    case 'store':
      await cmdStore(opts);
      break;
    case 'list':
      await cmdList(opts);
      break;
    case 'delete':
      await cmdDelete(opts);
      break;
    default:
      console.error('usage: skill-validation-cache <key|lookup|store|list|delete> [options]');
      console.error('       run with no subcommand to see this help');
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  if (process.env.DEBUG) console.error(err?.stack);
  process.exit(3);
});
