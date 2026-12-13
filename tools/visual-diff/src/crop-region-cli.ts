/**
 * crop-region — cut the reference and the output down to one region, so a
 * correction pass reads two crops instead of two pages.
 *
 *   crop-region --revision <dir> --region <id> [--page <n>] [--bounds x,y,w,h]
 *               [--pad 0.02] [--reference <png>] [--output <png>] [--out <dir>]
 *
 * Where the bounds come from, in order:
 *
 *   1. --bounds, four page fractions — always works, no analysis needed
 *   2. the region's `bounds` in the revision's visual-analysis.json — the
 *      analyse stage records them per region; older analyses that carry only
 *      prose proportions cannot be cropped from, and the error says so rather
 *      than guessing a rectangle
 *
 * The same fractional rect is projected onto each image's own pixel grid, so
 * a 1024-wide reference and a 1240-wide render produce corresponding crops
 * without either being resampled.
 *
 * A region the analysis places on page N > 1 is cut from page N's images —
 * `output-page-N.png`, then `reference-scaled-page-N.png` or the project's
 * `reference-page-N.png` — and never from page 1's: page 1's pixels at page
 * N's fractions are a crop of the wrong page that looks like a real one. A
 * region with no `page`, or on page 1, is cut exactly as before. Past page 1
 * the crop files carry the page — `<id>-page-N-reference.png` — so the same
 * id cropped on two pages does not overwrite itself. An id the analysis puts
 * on more than one page needs `--page` to say which; without it the crop is
 * refused rather than cut from whichever page comes first.
 *
 * `--reference` and `--output` are used as given for a page-1 region. For a
 * page-N region, a path that already names page N (`…-page-N.png`) is used as
 * given; any other is read as page 1's name and swapped for page N's, the way
 * `region-diff --page all` reads them — so the documented
 * `--reference <project>/reference/reference.png` crops `reference-page-N.png`.
 * When page N's file is not there the crop is refused, never cut from page 1.
 *
 * Exit codes: 0 cropped, 1 nothing to crop from (missing image or bounds, a
 * region whose page is not a positive integer, an id on several pages and no
 * --page, or no page-N file for an explicit --reference/--output), 2 usage.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';

import { cropFile, type FractionalBounds } from './cropRegion.js';
import { pageFile } from './regionDiff.js';

interface Args {
  revision: string | null;
  region: string | null;
  page: number | null;
  bounds: FractionalBounds | null;
  pad: number;
  reference: string | null;
  output: string | null;
  outDir: string | null;
}

function usage(code: number): never {
  process.stdout.write(
    'usage: crop-region --revision <dir> --region <id> [--page <n>] [--bounds x,y,w,h]\n' +
      '                   [--pad <frac>] [--reference <png>] [--output <png>] [--out <dir>]\n\n' +
      '  --revision <dir>   the revision holding output.png and visual-analysis.json\n' +
      '  --region <id>      region id from the analysis; names the crop files\n' +
      '  --page <n>         the page to crop (default: the region\'s page in the analysis;\n' +
      '                     needed when the id is on more than one page)\n' +
      '  --bounds x,y,w,h   page fractions (top-left origin), overriding the analysis\n' +
      '  --pad <frac>       context margin around the bounds (default 0.02 of the page)\n' +
      '  --reference <png>  reference image (default: reference-scaled.png in the\n' +
      '                     revision, else the project reference/reference.png)\n' +
      '  --output <png>     rendered image (default: output.png in the revision)\n' +
      '  --out <dir>        where crops land (default: <revision>/crops)\n',
  );
  process.exit(code);
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    revision: null,
    region: null,
    page: null,
    bounds: null,
    pad: 0.02,
    reference: null,
    output: null,
    outDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') usage(0);
    else if (a === '--revision') out.revision = argv[++i] ?? null;
    else if (a === '--region') out.region = argv[++i] ?? null;
    else if (a === '--pad') out.pad = Number(argv[++i]);
    else if (a === '--page') {
      const raw = argv[++i] ?? '';
      const page = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(page) || page < 1) {
        process.stderr.write('[crop-region] --page takes a positive integer\n');
        usage(2);
      }
      out.page = page;
    }
    else if (a === '--reference') out.reference = argv[++i] ?? null;
    else if (a === '--output') out.output = argv[++i] ?? null;
    else if (a === '--out') out.outDir = argv[++i] ?? null;
    else if (a === '--bounds') {
      const parts = String(argv[++i] ?? '')
        .split(',')
        .map((p) => Number(p.trim()));
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
        process.stderr.write('[crop-region] --bounds takes four numbers: x,y,w,h as page fractions\n');
        usage(2);
      }
      const [x, y, w, h] = parts as [number, number, number, number];
      out.bounds = { x, y, w, h };
    } else {
      process.stderr.write(`[crop-region] unknown argument: ${a}\n`);
      usage(2);
    }
  }
  if (!out.revision || !out.region) {
    process.stderr.write('[crop-region] --revision and --region are required\n');
    usage(2);
  }
  if (!Number.isFinite(out.pad) || out.pad < 0 || out.pad > 0.25) {
    process.stderr.write('[crop-region] --pad must be a fraction between 0 and 0.25\n');
    usage(2);
  }
  return out;
}

/**
 * The region's bounds and page in the revision's visual-analysis.json.
 *
 * `wanted` is `--page`: the copy of the id on that page, or no bounds when the
 * id is not on it. Without it, an id on one page answers that page, and an id
 * on several pages is refused, since any one of them would be a guess.
 */
