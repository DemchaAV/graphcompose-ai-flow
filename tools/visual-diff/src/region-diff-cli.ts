/**
 * Commander wiring for the region-diff CLI.
 *
 * Usage:
 *   region-diff --reference <png> --output <png>
 *               --regions-file <visual-analysis.json>   (or --regions '<json array>')
 *               [--page <n|all>]          (default: 1)
 *               [--threshold <0..1>]      (default: 0.1)
 *               [--include-aa]
 *               [--changed <id,id,...>]   regions this revision was allowed to touch
 *               [--write <revision-dir>]  write region-diff-stats.json there
 *                                         (page N > 1: region-diff-stats-page-N.json)
 *               [--json]
 *
 * `--page all` measures every page the analysis has regions on, in one run.
 * `--reference` and `--output` then name page 1's images, and page N's are
 * found beside them with `-page-N` before the extension — `output.png` →
 * `output-page-2.png`, `reference-scaled.png` → `reference-scaled-page-2.png`
 * — the suffix render-and-diff and the renderer give every page past the
 * first. (A project whose page-1 reference has its own name, not
 * reference.png, still names page N `reference-page-N.png`; pass the scaled
 * copies, or run one page at a time.) `--changed` then holds across every
 * page, and an id names its region on every page it appears on. A page with
 * no regions in the analysis is not measured: there is nothing on it to cut.
 * `--write` writes page 1 to region-diff-stats.json, as a one-page run does,
 * and page N to region-diff-stats-page-N.json, and removes the
 * region-diff-stats-page-N.json files of pages this run did not measure, so
 * no page past the first is left over from a longer render. It never removes
 * region-diff-stats.json, which render-and-diff writes and evidence reads.
 * `--page N` with N > 1 writes the suffixed file too: it used to overwrite
 * page 1's region-diff-stats.json, which every reader of that file takes for
 * page 1.
 *
 * Exit codes:
 *   0  — measured; if --changed was given, nothing outside it moved
 *   1  — bad arguments, IO error, invalid PNG, or (with --page all) a page
 *        with regions and no image, or a region whose page is not a
 *        positive integer
 *   2  — the region-diff gate failed: a region outside --changed carries
 *        mismatched pixels, on any page measured
 *
 * Exit 2 is what makes `region-diff` a gate rather than a description. It is
 * the rule `config/pipeline.json` has stated since Phase 1 and nothing has
 * enforced: "every region outside that list must be byte-equal to the parent".
 */

import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Command } from 'commander';

import {
  decodePng,
  pageFile,
  pagesOfAnalysis,
  regionsOfPage,
  runMultiPageRegionDiff,
  runRegionDiff,
  unpagedRegions,
  type RegionDiffEntry,
  type RegionDiffResult,
  type RegionSpec,
} from './regionDiff.js';

const STATS_FILE = 'region-diff-stats.json';

/** Page 1 keeps the name every reader uses; page N gets the `-page-N` suffix. */
function statsFileOf(page: number): string {
  return page === 1 ? STATS_FILE : `region-diff-stats-page-${page}.json`;
}

/** One page to measure: its images and its regions. */
interface PageJob {
  page: number;
  reference: string;
  output: string;
  regions: RegionSpec[];
}

interface CliOptions {
  /** True for `--page all`. A one-page run keeps its output exactly as it was. */
  allPages: boolean;
  jobs: PageJob[];
  threshold: number;
  includeAA: boolean;
  changed: string[] | null;
  write: string | null;
  json: boolean;
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('region-diff')
    .description(
      'Compare a render against its reference region by region, using the ' +
        'bounds recorded in visual-analysis.json. Reports where the difference ' +
        'lives, not just how much of it there is.',
    )
    .requiredOption('--reference <path>', 'reference PNG (scaled to the output automatically)')
    .requiredOption('--output <path>', 'rendered PNG')
    .option('--regions-file <path>', 'visual-analysis.json, or a bare JSON array of regions')
    .option('--regions <json>', 'inline regions JSON array')
    .option(
      '--page <n>',
      'which page of the analysis to measure, or "all" for every page with regions ' +
        '(page N images: -page-N before the extension of --reference and --output)',
      '1',
    )
    .option('--threshold <n>', 'pixelmatch threshold, 0..1 (lower is stricter)', '0.1')
    .option('--include-aa', 'count anti-aliased pixels as differences', false)
    .option(
      '--changed <ids>',
      'comma-separated region ids this revision was allowed to touch; ' +
        'any other region carrying mismatch exits 2 (with --page all, an id ' +
        'covers its region on every page)',
    )
    .option(
      '--write <dir>',
      `write ${STATS_FILE} into this revision folder (page N > 1: region-diff-stats-page-N.json)`,
    )
    .option('--json', 'print the full result as JSON', false)
    .action(async (raw: unknown) => {
      const options = await normalizeOptions(raw);
      await runCli(options);
    });

