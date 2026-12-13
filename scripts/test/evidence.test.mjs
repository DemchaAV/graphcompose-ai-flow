#!/usr/bin/env node
/**
 * scripts/test/evidence.test.mjs — what the `evidence.mjs` command reads from a
 * revision before the classifier sees it.
 *
 * `evidence-package.test.mjs` proves that `classifyCause` puts PAGINATION first
 * when it is handed two different page counts. That says nothing about whether
 * the command hands it any: the expected count comes from the revision's
 * `visual-analysis.json`, under the name `schemas/visual-analysis.schema.json`
 * gives it — `page.pageCount`. Reading any other name leaves `expected` null on
 * every analysis that validates, and the rule never fires.
 *
 * The command runs `main()` on import and exports nothing, so the seam is the
 * command itself, on a throwaway workspace under the system temp directory.
 *
 * Run with the built-in runner (no dependencies):
 *
 *   node --test scripts/test/
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(repoRoot, "scripts", "evidence.mjs");

const PROJECT = "pagination-probe";
const REVISION = "r1";

const temps = [];
process.on("exit", () => {
  for (const dir of temps) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

const ZERO = { top: 0, right: 0, bottom: 0, left: 0 };

/** One header block on an A4 page — enough for the snapshot to load and own the region. */
const snapshot = (totalPages) => ({
  formatVersion: 1,
  canvas: { pageWidth: 595.276, pageHeight: 841.89, innerWidth: 595.276, innerHeight: 841.89, margin: ZERO },
  totalPages,
  nodes: [
    {
      path: "Document[0]",
      parentPath: null,
      childIndex: 0,
      name: "Document",
      kind: "VerticalContainer",
      placementX: 0,
      placementY: 0,
      placementWidth: 595.276,
      placementHeight: 841.89,
      margin: ZERO,
      padding: ZERO,
    },
    {
      path: "Document[0]/Header[0]",
      parentPath: "Document[0]",
      childIndex: 0,
      name: "Header",
      kind: "Paragraph",
      placementX: 0,
      placementY: 741.89,
      placementWidth: 595.276,
      placementHeight: 100,
      margin: ZERO,
      padding: ZERO,
    },
  ],
});

/**
 * A page block shaped as the schema requires; `pageCount` is the field under
 * test. With the region below, the analysis validates against
 * `schemas/visual-analysis.schema.json` whether `pageCount` is set or not.
 */
const page = (pageCount) => ({
  format: "A4",
  orientation: "portrait",
  referencePx: { width: 1054, height: 1492 },
  aspect: 1.41556,
  sizePt: { width: 595.276, height: 841.89 },
  sizeSource: "measured-standard",
  ...(pageCount === undefined ? {} : { pageCount }),
});

/**
 * A revision folder with an analysis declaring `pageCount` and a render of
 * `totalPages`, then `evidence.mjs --region header --json` on it.
 */
function runEvidence({ pageCount, totalPages }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gcevidence-"));
  temps.push(root);
  const revisionDir = path.join(root, "projects", PROJECT, "revisions", REVISION);
  writeJson(path.join(revisionDir, "visual-analysis.json"), {
    schemaVersion: 1,
    page: page(pageCount),
    regions: [
      { id: "header", label: "Header band", page: 1, role: "page-header", bounds: { x: 0, y: 0, w: 1, h: 100 / 841.89 } },
    ],
  });
  writeJson(path.join(revisionDir, "layout-snapshot.json"), snapshot(totalPages));

  const run = spawnSync(
    process.execPath,
    [CLI, "--project", PROJECT, "--revision", REVISION, "--region", "header", "--root", root, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, `evidence.mjs exited ${run.status}: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

test("a reference of more pages than the render is PAGINATION, read from page.pageCount", () => {
  const pkg = runEvidence({ pageCount: 2, totalPages: 1 });
  assert.equal(pkg.cause, "PAGINATION");
  assert.match(pkg.causeBasis, /the render has 1 page\(s\) and the reference 2/);
  assert.match(pkg.prohibition, /page count matches/);
});

test("a render of more pages than the reference is PAGINATION too", () => {
  const pkg = runEvidence({ pageCount: 1, totalPages: 3 });
  assert.equal(pkg.cause, "PAGINATION");
  assert.match(pkg.causeBasis, /the render has 3 page\(s\) and the reference 1/);
});

test("matching page counts are not PAGINATION", () => {
  const pkg = runEvidence({ pageCount: 1, totalPages: 1 });
  assert.notEqual(pkg.cause, "PAGINATION");
  assert.equal(pkg.prohibition ?? null, null);
  // The snapshot loaded and owns the region, so the render's count was read:
  // the verdict is not PAGINATION because the counts agree, not because
  // there was nothing to compare.
  assert.equal(pkg.layout?.path, "Document[0]/Header[0]");
});

test("an analysis without pageCount makes no pagination claim", () => {
  // `pageCount` is optional in the schema. Absent, the expected count is
  // unknown — not 1 — and an unknown count cannot disagree with the render.
  const pkg = runEvidence({ pageCount: undefined, totalPages: 2 });
  assert.notEqual(pkg.cause, "PAGINATION");
  assert.equal(pkg.layout?.path, "Document[0]/Header[0]");
});
