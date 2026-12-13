/**
 * The region diff exists because a whole-page percentage cannot be acted on.
 *
 * These pin the two properties that make the per-region numbers usable: a
 * difference confined to one region is attributed to that region and to no
 * other, and `concentration` separates damage spread evenly across the page
 * from damage piled into one place. The second is the whole instrument — a
 * page whose difference is glyph anti-aliasing has every text region near
 * 1.00x, and a page with a structural defect has one region well above it.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';

import {
  assertThreshold,
  decodePng,
  pageFile,
  pagesOfAnalysis,
  regionsOfPage,
  runMultiPageRegionDiff,
  runRegionDiff,
  unpagedRegions,
  type RegionSpec,
} from '../src/regionDiff.js';
import { paintedPng, runToolCli, solidPng } from './helpers.js';

const WHITE: [number, number, number, number] = [255, 255, 255, 255];

/** A page with a solid black rect painted at a pixel rect. */
function pageWithRect(
  width: number,
  height: number,
  rect: { x: number; y: number; w: number; h: number } | null,
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const inside =
        rect !== null &&
        x >= rect.x &&
        x < rect.x + rect.w &&
        y >= rect.y &&
        y < rect.y + rect.h;
      png.data[idx] = inside ? 0 : 255;
      png.data[idx + 1] = inside ? 0 : 255;
      png.data[idx + 2] = inside ? 0 : 255;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

/** Four quadrants of a 100x100 page. */
const QUADRANTS: RegionSpec[] = [
  { id: 'top-left', bounds: { x: 0, y: 0, w: 0.5, h: 0.5 } },
  { id: 'top-right', bounds: { x: 0.5, y: 0, w: 0.5, h: 0.5 } },
  { id: 'bottom-left', bounds: { x: 0, y: 0.5, w: 0.5, h: 0.5 } },
  { id: 'bottom-right', bounds: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } },
];