  return program;
}

async function normalizeOptions(raw: unknown): Promise<CliOptions> {
  const r = raw as Record<string, unknown>;

  const regionsFile = typeof r.regionsFile === 'string' ? r.regionsFile : undefined;
  const inline = typeof r.regions === 'string' ? r.regions : undefined;
  if (regionsFile === undefined && inline === undefined) {
    throw new Error('one of --regions-file or --regions is required');
  }

  const allPages = String(r.page ?? '1') === 'all';
  const page = allPages ? 1 : Number.parseInt(String(r.page ?? '1'), 10);
  if (!Number.isFinite(page) || page < 1) {
    throw new Error(`--page must be a positive integer or "all", got "${String(r.page)}"`);
  }

  const threshold = Number.parseFloat(String(r.threshold ?? '0.1'));
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`--threshold must be between 0 and 1, got "${String(r.threshold)}"`);
  }

  let parsed: unknown;
  if (inline !== undefined) {
    try {
      parsed = JSON.parse(inline);
    } catch (err) {
      throw new Error(`--regions is not valid JSON: ${(err as Error).message}`);
    }
  } else {
    const file = resolve(String(regionsFile));
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      throw new Error(`cannot read --regions-file ${file}: ${(err as Error).message}`);
    }
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`--regions-file ${file} is not valid JSON: ${(err as Error).message}`);
    }
  }

  // A bare array is accepted so the tool is usable without a full analysis
  // document; the ordinary caller passes visual-analysis.json.
  const analysis = Array.isArray(parsed) ? { regions: parsed } : parsed;
  const reference = resolve(String(r.reference));
  const output = resolve(String(r.output));

  let jobs: PageJob[];
  if (allPages) {
    const unpaged = unpagedRegions(analysis);
    if (unpaged.length) {
      // Every page is measured, so a region on no page would be the one
      // region nothing measured — and absent from the report, it would read
      // as a region that matched.
      throw new Error(
        `region(s) with a page that is not a positive integer: ${unpaged.join(', ')}. ` +
          '--page all cannot place them on any page',
      );
    }
    jobs = pagesOfAnalysis(analysis).map((n) => ({
      page: n,
      reference: pageFile(reference, n),
      output: pageFile(output, n),
      regions: regionsOfPage(analysis, n),
    }));
    if (jobs.length === 0) {
      throw new Error(
        'no regions found on any page. A visual-analysis.json records them under ' +
          '`regions[]`, each with an `id`',
      );
    }
    const missing = jobs.flatMap((job) =>
      [job.reference, job.output]
        .filter((file) => !existsSync(file))
        .map((file) => `page ${job.page}: ${file}`),
    );
    if (missing.length) {
      // Fail rather than skip the page: a page whose regions are in the
      // analysis and whose image is not on disk is a page nothing measured.
      throw new Error(`page image(s) not found for pages with regions: ${missing.join('; ')}`);
    }
  } else {
    const regions = regionsOfPage(analysis, page);
    if (regions.length === 0) {
      throw new Error(
        `no regions found for page ${page}. A visual-analysis.json records them ` +
          'under `regions[]`, each with an `id`; ones without `bounds` are kept and ' +
          'reported unmeasurable rather than dropped',
      );
    }
    jobs = [{ page, reference, output, regions }];
  }

  const changedRaw = typeof r.changed === 'string' ? r.changed : undefined;
  const changed = changedRaw
    ? changedRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  if (changed) {
    const known = new Set(jobs.flatMap((job) => job.regions.map((region) => region.id)));
    const unknown = changed.filter((id) => !known.has(id));
    if (unknown.length) {
      // Silently ignoring an unknown id would turn a typo into a gate that
      // guards nothing, which is the failure this whole tool is a response to.
      throw new Error(
        `--changed names region(s) the analysis does not contain: ${unknown.join(', ')}. ` +
          `Known ids: ${[...known].join(', ')}`,
      );
    }
  }

  return {
    allPages,
    jobs,
    threshold,
    includeAA: Boolean(r.includeAa ?? r.includeAA),
    changed,
    write: typeof r.write === 'string' ? resolve(r.write) : null,
    json: Boolean(r.json),
  };
}

