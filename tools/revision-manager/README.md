# @graphcompose-ai-flow/revision-manager

`graphcompose-flow` is the file-based revision manager for **GraphCompose AI Template Flow** template projects. It owns the `template-project.json` and per-revision metadata layout used by `examples/<project>/` and provides the verbs needed to author, approve, undo, revert, and inspect those revisions on disk. It deliberately does **not** render PDFs, call any LLM, or talk to git — those concerns belong to other phases of the flow.

The on-disk `revision.json` shape is pinned by
[`schemas/revision.schema.json`](../../schemas/revision.schema.json)
(JSON Schema 2020-12). The schema is enforced in CI by the
`schema-validation` job and covers all six lifecycle states
(`DRAFT`, `APPROVED`, `REJECTED`, `SUPERSEDED`, `FAILED`, `REVERTED`)
plus their state-specific fields (`approvedAt`, `supersededAt`/`supersededBy`,
`failure`, and the orchestrator-written `scope` marker).

## Install

```bash
cd tools/revision-manager
npm install
npm run build
```

The compiled CLI lives at `dist/cli.js`; the bin shim at `bin/graphcompose-flow.mjs` is what you invoke (or what `npm link` exposes as `graphcompose-flow`).

During development you can run the entry from source:

```bash
npm run dev -- status --project ../../examples/invoice-reference
```

## Usage

Every command except `init` accepts `--project <path>` to point at a project folder (defaults to the current working directory).

| Command | Args / Options | What it does |
| --- | --- | --- |
| `init <projectName>` | `<projectName>` | Creates `<projectName>/template-project.json`, `reference/`, and `revisions/`. Refuses to overwrite an existing project. |
| `status` | `--project <path>` | Prints project metadata plus the newest revision's id and status. |
| `new-revision "<message>"` | `--base <revisionId>` | Creates the next `revision-NNN/` as DRAFT, carrying the parent's sources forward (skipping render, review, and handoff artifacts). Validates `--base` format (`revision-NNN`) and existence. Parent defaults to the current draft, then the current approved, else `null`. |
| `approve [revisionId]` | defaults to current draft | Marks a DRAFT revision APPROVED (`DRAFT -> APPROVED` only). Any other APPROVED revision is moved to SUPERSEDED with matching `supersededAt`/`supersededBy` so a project has at most one APPROVED at a time. |
| `reject [revisionId]` | defaults to current draft | Marks a DRAFT revision REJECTED (`DRAFT -> REJECTED` only) and clears `currentDraftRevisionId` if it matched. Refuses to reject APPROVED or terminal revisions. |
| `fail [revisionId]` | `--reason <text>` | Marks a DRAFT revision FAILED (`DRAFT -> FAILED` only; compile/render/validation breakage). Artifacts are preserved on disk. Refuses to fail APPROVED or terminal revisions -- use `undo` or `revert-approved` for rollback. The optional reason is appended to the revision's `userRequest`. |
| `undo` | none | Validates the current draft is DRAFT, creates a new DRAFT carrying the parent's source files forward (skipping render, review, and handoff artifacts), writes a fresh `user-request.md`, resets `pendingArtifacts`, and marks the old draft SUPERSEDED with `supersededAt` and `supersededBy` matching the new revision. Refuses when the draft has no parent or is not DRAFT. |
| `revert-approved` | none | Creates a new DRAFT carrying the current APPROVED revision's source files forward (skipping render, review, and handoff artifacts), writing a fresh `user-request.md` and resetting `pendingArtifacts`. |
| `restore-component <name>` | `--from <revisionId>` | Method-level selective rollback. Resolves each revision's template file (`<SimpleClassName>.java` from `render.templateClass`, then `artifacts.template`, then `generated-template.java`; the first and last are the names the build compiles), extracts only the target top-level method from `--from`, and splices it into a new DRAFT built from the current draft's sources (skipping render, review, and handoff artifacts). See the note below. |
| `history` | none | Prints every revision in a tabular layout: id, status, parent, request, created-at. |
| `diff <revA> <revB>` | none | Unified diff of `generated-template.java` between two revisions. Falls back to an artifact-summary table when either template is missing. |