describe('runRegionDiff', () => {
  it('attributes a localised difference to the one region that contains it', () => {
    const reference = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
    // A 10x10 black square inside the top-right quadrant only.
    const output = decodePng(pageWithRect(100, 100, { x: 60, y: 10, w: 10, h: 10 }));

    const result = runRegionDiff(reference, output, QUADRANTS);

    expect(result.pageMismatchPx).toBe(100);
    const byId = new Map(result.regions.map((r) => [r.id, r]));
    expect(byId.get('top-right')!.mismatchPx).toBe(100);
    expect(byId.get('top-left')!.mismatchPx).toBe(0);
    expect(byId.get('bottom-left')!.mismatchPx).toBe(0);
    expect(byId.get('bottom-right')!.mismatchPx).toBe(0);

    // All of the difference in a quarter of the page: four times its share.
    expect(byId.get('top-right')!.shareOfPageMismatch).toBeCloseTo(100, 5);
    expect(byId.get('top-right')!.concentration).toBeCloseTo(4, 5);
    expect(result.ranked[0]).toBe('top-right');
  });

  it('reads near 1.00x when the difference is spread evenly, which is the null case', () => {
    // The reason the number is a ratio and not a raw count: a page whose
    // difference is anti-aliasing on every text region must NOT look like a
    // page with a defect, however large its percentage is.
    const reference = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
    const png = new PNG({ width: 100, height: 100 });
    for (let i = 0; i < 100 * 100; i += 1) {
      const idx = i * 4;
      // Every fourth pixel, uniformly across the page.
      const flip = i % 4 === 0;
      png.data[idx] = flip ? 0 : 255;
      png.data[idx + 1] = flip ? 0 : 255;
      png.data[idx + 2] = flip ? 0 : 255;
      png.data[idx + 3] = 255;
    }
    const output = decodePng(PNG.sync.write(png));

    const result = runRegionDiff(reference, output, QUADRANTS);

    expect(result.pagePercent).toBeCloseTo(25, 1);
    for (const region of result.regions) {
      expect(region.concentration).toBeCloseTo(1, 1);
    }
  });

  it('scales the reference to the output, so a dpi difference is not a difference', () => {
    const reference = decodePng(solidPng({ width: 50, height: 50, fill: WHITE }));
    const output = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));

    const result = runRegionDiff(reference, output, QUADRANTS);

    expect(result.width).toBe(100);
    expect(result.pageMismatchPx).toBe(0);
    // With nothing to share out, a concentration would be a division by zero
    // dressed up as a measurement.
    for (const region of result.regions) expect(region.concentration).toBeNull();
  });

  it('reports a bounds-less region as unmeasurable, not as a region that matched', () => {
    // The gate hole this closes: `--changed hero` with a bounds-less `footer`
    // measured nothing in the footer, found no trespasser, and exited 0 while
    // the footer that actually changed shipped unnoticed.
    const reference = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
    const output = decodePng(pageWithRect(100, 100, { x: 60, y: 60, w: 10, h: 10 }));

    const result = runRegionDiff(reference, output, [
      ...QUADRANTS,
      { id: 'footer' } as RegionSpec,
    ]);

    const footer = result.regions.find((r) => r.id === 'footer')!;
    expect(footer.skipped).toMatch(/no bounds recorded/);
    expect(footer.mismatchPx).toBe(0);
    expect(result.ranked).not.toContain('footer');
  });

  it('reports an unusable region rather than dropping it', () => {
    // A region that vanishes from the list reads as a region that matched.
    const reference = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
    const output = decodePng(pageWithRect(100, 100, { x: 0, y: 0, w: 10, h: 10 }));

    const result = runRegionDiff(reference, output, [
      ...QUADRANTS,
      { id: 'off-page', bounds: { x: 0.9, y: 0.9, w: 0.5, h: 0.5 } },
    ]);

    const off = result.regions.find((r) => r.id === 'off-page')!;
    expect(off.skipped).toMatch(/leave the page/);
    expect(result.ranked).not.toContain('off-page');
  });

  it('measures the page total itself, so the shares always share out one number', () => {
    const reference = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
    const output = decodePng(pageWithRect(100, 100, { x: 10, y: 10, w: 20, h: 20 }));

    const result = runRegionDiff(reference, output, QUADRANTS);

    const summed = result.regions.reduce((total, r) => total + r.mismatchPx, 0);
    expect(summed).toBe(result.pageMismatchPx);
    const shares = result.regions.reduce((total, r) => total + r.shareOfPageMismatch, 0);
    expect(shares).toBeCloseTo(100, 5);
  });
});

describe('regionsOfPage', () => {
  const analysis = {
    regions: [
      { id: 'header', bounds: { x: 0, y: 0, w: 1, h: 0.1 } },
      { id: 'cover-art', page: 1, bounds: { x: 0, y: 0.1, w: 1, h: 0.5 } },
      { id: 'continuation', page: 2, bounds: { x: 0, y: 0, w: 1, h: 0.2 } },
      { id: 'no-bounds' },
    ],
  };

  it('defaults a region with no page to page 1, which is what a one-page analysis writes', () => {
    expect(regionsOfPage(analysis).map((r) => r.id)).toEqual(['header', 'cover-art', 'no-bounds']);
  });

  it('keeps a region that has no bounds, because bounds are optional in the schema', () => {
    // visual-analysis.schema.json requires only id/label/role. Filtering a
    // bounds-less region out here made it indistinguishable from a region
    // that matched — and made its id unnameable in --changed, so it was
    // simultaneously unguardable and unmentionable.
    const kept = regionsOfPage(analysis).find((r) => r.id === 'no-bounds');
    expect(kept).toBeDefined();
    expect(kept!.bounds).toBeUndefined();
  });

  it('selects a later page without dragging page 1 along', () => {
    expect(regionsOfPage(analysis, 2).map((r) => r.id)).toEqual(['continuation']);
  });

  it('returns nothing rather than throwing on a document with no regions', () => {
    expect(regionsOfPage({}, 1)).toEqual([]);
    expect(regionsOfPage(null, 1)).toEqual([]);
  });
});

/** One full-page region. */
const WHOLE: RegionSpec[] = [{ id: 'all', bounds: { x: 0, y: 0, w: 1, h: 1 } }];

/** White, except one pixel whose red channel is one step darker. */
const oneLsb = () =>
  paintedPng(40, 40, (x, y) => (x === 20 && y === 20 ? [254, 255, 255] : [255, 255, 255]));