/** Regions that moved when they were not supposed to. */
function trespassers(result: RegionDiffResult, changed: string[]): RegionDiffEntry[] {
  const allowed = new Set(changed);
  return result.regions.filter((r) => !r.skipped && !allowed.has(r.id) && r.mismatchPx > 0);
}

function formatRow(entry: RegionDiffEntry): string {
  if (entry.skipped) return `  ${entry.id.padEnd(24)} skipped — ${entry.skipped}`;
  const concentration =
    entry.concentration === null ? '   —  ' : `${entry.concentration.toFixed(2)}x`.padStart(6);
  return (
    `  ${entry.id.padEnd(24)} ${entry.mismatchPx.toString().padStart(9)} px  ` +
    `${entry.percent.toFixed(2).padStart(6)}% of region  ` +
    `${entry.shareOfPageMismatch.toFixed(1).padStart(5)}% of diff  ` +
    `${concentration}`
  );
}

/** What one page measured, and what the gate makes of it. */
interface PageOutcome {
  job: PageJob;
  result: RegionDiffResult;
  failed: RegionDiffEntry[];
  unmeasurable: RegionDiffEntry[];
}

/**
 * Measure one page. A one-page run goes through `runRegionDiff` as it always
 * has, so its entries carry no `page`; `--page all` goes through
 * `runMultiPageRegionDiff`, one page at a time so only one page's images are
 * decoded at once, and every entry carries its page.
 */
async function measurePage(job: PageJob, options: CliOptions): Promise<PageOutcome> {
  const [referenceRaw, outputRaw] = await Promise.all([
    readFile(job.reference),
    readFile(job.output),
  ]);
  const reference = decodePng(referenceRaw);
  const output = decodePng(outputRaw);
  const diffOptions = { threshold: options.threshold, includeAA: options.includeAA };

  const result: RegionDiffResult = options.allPages
    ? runMultiPageRegionDiff([{ page: job.page, reference, output }], job.regions, diffOptions)
        .pages[0]!
    : runRegionDiff(reference, output, job.regions, diffOptions);

  const failed = options.changed ? trespassers(result, options.changed) : [];

  // A gate that could not look at part of the page cannot say the page is
  // clean. Regions with no usable bounds are unmeasurable, so under --changed
  // they are a refusal rather than a pass: passing here would report "nothing
  // outside the changed set moved" about regions nothing looked at.
  const allowed = options.changed;
  const unmeasurable = allowed
    ? result.regions.filter((r) => r.skipped && !allowed.includes(r.id))
    : [];

  return { job, result, failed, unmeasurable };
}

function printPage(result: RegionDiffResult, heading: string): void {
  process.stdout.write(
    `${heading}: ${result.pageMismatchPx} px (${result.pagePercent.toFixed(3)}%) over ` +
      `${result.width}x${result.height}\n\n`,
  );
  // Worst concentration first: the reading order is "which region carries
  // more of the damage than its size accounts for", not the analysis order.
  const byRank = new Map(result.ranked.map((id, i) => [id, i]));
  const rows = result.regions
    .slice()
    .sort((a, b) => (byRank.get(a.id) ?? 1e9) - (byRank.get(b.id) ?? 1e9));
  for (const entry of rows) process.stdout.write(`${formatRow(entry)}\n`);
}

/**
 * After `--page all --write`, remove the region-diff-stats-page-N.json files
 * of pages this run did not measure. A page-3 file left by an earlier, longer
 * render would sit beside this run's files and read as part of it. Page 1's
 * region-diff-stats.json is never removed: the pipeline writes it and evidence
 * reads it, and a run over a narrower set of regions must not delete it.
 */