async function regionFromAnalysis(
  revisionDir: string,
  regionId: string,
  wanted: number | null,
): Promise<{ bounds: FractionalBounds | null; page: number }> {
  const analysisPath = join(revisionDir, 'visual-analysis.json');
  if (!existsSync(analysisPath)) return { bounds: null, page: wanted ?? 1 };
  const analysis = JSON.parse(await readFile(analysisPath, 'utf8')) as {
    regions?: unknown;
  } | null;
  // A document that is not an object, or whose `regions` is not a list, holds
  // no region: the same answer as a missing analysis.
  const regions = Array.isArray(analysis?.regions)
    ? (analysis.regions as Array<{ id?: string; page?: unknown; bounds?: FractionalBounds } | null>)
    : [];
  const copies = regions
    .filter((r): r is { id?: string; page?: unknown; bounds?: FractionalBounds } => r?.id === regionId)
    .map((r) => ({ region: r, page: r.page ?? 1 }));
  for (const { page } of copies) {
    if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) {
      // Cropping page 1 for a region whose page cannot be read would hand back
      // a crop of some page, with nothing saying which.
      throw new Error(
        `region "${regionId}" has page ${JSON.stringify(page)} in visual-analysis.json; ` +
          'a page is a positive integer',
      );
    }
  }
  if (wanted !== null) {
    const copy = copies.find((c) => c.page === wanted);
    return { bounds: copy?.region.bounds ?? null, page: wanted };
  }
  const pages = [...new Set(copies.map((c) => c.page as number))];
  if (pages.length > 1) {
    throw new Error(
      `region "${regionId}" is on pages ${pages.join(', ')} of visual-analysis.json; ` +
        'pass --page to say which one to crop',
    );
  }
  return { bounds: copies[0]?.region.bounds ?? null, page: (copies[0]?.page as number) ?? 1 };
}

/**
 * An explicit --reference / --output for a region on `page`. Page 1 takes it as
 * given. Past page 1 a path that already names the page is taken as given, and
 * any other is read as page 1's name and swapped for page N's: cropping page 1
 * at page N's fractions makes a crop of the wrong page that looks like a real
 * one, so a missing page-N file stops the run instead of falling back.
 */