/**
 * A black bar with a one-pixel grey anti-aliased edge. `aaLeft` moves the grey
 * column from the bar's right side to its left while the black body stays:
 * only anti-aliased pixels differ, which is what pixelmatch's detector drops
 * unless anti-aliasing is counted.
 */
const aaBar = (aaLeft: boolean) =>
  paintedPng(40, 40, (x, y) => {
    if (y < 10 || y >= 30) return [255, 255, 255];
    if (x >= 10 && x < 16) return [0, 0, 0];
    if (x === (aaLeft ? 9 : 16)) return [128, 128, 128];
    return [255, 255, 255];
  });

describe('runRegionDiff in strict mode (threshold 0, anti-aliasing counted)', () => {
  const white = () => decodePng(solidPng({ width: 40, height: 40, fill: WHITE }));

  it('counts a one-step change in one channel, which the default threshold forgives', () => {
    const output = decodePng(oneLsb());
    expect(runRegionDiff(white(), output, WHOLE).pageMismatchPx).toBe(0);
    const strict = runRegionDiff(white(), output, WHOLE, { threshold: 0, includeAA: true });
    expect(strict.pageMismatchPx).toBe(1);
    expect(strict.regions[0]!.mismatchPx).toBe(1);
    expect(strict.threshold).toBe(0);
    expect(strict.includeAA).toBe(true);
  });

  it('counts a moved anti-aliased edge only when anti-aliasing is counted', () => {
    const before = decodePng(aaBar(false));
    const after = decodePng(aaBar(true));
    // pixelmatch classifies both grey columns as anti-aliasing and drops
    // them, even at threshold 0: a gate that reads 0 here forgives a shift.
    expect(runRegionDiff(before, after, WHOLE, { threshold: 0 }).pageMismatchPx).toBe(0);
    const strict = runRegionDiff(before, after, WHOLE, { threshold: 0, includeAA: true });
    expect(strict.pageMismatchPx).toBe(40); // two 20-row grey columns
  });
});

describe('threshold validation', () => {
  const white = decodePng(solidPng({ width: 10, height: 10, fill: WHITE }));
  const black = decodePng(solidPng({ width: 10, height: 10, fill: [0, 0, 0, 255] }));

  it('refuses a threshold pixelmatch would turn into "nothing differs"', () => {
    // Measured before the guard: each of these reported 0 mismatched pixels
    // on black against white.
    for (const threshold of [Number.NaN, -1, 2, Number.POSITIVE_INFINITY, -0.01, 1.01]) {
      expect(() => runRegionDiff(white, black, WHOLE, { threshold })).toThrow(RangeError);
      expect(() => runMultiPageRegionDiff([{ page: 1, reference: white, output: black }], WHOLE, { threshold })).toThrow(
        RangeError,
      );
    }
    expect(() => assertThreshold('0.1' as unknown as number)).toThrow(/between 0 and 1/);
  });

  it('accepts both ends of the range', () => {
    expect(runRegionDiff(white, black, WHOLE, { threshold: 0 }).pageMismatchPx).toBe(100);
    expect(runRegionDiff(white, black, WHOLE, { threshold: 1 }).threshold).toBe(1);
  });
});

describe('pagesOfAnalysis / unpagedRegions', () => {
  const analysis = {
    regions: [
      { id: 'c', page: 3 },
      { id: 'a' },
      { id: 'b', page: 2 },
      { id: 'a2', page: 1 },
      { id: 'zero', page: 0 },
      { id: 'text', page: '2' },
      { id: 'half', page: 1.5 },
      { page: 4 },
    ],
  };

  it('lists each page with a region once, ascending, with no page meaning page 1', () => {
    expect(pagesOfAnalysis(analysis)).toEqual([1, 2, 3]);
  });

  it('names the regions no page number selects instead of dropping them', () => {
    expect(unpagedRegions(analysis)).toEqual(['zero', 'text', 'half']);
  });

  it('answers empty for a document with no regions', () => {
    expect(pagesOfAnalysis({})).toEqual([]);
    expect(pagesOfAnalysis(null)).toEqual([]);
    expect(unpagedRegions(undefined)).toEqual([]);
  });
});