async function removeStalePages(dir: string, outcomes: PageOutcome[], quiet: boolean): Promise<void> {
  const measured = new Set(outcomes.map(({ job }) => statsFileOf(job.page)));
  const names = await readdir(dir);
  for (const name of names) {
    // Exactly the names statsFileOf writes past page 1: no leading zero, no 1.
    const ours = /^region-diff-stats-page-([2-9]|[1-9]\d+)\.json$/.test(name);
    if (!ours || measured.has(name)) continue;
    const file = resolve(dir, name);
    await rm(file, { force: true });
    if (!quiet) process.stdout.write(`[region-diff] removed ${file} (a page this run did not measure)\n`);
  }
}

async function runCli(options: CliOptions): Promise<void> {
  const outcomes: PageOutcome[] = [];
  for (const job of options.jobs) outcomes.push(await measurePage(job, options));

  if (options.write) {
    for (const { job, result, failed } of outcomes) {
      const file = resolve(options.write, statsFileOf(job.page));
      await writeFile(
        file,
        `${JSON.stringify(
          {
            reference: job.reference,
            output: job.output,
            page: job.page,
            ...result,
            ...(options.changed ? { changedRegions: options.changed } : {}),
            ...(options.changed ? { trespassers: failed.map((f) => f.id) } : {}),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      if (!options.json) process.stdout.write(`[region-diff] wrote ${file}\n`);
    }
    if (options.allPages) await removeStalePages(options.write, outcomes, options.json);
  }

  if (options.json) {
    const payload = options.allPages
      ? {
          threshold: options.threshold,
          includeAA: options.includeAA,
          pages: outcomes.map(({ result, failed }) => ({
            ...result,
            trespassers: failed.map((f) => f.id),
          })),
          trespassers: outcomes.flatMap(({ job, failed }) =>
            failed.map((f) => ({ page: job.page, id: f.id })),
          ),
        }
      : { ...outcomes[0]!.result, trespassers: outcomes[0]!.failed.map((f) => f.id) };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    outcomes.forEach(({ job, result }, i) => {
      if (i > 0) process.stdout.write('\n');
      printPage(result, options.allPages ? `page ${job.page}` : 'page');
    });
    process.stdout.write(
      '\nconcentration = share of the diff / share of the page area. ' +
        'Even wear sits near 1.00; a structural defect drives one region well above it.\n',
    );
  }

  // A one-page run names regions as it always has; --page all adds the page,
  // since one id can sit on more than one page.
  const where = (page: number, detail: string) =>
    options.allPages ? `page ${page}, ${detail}` : detail;

  const unmeasurable = outcomes.flatMap(({ job, unmeasurable: u }) =>
    u.map((r) => `${r.id} (${where(job.page, String(r.skipped))})`),
  );
  const failed = outcomes.flatMap(({ job, failed: f }) =>
    f.map((r) => `${r.id} (${where(job.page, `${r.mismatchPx} px`)})`),
  );

  if (unmeasurable.length) {
    process.stderr.write(
      `\n[region-diff] GATE CANNOT RUN: ${unmeasurable.length} region(s) outside ` +
        '--changed could not be measured, so nothing here can say they did not move: ' +
        `${unmeasurable.join(', ')}\n` +
        'Give them bounds in visual-analysis.json, or name them in --changed and ' +
        'account for them in the review.\n',
    );
  }

  if (failed.length) {
    process.stderr.write(
      `\n[region-diff] GATE FAILED: ${failed.length} region(s) outside --changed carry ` +
        `mismatched pixels: ${failed.join(', ')}\n`,
    );
  }

  // exitCode, not exit(). stdout is asynchronous when it is a pipe, and
  // `region-diff --json | jq` is the documented gate invocation - exiting
  // outright can truncate the payload on exactly the failing runs that matter.
  if (failed.length || unmeasurable.length) process.exitCode = 2;
}

const program = buildProgram();
program.parseAsync(process.argv).catch((err: unknown) => {
  process.stderr.write(`[region-diff] ${(err as Error).message}\n`);
  process.exitCode = 1;
});