## Method-level component restore

`restore-component` resolves the template file independently for the current draft and `--from` (`<SimpleClassName>.java` from `project.render.templateClass`, falling back to `revision.artifacts.template` and then `generated-template.java`). It lexes Java comments, strings, char literals, and text blocks, verifies balanced delimiters, and splices **only** the matching top-level class-body method (including its leading Javadoc and annotations) from `--from` into the new DRAFT while preserving sibling methods, constants, data files, and `architecture-plan.md`; the restored method takes the line endings (CRLF or LF) of the draft method it replaces. A method missing from either revision, a method declared more than once (overloads), or a template with unbalanced braces, parentheses, comments, strings, or text blocks is refused. Only a method can be restored: a region that is not one method (constants, a sub-region inside a method, data) is refused rather than restored at file level as before; use `undo` or edit the draft for those. Both exact method names (`renderHeader`) and region names (`header`, `work-experience`, `work_experience`) are resolved. Render, review, and handoff artifacts are excluded so the fresh DRAFT stays immediately renderable. All preconditions (including `changedComponents` membership, template resolution, balanced delimiters, and unambiguous method presence in both revisions) are verified before creating the new revision folder or updating `template-project.json`.

## Statuses

`RevisionStatus` is one of `DRAFT`, `APPROVED`, `REJECTED`, `SUPERSEDED`, `FAILED`, `REVERTED` -- the six values from plan section 10.3. `DRAFT`, `APPROVED`, `REJECTED`, `SUPERSEDED`, and `FAILED` are set by the CLI verbs above. `REVERTED` is exposed in the type union for orchestrators that want to stamp a tombstone marker when rolling back; today's CLI verbs never write `REVERTED` directly because `revert-approved` already creates a new DRAFT, which is the rollback path the plan §11.2 describes.

Allowed transitions are enforced centrally in `src/transitions.ts`:

- `DRAFT` -> `APPROVED` (`approve`), `REJECTED` (`reject`), `SUPERSEDED` (`undo`), `FAILED` (`fail`), or `REVERTED`.
- `APPROVED` -> `SUPERSEDED` (only when another `DRAFT` is approved).
- `REJECTED`, `SUPERSEDED`, `FAILED`, `REVERTED` are terminal (no outgoing transitions; keeping `FAILED` terminal preserves its forensic `failure` record and telemetry counts).

## Renderer integration

This tool does **not** render `output.pdf` or `output.png`. Every new or copied revision marks those files as `pendingArtifacts`. The companion `tools/preview-renderer` Maven module owns the render path: its `preview` subcommand turns an `output.pdf` into an `output.png`, and its `render` subcommand becomes functional once GraphCompose 1.6 is on a reachable Maven repository. Pair the two tools in the same revision folder to close the artifact loop.

## Smoke test (30 seconds)

```bash
# In any scratch directory:
node /path/to/tools/revision-manager/bin/graphcompose-flow.mjs init demo-project
cd demo-project
node ../bin/graphcompose-flow.mjs status
node ../bin/graphcompose-flow.mjs new-revision "first draft"
node ../bin/graphcompose-flow.mjs status
node ../bin/graphcompose-flow.mjs approve
node ../bin/graphcompose-flow.mjs history
```

Expected:

1. `init` reports `initialised project at <abs path>/demo-project`.
2. The first `status` shows `currentApproved: (none)`, `currentDraft: (none)`, `revisionCount: 0`.
3. `new-revision` reports `created revision-001 (parent: (none)) -- DRAFT`.
4. The second `status` lists `currentDraft: revision-001` and `latestRevision: revision-001 (DRAFT)`.
5. `approve` reports `approved revision-001`.
6. `history` lists revision-001 with status `APPROVED`.

## Tests

```bash
npm test
```

Vitest is the only test framework in use. Each test allocates its own folder under `os.tmpdir()` and cleans up afterwards — no state leaks between tests.