describe('pageFile', () => {
  it('keeps page 1 and suffixes later pages the way the renderer names them', () => {
    expect(pageFile('output.png', 1)).toBe('output.png');
    expect(pageFile(join('rev', 'output.png'), 2)).toBe(join('rev', 'output-page-2.png'));
    expect(pageFile(join('rev', 'reference-scaled.png'), 12)).toBe(join('rev', 'reference-scaled-page-12.png'));
  });

  it('refuses a page that is not a positive integer', () => {
    expect(() => pageFile('output.png', 0)).toThrow(RangeError);
    expect(() => pageFile('output.png', 1.5)).toThrow(RangeError);
  });
});

describe('runMultiPageRegionDiff', () => {
  const white = decodePng(solidPng({ width: 100, height: 100, fill: WHITE }));
  const regions: RegionSpec[] = [
    { id: 'top', page: 1, bounds: { x: 0, y: 0, w: 1, h: 0.5 } },
    { id: 'bottom', bounds: { x: 0, y: 0.5, w: 1, h: 0.5 } },
    { id: 'p2-left', page: 2, bounds: { x: 0, y: 0, w: 0.5, h: 1 } },
    { id: 'p2-right', page: 2, bounds: { x: 0.5, y: 0, w: 0.5, h: 1 } },
  ];

  it('measures each page against its own images and tags every entry with its page', () => {
    const page1 = decodePng(pageWithRect(100, 100, { x: 0, y: 60, w: 10, h: 10 }));
    const page2 = decodePng(pageWithRect(100, 100, { x: 70, y: 0, w: 20, h: 20 }));

    // Given out of order on purpose: the result is ascending.
    const result = runMultiPageRegionDiff(
      [
        { page: 2, reference: white, output: page2 },
        { page: 1, reference: white, output: page1 },
      ],
      regions,
    );

    expect(result.pages.map((p) => p.page)).toEqual([1, 2]);
    const [one, two] = result.pages;
    expect(one!.pageMismatchPx).toBe(100);
    expect(two!.pageMismatchPx).toBe(400);
    expect(one!.regions.map((r) => [r.id, r.page, r.mismatchPx])).toEqual([
      ['top', 1, 0],
      ['bottom', 1, 100],
    ]);
    expect(two!.regions.map((r) => [r.id, r.page, r.mismatchPx])).toEqual([
      ['p2-left', 2, 0],
      ['p2-right', 2, 400],
    ]);
    // Shares are of the page each region was cut from, not of the document.
    expect(two!.regions[1]!.shareOfPageMismatch).toBeCloseTo(100, 5);
    expect(two!.ranked).toEqual(['p2-right', 'p2-left']);
    expect(result.threshold).toBe(0.1);
  });

  it('leaves `page` off a one-page runRegionDiff entry, as its output always was', () => {
    const result = runRegionDiff(white, white, regionsOfPage({ regions }, 1));
    for (const entry of result.regions) expect(entry).not.toHaveProperty('page');
  });

  it('refuses a region whose page has no images, rather than reporting it measured', () => {
    expect(() => runMultiPageRegionDiff([{ page: 1, reference: white, output: white }], regions)).toThrow(
      /no images for the page of region\(s\): p2-left \(page 2\), p2-right \(page 2\)/,
    );
  });

  it('refuses two image pairs for one page, and a page that is not a page', () => {
    const pair = { reference: white, output: white };
    expect(() => runMultiPageRegionDiff([{ page: 1, ...pair }, { page: 1, ...pair }], [])).toThrow(
      /more than once/,
    );
    expect(() => runMultiPageRegionDiff([{ page: 0, ...pair }], [])).toThrow(RangeError);
  });
});

