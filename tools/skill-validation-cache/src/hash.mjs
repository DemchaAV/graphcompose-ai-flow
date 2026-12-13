/**
 * Cache key computation for skill-validation verdicts.
 *
 * The hash key is deterministic over the three inputs that decide
 * whether a previous verdict is still valid:
 *   - the target GraphCompose coordinate (artifactId:version),
 *   - the sorted list of covered skill IDs,
 *   - the content of every .md and .json file anywhere under the
 *     skill pack folder, each keyed by its path relative to the pack.
 *
 * The walk is recursive because most packs keep their allow-list in
 * subfolders (`api/`, `routing/`, `claims/`, `guides/`): a pack whose
 * only content lives there would otherwise hash to the same key
 * whatever it said. Each file contributes `<relPath>:<sha256>`, so two
 * files that share a basename in different folders cannot stand in
 * for each other.
 *
 * Hidden entries (dotfiles, `.cache/`, `.git/`) are not pack content
 * and are skipped. A symbolic link is refused rather than skipped:
 * content the key cannot see must not ride along with a cached verdict.
 *
 * Anything outside those three inputs (e.g. unrelated tooling changes,
 * non-skill-pack docs) must NOT shift the cache key.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const HASH_ALGO = 'sha256';
const HASHED_EXTENSIONS = new Set(['.md', '.json']);

/**
 * Every hashable file under the pack, as POSIX relative paths sorted by
 * code unit (locale-independent, so the order is the same on every machine).
 *
 * @param {string} skillPackDir absolute path to the pack folder
 * @returns {Promise<Array<{ relPath: string, absPath: string }>>}
 */
async function walkSkillPack(skillPackDir) {
  let stat;
  try {
    stat = await fs.stat(skillPackDir);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`skill pack does not exist: ${skillPackDir}`);
    throw err;
  }
  if (!stat.isDirectory()) throw new Error(`skill pack is not a directory: ${skillPackDir}`);

  const files = [];
  const pending = [''];
  while (pending.length > 0) {
    const relDir = pending.pop();
    const entries = await fs.readdir(path.join(skillPackDir, relDir), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`skill pack contains a symbolic link, which the cache key cannot cover: ${relPath}`);
      }
      if (entry.isDirectory()) {
        pending.push(relPath);
      } else if (entry.isFile() && HASHED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push({ relPath, absPath: path.join(skillPackDir, ...relPath.split('/')) });
      }
    }
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  if (files.length === 0) {
    throw new Error(`skill pack has no .md or .json files to hash: ${skillPackDir}`);
  }
  return files;
}

async function fileContentHash(filePath) {
  const buf = await fs.readFile(filePath);
  return createHash(HASH_ALGO).update(buf).digest('hex');
}

/**
 * Compute the cache key.
 *
 * @param {object} input
 * @param {string} input.targetCoordinate
 *   Resolved Maven coordinate, e.g. "io.github.demchaav:graph-compose:1.6.6".
 * @param {string[]} input.coveredSkills
 *   Skill IDs the validation covers. Order does not matter; the key
 *   sorts the array before hashing.
 * @param {string} input.skillPackDir
 *   Absolute path to the skill pack folder (every .md and .json file
 *   under it, at any depth, contributes to the key by path and content).
 * @returns {Promise<{key: string, breakdown: object}>}
 * @throws {Error} when the pack does not exist, is not a directory,
 *   holds a symbolic link, or has no hashable file.
 */
export async function computeCacheKey(input) {
  const { targetCoordinate, coveredSkills, skillPackDir } = input;
  if (!targetCoordinate || typeof targetCoordinate !== 'string') {
    throw new Error('targetCoordinate is required');
  }
  if (!Array.isArray(coveredSkills)) {
    throw new Error('coveredSkills must be an array of skill IDs');
  }
  if (!skillPackDir || typeof skillPackDir !== 'string') {
    throw new Error('skillPackDir is required');
  }

  const sortedSkills = [...coveredSkills].sort();
  const skillPackFiles = await walkSkillPack(skillPackDir);
  const fileHashes = await Promise.all(
    skillPackFiles.map(async (f) => `${f.relPath}:${await fileContentHash(f.absPath)}`),
  );

  const payload = [
    `coord:${targetCoordinate}`,
    `skills:${sortedSkills.join(',')}`,
    `pack:${fileHashes.join('\n')}`,
  ].join('\n---\n');

  const key = createHash(HASH_ALGO).update(payload).digest('hex');

  return {
    key,
    breakdown: {
      targetCoordinate,
      coveredSkills: sortedSkills,
      skillPackFileCount: skillPackFiles.length,
      skillPackFiles: skillPackFiles.map((f) => f.relPath),
    },
  };
}

export const _internal = { walkSkillPack, fileContentHash, HASH_ALGO };
