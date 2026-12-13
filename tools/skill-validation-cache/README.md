# skill-validation-cache

Content-addressed cache for the verdict of `scripts/validate-skills.mjs`.
The first time the validator runs against a given `(target version,
covered skills, skill pack content)` triple, the result is stored;
every subsequent revision that resolves the same triple gets the
verdict back instantly without re-running fixtures.

## When this saves work

The current `skills/workflows/references/scope-routing.md` contract requires the
validator to run on every revision. In practice the inputs change
rarely:

- Target GraphCompose coordinate is project-pinned in
  `template-project.json.targetGraphComposeVersion` and only flips
  on a deliberate upgrade revision.
- The covered skill list is decided per revision by the architecture
  plan, but small revisions reuse the same skill set as the parent.
- The skill pack content (`skills/versions/<name>/**`) changes
  when the pack itself ships a new version, not on every project
  revision.

Across a typical revision chain (8 revisions on `cv-reference`,
3 on `invoice-reference`), the validator's inputs are byte-identical
on 80-95% of revisions. Those are pure cache hits.

## Cache key

```text
sha256(
  "coord:<targetCoordinate>\n---\n" +
  "skills:<sorted skill IDs joined by ','>\n---\n" +
  "pack:<relPath:contentHash for every .md and .json file under the
         skill pack, at any depth, sorted by POSIX relative path>"
)
```

The walk is recursive: bundle packs keep their allow-list in `api/`,
`routing/` and `claims/`, and a pack whose content lives only there
must still move the key when it changes. Each file is keyed by its
path relative to the pack, so `api/x.json` and `routing/x.json` cannot
stand in for each other. Hidden entries (`.cache/`, `.git/`, dotfiles)
are skipped; a symbolic link is refused, as is a pack that does not
exist or has no `.md`/`.json` file (exit 3).

Three properties of the key:

1. **Skill order does not matter.** The list is sorted before
   hashing — `[tables, layout-primitives]` and
   `[layout-primitives, tables]` hash to the same key.
2. **A single byte change in any pack `.md` or `.json` invalidates
   the verdict.** This is the conservative direction: a docs-only edit
   forces a re-validation, which is correct because the validator
   may need to re-fixture the changed skill.
3. **Files outside the skill pack do not shift the key.** Tooling
   changes, README edits, agent prompt rewrites — all ignored.

## CLI

```bash
# 1. Compute the key (no I/O)
skill-validation-cache key \
  --target io.github.demchaav:graph-compose:1.7.0 \
  --skills layout-primitives,tables,themes-and-colors \
  --skill-pack skills/versions/graphcompose-1.7

# 2. Look it up (exit 0 = hit + JSON entry on stdout; exit 1 = miss)
skill-validation-cache lookup \
  --target io.github.demchaav:graph-compose:1.7.0 \
  --skills layout-primitives,tables,themes-and-colors \
  --skill-pack skills/versions/graphcompose-1.7

# 3. Store after a real validation run (reportBody from a piped stdin or
#    --report <file>; an empty report is refused with exit 2)
cat skill-validation-report.md | skill-validation-cache store \
  --target io.github.demchaav:graph-compose:1.7.0 \
  --skills layout-primitives,tables,themes-and-colors \
  --skill-pack skills/versions/graphcompose-1.7 \
  --verdict pass

# 4. List cache contents
skill-validation-cache list

# 5. Delete one entry by key
skill-validation-cache delete --key 93a6eb13e888...

# 6. Print the cache directory this environment resolves to
skill-validation-cache cache-dir
```

`store` takes the report from `--report <file>` or a piped stdin; a
UTF-16 file with a BOM (what Windows PowerShell 5.1 writes) is decoded,
and an empty report is refused (exit 2). `--expect-key <hex>` makes it
write nothing unless the pack still hashes to that key.