function explicitForPage(given: string, page: number, flag: string): string {
  if (page === 1) return given;
  // Case-blind: on Windows `OUTPUT-PAGE-2.PNG` is the same file.
  if (parse(given).name.toLowerCase().endsWith(`-page-${page}`)) {
    if (!existsSync(given)) {
      process.stderr.write(`[crop-region] ${flag} ${given} does not exist\n`);
      process.exit(1);
    }
    return given;
  }
  const own = pageFile(given, page);
  if (!existsSync(own)) {
    process.stderr.write(
      `[crop-region] the region is on page ${page}, and ${flag} ${given} names another page: ` +
        `page ${page}'s file would be ${own}, which does not exist. Pass page ${page}'s ` +
        'image, or leave the flag out.\n',
    );
    process.exit(1);
  }
  return own;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const revisionDir = resolve(args.revision!);
  if (!existsSync(revisionDir)) {
    process.stderr.write(`[crop-region] no such revision directory: ${revisionDir}\n`);
    process.exit(1);
  }

  // The page is read even when --bounds overrides the rectangle: the bounds
  // say where on the page, and the analysis still says which page. With
  // --bounds an analysis that does not parse is not fatal, because --bounds
  // never needed one: the crop is page 1's, as it always was.
  let fromAnalysis: { bounds: FractionalBounds | null; page: number };
  try {
    fromAnalysis = await regionFromAnalysis(revisionDir, args.region!, args.page);
  } catch (err) {
    if (!args.bounds || !(err instanceof SyntaxError)) throw err;
    fromAnalysis = { bounds: null, page: args.page ?? 1 };
  }
  const page = fromAnalysis.page;
  const bounds = args.bounds ?? fromAnalysis.bounds;
  if (!bounds) {
    process.stderr.write(
      `[crop-region] region "${args.region}" has no bounds in visual-analysis.json and no ` +
        '--bounds were given. Record `bounds: {x,y,w,h}` (page fractions) on the region, or ' +
        'pass --bounds — guessing a rectangle would defeat the point of cropping.\n',
    );
    process.exit(1);
  }

  const outputPng = args.output != null
    ? explicitForPage(args.output, page, '--output')
    : pageFile(join(revisionDir, 'output.png'), page);
  // reference-scaled.png is the render-resolution copy the diff already uses;
  // fall back to the project's own reference, which fractions handle fine.
  // Both carry the page's `-page-N` suffix past page 1, and neither falls back
  // to page 1's file.
  const referencePng = args.reference != null
    ? explicitForPage(args.reference, page, '--reference')
    : ([
        pageFile(join(revisionDir, 'reference-scaled.png'), page),
        pageFile(join(revisionDir, '..', '..', 'reference', 'reference.png'), page),
      ].find(existsSync) ?? null);

  const jobs: Array<{ kind: string; source: string }> = [];
  if (referencePng && existsSync(referencePng)) jobs.push({ kind: 'reference', source: referencePng });
  if (existsSync(outputPng)) jobs.push({ kind: 'output', source: outputPng });
  if (jobs.length === 0) {
    process.stderr.write(
      `[crop-region] neither a reference nor an output image was found for ${revisionDir}` +
        `${page > 1 ? ` (page ${page})` : ''}\n`,
    );
    process.exit(1);
  }

  const outDir = resolve(args.outDir ?? join(revisionDir, 'crops'));
  await mkdir(outDir, { recursive: true });

  const crops: Record<string, unknown> = {};
  for (const job of jobs) {
    const target = join(outDir, `${args.region}${page > 1 ? `-page-${page}` : ''}-${job.kind}.png`);
    const result = await cropFile(job.source, target, bounds, args.pad);
    crops[job.kind] = { path: target, ...result };
  }

  process.stdout.write(
    `${JSON.stringify(
      { region: args.region, ...(page > 1 ? { page } : {}), bounds, pad: args.pad, crops },
      null,
      2,
    )}\n`,
  );
}

main().catch((err: Error) => {
  process.stderr.write(`[crop-region] ${err.message}\n`);
  process.exit(1);
});