describe('region-diff CLI', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A revision folder laid out the way render-and-diff writes it: page 1 as
   * `output.png` / `reference-scaled.png`, page 2 with the `-page-2` suffix.
   * Page 1 is identical; page 2 has a black 20x20 square on its right half.
   */
  function revision(options: { page2Output?: boolean; regions?: unknown[] } = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'region-diff-cli-'));
    dirs.push(dir);
    const white = solidPng({ width: 100, height: 100, fill: WHITE });
    writeFileSync(join(dir, 'output.png'), white);
    writeFileSync(join(dir, 'reference-scaled.png'), white);
    writeFileSync(join(dir, 'reference-scaled-page-2.png'), white);
    if (options.page2Output !== false) {
      writeFileSync(join(dir, 'output-page-2.png'), pageWithRect(100, 100, { x: 70, y: 10, w: 20, h: 20 }));
    }
    writeFileSync(
      join(dir, 'visual-analysis.json'),
      JSON.stringify({
        regions: options.regions ?? [
          { id: 'head', bounds: { x: 0, y: 0, w: 1, h: 0.5 } },
          { id: 'body', page: 1, bounds: { x: 0, y: 0.5, w: 1, h: 0.5 } },
          { id: 'cont-left', page: 2, bounds: { x: 0, y: 0, w: 0.5, h: 1 } },
          { id: 'cont-right', page: 2, bounds: { x: 0.5, y: 0, w: 0.5, h: 1 } },
        ],
      }),
    );
    return dir;
  }

  const pageOneArgs = (dir: string) => [
    '--reference',
    join(dir, 'reference-scaled.png'),
    '--output',
    join(dir, 'output.png'),
    '--regions-file',
    join(dir, 'visual-analysis.json'),
  ];

  it('strict --threshold 0 --include-aa fails the gate on a one-step colour change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'region-diff-cli-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'ref.png'), solidPng({ width: 40, height: 40, fill: WHITE }));
    writeFileSync(join(dir, 'out.png'), oneLsb());
    const regions = JSON.stringify([
      { id: 'left', bounds: { x: 0, y: 0, w: 0.5, h: 1 } },
      { id: 'right', bounds: { x: 0.5, y: 0, w: 0.5, h: 1 } },
    ]);
    const base = ['--reference', join(dir, 'ref.png'), '--output', join(dir, 'out.png'), '--regions', regions];

    const lenient = runToolCli('region-diff-cli.ts', [...base, '--changed', 'left', '--json']);
    expect(lenient.status).toBe(0);

    const strict = runToolCli('region-diff-cli.ts', [
      ...base,
      '--changed',
      'left',
      '--threshold',
      '0',
      '--include-aa',
      '--json',
    ]);
    expect(strict.status).toBe(2);
    const json = JSON.parse(strict.stdout);
    expect(json.trespassers).toEqual(['right']);
    expect(json.pageMismatchPx).toBe(1);
    expect(strict.stderr).toMatch(/GATE FAILED: 1 region\(s\) outside --changed carry mismatched pixels: right \(1 px\)/);
  });

  it('strict mode catches a moved anti-aliased edge that --threshold 0 alone forgives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'region-diff-cli-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'ref.png'), aaBar(false));
    writeFileSync(join(dir, 'out.png'), aaBar(true));
    const base = [
      '--reference',
      join(dir, 'ref.png'),
      '--output',
      join(dir, 'out.png'),
      '--regions',
      JSON.stringify([{ id: 'bar', bounds: { x: 0, y: 0, w: 1, h: 1 } }, { id: 'other', bounds: { x: 0, y: 0, w: 0.1, h: 0.1 } }]),
      '--changed',
      'other',
      '--threshold',
      '0',
    ];
    expect(runToolCli('region-diff-cli.ts', base).status).toBe(0);
    const strict = runToolCli('region-diff-cli.ts', [...base, '--include-aa', '--json']);
    expect(strict.status).toBe(2);
    expect(JSON.parse(strict.stdout).regions[0].mismatchPx).toBe(40);
  });

  it('refuses a threshold outside 0..1 with exit 1', () => {
    const dir = revision();
    for (const threshold of ['NaN', '-1', '1.5']) {
      const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--threshold', threshold]);
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/--threshold must be between 0 and 1/);
    }
  });

  it('a one-page run cannot see page 2; --page all fails the gate there', () => {
    const dir = revision();
    const onePage = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--changed', 'head', '--json']);
    expect(onePage.status).toBe(0);

    const all = runToolCli('region-diff-cli.ts', [
      ...pageOneArgs(dir),
      '--page',
      'all',
      '--changed',
      'head',
      '--json',
    ]);
    expect(all.status).toBe(2);
    const json = JSON.parse(all.stdout);
    expect(json.pages.map((p: { page: number }) => p.page)).toEqual([1, 2]);
    expect(json.pages[0].trespassers).toEqual([]);
    expect(json.pages[1].trespassers).toEqual(['cont-right']);
    expect(json.pages[1].regions.map((r: { id: string; page: number }) => [r.id, r.page])).toEqual([
      ['cont-left', 2],
      ['cont-right', 2],
    ]);
    expect(json.trespassers).toEqual([{ page: 2, id: 'cont-right' }]);
    expect(all.stderr).toMatch(/GATE FAILED: 1 region\(s\).*cont-right \(page 2, 400 px\)/);
  });

  it('--page all passes when every moved region is named, on whichever page it is', () => {
    const dir = revision();
    const run = runToolCli('region-diff-cli.ts', [
      ...pageOneArgs(dir),
      '--page',
      'all',
      '--changed',
      'cont-right',
    ]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^page 1: 0 px \(0\.000%\) over 100x100$/m);
    expect(run.stdout).toMatch(/^page 2: 400 px \(4\.000%\) over 100x100$/m);
  });

  it('--page all holds the unmeasurable-region refusal across pages', () => {
    const dir = revision({
      regions: [
        { id: 'head', bounds: { x: 0, y: 0, w: 1, h: 1 } },
        { id: 'cont-right', page: 2, bounds: { x: 0.5, y: 0, w: 0.5, h: 1 } },
        { id: 'cont-footer', page: 2 },
      ],
    });
    const run = runToolCli('region-diff-cli.ts', [
      ...pageOneArgs(dir),
      '--page',
      'all',
      '--changed',
      'cont-right',
    ]);
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/GATE CANNOT RUN: 1 region\(s\).*cont-footer \(page 2, no bounds recorded/);
  });

  it('--page all accepts a --changed id from any page and refuses an unknown one', () => {
    const dir = revision();
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all', '--changed', 'typo']);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/does not contain: typo\. Known ids: head, body, cont-left, cont-right/);
  });

  it('--page all --write writes page 1 where it always went and page 2 beside it', () => {
    const dir = revision();
    const run = runToolCli('region-diff-cli.ts', [
      ...pageOneArgs(dir),
      '--page',
      'all',
      '--changed',
      'cont-right',
      '--write',
      dir,
    ]);
    expect(run.status).toBe(0);
    const one = JSON.parse(readFileSync(join(dir, 'region-diff-stats.json'), 'utf8'));
    const two = JSON.parse(readFileSync(join(dir, 'region-diff-stats-page-2.json'), 'utf8'));
    expect(one.page).toBe(1);
    expect(one.output).toBe(join(dir, 'output.png'));
    expect(one.regions.map((r: { id: string }) => r.id)).toEqual(['head', 'body']);
    expect(one.trespassers).toEqual([]);
    expect(two.page).toBe(2);
    expect(two.output).toBe(join(dir, 'output-page-2.png'));
    expect(two.reference).toBe(join(dir, 'reference-scaled-page-2.png'));
    expect(two.pageMismatchPx).toBe(400);
    expect(two.changedRegions).toEqual(['cont-right']);
  });

  it('--page all --write removes stats files of pages it did not measure, and only those', () => {
    const dir = revision();
    writeFileSync(join(dir, 'region-diff-stats-page-3.json'), '{"stale":true}\n');
    writeFileSync(join(dir, 'region-diff-stats-notes.json'), '{"keep":true}\n');
    // Names statsFileOf never writes are not this tool's to remove.
    writeFileSync(join(dir, 'region-diff-stats-page-07.json'), '{"keep":true}\n');
    writeFileSync(join(dir, 'region-diff-stats-page-1.json'), '{"keep":true}\n');
    const run = runToolCli('region-diff-cli.ts', [
      ...pageOneArgs(dir),
      '--page',
      'all',
      '--write',
      dir,
    ]);
    expect(run.status).toBe(0);
    expect(existsSync(join(dir, 'region-diff-stats-page-3.json'))).toBe(false);
    expect(run.stdout).toMatch(/removed .*region-diff-stats-page-3\.json/);
    expect(existsSync(join(dir, 'region-diff-stats-notes.json'))).toBe(true);
    expect(existsSync(join(dir, 'region-diff-stats-page-07.json'))).toBe(true);
    expect(existsSync(join(dir, 'region-diff-stats-page-1.json'))).toBe(true);
    expect(existsSync(join(dir, 'region-diff-stats.json'))).toBe(true);
    expect(existsSync(join(dir, 'region-diff-stats-page-2.json'))).toBe(true);
  });

  it('--page all --write never removes page 1\'s region-diff-stats.json, even with no page-1 regions', () => {
    // render-and-diff writes that file and evidence reads it; a run over a
    // narrower region set must not delete the pipeline's own numbers.
    const dir = revision({ regions: [{ id: 'cont-right', page: 2, bounds: { x: 0.5, y: 0, w: 0.5, h: 1 } }] });
    writeFileSync(join(dir, 'region-diff-stats.json'), '{"pipeline":true}\n');
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all', '--write', dir, '--json']);
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, 'region-diff-stats.json'), 'utf8')).toBe('{"pipeline":true}\n');
    expect(JSON.parse(run.stdout).pages.map((p: { page: number }) => p.page)).toEqual([2]);
  });

  it('--page all: an id on two pages is covered on both by one --changed entry', () => {
    // An id names its region wherever it appears; a header that repeats on
    // every page is one region to the analysis.
    const dir = revision({
      regions: [
        { id: 'header', bounds: { x: 0, y: 0, w: 1, h: 0.5 } },
        { id: 'header', page: 2, bounds: { x: 0, y: 0, w: 1, h: 0.5 } },
        { id: 'rest', page: 2, bounds: { x: 0, y: 0.5, w: 1, h: 0.5 } },
      ],
    });
    const covered = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all', '--changed', 'header']);
    expect(covered.status).toBe(0);
    const named = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all', '--changed', 'rest', '--json']);
    expect(named.status).toBe(2);
    expect(JSON.parse(named.stdout).trespassers).toEqual([{ page: 2, id: 'header' }]);
  });

  it('--page 2 --write no longer overwrites page 1\'s region-diff-stats.json', () => {
    const dir = revision();
    expect(runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--write', dir]).status).toBe(0);
    const pageOne = readFileSync(join(dir, 'region-diff-stats.json'), 'utf8');

    const run = runToolCli('region-diff-cli.ts', [
      '--reference',
      join(dir, 'reference-scaled-page-2.png'),
      '--output',
      join(dir, 'output-page-2.png'),
      '--regions-file',
      join(dir, 'visual-analysis.json'),
      '--page',
      '2',
      '--write',
      dir,
    ]);
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, 'region-diff-stats.json'), 'utf8')).toBe(pageOne);
    expect(JSON.parse(readFileSync(join(dir, 'region-diff-stats-page-2.json'), 'utf8')).page).toBe(2);
  });

  it('--page all refuses a page with regions and no image instead of skipping it', () => {
    const dir = revision({ page2Output: false });
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`page 2: ${join(dir, 'output-page-2.png')}`);
    expect(existsSync(join(dir, 'region-diff-stats.json'))).toBe(false);
  });

  it('--page all refuses a region on no page rather than leaving it out', () => {
    const dir = revision({
      regions: [
        { id: 'head', bounds: { x: 0, y: 0, w: 1, h: 1 } },
        { id: 'lost', page: 0, bounds: { x: 0, y: 0, w: 1, h: 1 } },
      ],
    });
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'all']);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/not a positive integer: lost/);
  });

  it('a one-page run keeps its JSON shape: no `page` on the entries, no `pages`', () => {
    const dir = revision();
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--json']);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout);
    expect(json).not.toHaveProperty('pages');
    expect(json.trespassers).toEqual([]);
    for (const region of json.regions) expect(region).not.toHaveProperty('page');
  });

  it('refuses a --page that is neither a number nor "all"', () => {
    const dir = revision();
    const run = runToolCli('region-diff-cli.ts', [...pageOneArgs(dir), '--page', 'every']);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/--page must be a positive integer or "all"/);
  });
});