Default cache directory: outside the install tree, so a read-only or
replaced plugin install never holds verdicts. The first that is set
wins (same order as the asset-resolver's icon cache):

1. `--cache <dir>` on the command line;
2. `GRAPHCOMPOSE_SKILL_CACHE_DIR` (used as is);
3. `GRAPHCOMPOSE_CACHE_DIR` → `<dir>/skill-validation`;
4. `PLUGIN_DATA`, then `CLAUDE_PLUGIN_DATA` → `<dir>/cache/skill-validation`;
5. `~/.cache/graphcompose-flow/skill-validation`.

Give the environment variables as absolute paths: a relative one resolves
against the working directory of whoever runs the CLI, which for the
render gate is the harness install.

Keys are the 64-hex sha256 above and nothing else: `lookup`, `store`
and `delete` refuse any other key, so `delete --key ../x` cannot reach
outside the cache. A store writes a uniquely named temp file and
renames it over the entry (replacing one already stored under that
key), removing the temp file if anything fails.

Exit codes: 0 ok (`lookup`: hit), 1 `lookup` miss, 2 usage error,
3 any other error (unreadable pack, invalid key, corrupt entry, I/O).

## Render gate

`scripts/lib/skill-validation-gate.mjs` runs before every render and
fails closed (exit 4): an invalid version, a pack that is not
`skills/versions/graphcompose-<line>` on the project's minor line, a
missing manifest or CLI, a lookup error, a malformed or non-`pass`
entry, or a failed `key`/`store` stops the render. On a clean miss it
validates the pack locally (every JSON parses; a bundle pack's routes
name only declared symbols and claimed constraints), stores a `pass`
whose report says what it rests on, and goes on. With
`GRAPHCOMPOSE_STRICT_SKILL_GATE=1` a miss stops the render instead;
a verdict already in the cache is still replayed (entries do not record
who stored them, so that includes a pass a non-strict render stored).
The gate asks the CLI for the cache directory once (`cache-dir`), uses
it for every call, and names it in its halts. The strict-mode halt
prints the exact `store` command for the missing key, with absolute
paths, that `--cache` and every skill id from
`skills/skill-manifest.json`; only the report file is left to fill in.
A halt on a bad cached entry prints the full key and the `delete`
command, with the same `--cache`, that removes it.

The recursive walk changed the key of every pack with a subfolder or a
`.json` file. A flat pack (`graphcompose-1.6`, `graphcompose-1.7`)
hashes as before, so an entry an older version stored for it matches
again. Older versions kept their cache in
`tools/skill-validation-cache/.cache`, which is no longer read by
default; delete that folder rather than pointing `--cache` at it.

## Skill Validator integration

The recommended sequence inside a `scripts/validate-skills.mjs` run:

1. **Compute the key.** `skill-validation-cache key …` against the
   resolved coordinate + the covered skills list. The render gate
   keys on every skill id in `skills/skill-manifest.json`, so a
   verdict meant for it (strict mode included) must be stored with
   that full list; one keyed on the architecture plan's subset is
   never looked up by the gate.
2. **Look it up.** If exit 0, copy `entry.reportBody` verbatim into
   the revision's `skill-validation-report.md` (the trailing
   `verdict:` line is preserved). DO NOT re-fixture. Hand off to the
   next agent based on the verdict.
3. **On miss, run the full validation.** Then `skill-validation-cache
   store …` with the produced report body and the resolved verdict.

The orchestrator's halt contract is unchanged: a `verdict: halt`
report blocks every downstream agent whether it came from cache or
from a fresh run.

## Cache invalidation

The cache is additive: a key names one pack content, so storing under a
key that already has an entry replaces a verdict for the same content.
A real invalidation surface is:

- **Skill pack version bump.** Any byte change in a `.md` or `.json`
  file under `skills/versions/<name>/` produces a new key.
- **Target coordinate flip.** A revision that upgrades GraphCompose
  picks a new coordinate string → new key.
- **Architecture plan changes the covered skill set.** A revision
  that introduces a new layout primitive adds its skill ID to the
  set → new key.

If a manual purge is ever needed (e.g. a skill .md file's content
was correct but its fixture was secretly broken), use
`skill-validation-cache delete --key <hex>` or just remove the
cache directory.

## CI

The `skill-validation-cache` job in
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs
`npm test` on every push — the smoke test exercises key computation,
miss → store → hit round-trip, recursive pack hashing, key validation,
the cache-directory precedence, atomic stores, sensitivity to target
version, and insensitivity to skill order.
