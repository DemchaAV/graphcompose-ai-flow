/**
 * cropRegion.test.ts — one fractional rect, two pixel grids, corresponding
 * crops.
 *
 * The tool exists so a correction pass reads two crops instead of two pages.
 * That only works if the crops actually correspond: the same page fraction
 * must land on the same visual area of a 1024-wide reference and a 1240-wide
 * render. So the tests paint a known rectangle at a known fraction, crop at
 * that fraction on two different resolutions, and assert both crops are the
 * painted colour.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';

import { assertFractionalBounds, cropPng } from '../src/cropRegion.js';
import { paintedPng, runToolCli } from './helpers.js';

/** A width×height page, `base` coloured, with one `mark`-coloured rect at fractions. */
function page(
  width: number,
  height: number,
  frac: { x: number; y: number; w: number; h: number },
): Buffer {
  const png = new PNG({ width, height });
  const inMark = (px: number, py: number) =>
    px >= frac.x * width &&
    px < (frac.x + frac.w) * width &&
    py >= frac.y * height &&
    py < (frac.y + frac.h) * height;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const mark = inMark(x, y);
      png.data[at] = mark ? 200 : 30; // r
      png.data[at + 1] = mark ? 40 : 30; // g
      png.data[at + 2] = mark ? 40 : 30; // b
      png.data[at + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

const MARK = { x: 0.25, y: 0.5, w: 0.3, h: 0.2 };

function redShare(buffer: Buffer): number {
  const png = PNG.sync.read(buffer);
  let red = 0;
  let total = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    total += 1;
    if (png.data[i] > 100) red += 1;
  }
  return red / total;
}

describe('cropPng', () => {
  it('projects the same fraction onto different resolutions', () => {
    // Different pixel grids, the same page area. Zero padding makes the crop
    // exactly the mark, so both crops must be essentially all mark-coloured.
    for (const [width, height] of [
      [1024, 1536],
      [1240, 1753],
    ] as const) {
      const { png, result } = cropPng(page(width, height, MARK), MARK, 0);
      expect(result.imageWidth).toBe(width);
      expect(redShare(png)).toBeGreaterThan(0.95);
      expect(result.rect.w).toBeGreaterThan(0);
    }
  });

  it('padding brings surrounding context into frame', () => {
    // "Too close to the divider" needs the divider in the crop — an exact-edge
    // crop hides precisely the relationship being judged.
    const { png } = cropPng(page(1000, 1000, MARK), MARK, 0.05);
    const share = redShare(png);
    expect(share).toBeGreaterThan(0.4);
    expect(share).toBeLessThan(0.9); // the padding is visibly NOT mark-coloured
  });

  it('clamps padding at the page edge instead of failing', () => {
    const edge = { x: 0, y: 0, w: 0.2, h: 0.2 };
    const { result } = cropPng(page(500, 500, edge), edge, 0.1);
    expect(result.rect.x).toBe(0);
    expect(result.rect.y).toBe(0);
  });

  it('the reported rect is exactly what was cut', () => {
    const { png, result } = cropPng(page(800, 600, MARK), MARK, 0.02);
    const out = PNG.sync.read(png);
    expect(out.width).toBe(result.rect.w);
    expect(out.height).toBe(result.rect.h);
  });
});

describe('assertFractionalBounds', () => {
  it('refuses bounds that leave the unit square', () => {
    expect(() => assertFractionalBounds({ x: 0.9, y: 0, w: 0.2, h: 0.1 })).toThrow(/leave the page/);
    expect(() => assertFractionalBounds({ x: -0.1, y: 0, w: 0.2, h: 0.1 })).toThrow(/leave the page/);
  });

  it('refuses empty areas and non-numbers', () => {
    expect(() => assertFractionalBounds({ x: 0, y: 0, w: 0, h: 0.1 })).toThrow(/no area/);
    expect(() => assertFractionalBounds({ x: 0, y: 0, w: Number.NaN, h: 0.1 })).toThrow(/not a number/);
  });
});

// scale.ts shares the "one page area, many resolutions" contract, so its
// tests live beside the crop tests that rely on the same idea.
import { encodePng, scaleTo } from '../src/scale.js';

describe('scaleTo', () => {
  const solid = (width: number, height: number, value: number) => ({
    width,
    height,
    data: Buffer.alloc(width * height * 4, value),
  });

  it('hits the exact target dimensions', () => {
    const out = scaleTo(solid(1024, 1536, 128), 1240, 1753);
    expect(out.width).toBe(1240);
    expect(out.height).toBe(1753);
    expect(out.data.length).toBe(1240 * 1753 * 4);
  });

  it('a solid image stays solid — no edge artifacts from the sampler', () => {
    const out = scaleTo(solid(100, 100, 77), 173, 91);
    for (let i = 0; i < out.data.length; i += 1) {
      expect(out.data[i]).toBe(77);
    }
  });

  it('same size returns the source untouched', () => {
    const source = solid(50, 50, 10);
    expect(scaleTo(source, 50, 50)).toBe(source);
  });

  it('a horizontal gradient stays monotone after downscale', () => {
    // Bilinear must not reorder values; a broken sampler shows up as ripples.
    const width = 200;
    const source = { width, height: 4, data: Buffer.alloc(width * 4 * 4) };
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        source.data[at] = source.data[at + 1] = source.data[at + 2] = Math.round((x / (width - 1)) * 255);
        source.data[at + 3] = 255;
      }
    }
    const out = scaleTo(source, 60, 4);
    for (let x = 1; x < 60; x += 1) {
      expect(out.data[x * 4]).toBeGreaterThanOrEqual(out.data[(x - 1) * 4]);
    }
  });

  it('encodePng produces a decodable PNG of the same dimensions', () => {
    const buffer = encodePng(scaleTo(solid(30, 20, 200), 60, 40));
    const decoded = PNG.sync.read(buffer);
    expect(decoded.width).toBe(60);
    expect(decoded.height).toBe(40);
  });

  it('refuses nonsense dimensions', () => {
    expect(() => scaleTo(solid(10, 10, 0), 0, 5)).toThrow(/cannot scale/);
    expect(() => scaleTo(solid(10, 10, 0), 5.5 as number, 5)).toThrow(/cannot scale/);
  });
});

describe('crop-region CLI on a multi-page revision', () => {
  // Every image a different solid colour, so a crop says which file it came from.
  const COLOUR = {
    output: [255, 255, 255],
    outputPage2: [0, 0, 0],
    scaled: [255, 0, 0],
    scaledPage2: [0, 0, 255],
    projectReference: [255, 255, 0],
    projectReferencePage2: [0, 255, 0],
  } as const satisfies Record<string, [number, number, number]>;

  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** `<root>/project/revisions/r1`, beside `<root>/project/reference`. */
  function revision(files: Array<keyof typeof COLOUR>, regions: unknown[] | string): string {
    const root = mkdtempSync(join(tmpdir(), 'crop-region-cli-'));
    roots.push(root);
    const rev = join(root, 'project', 'revisions', 'r1');
    const reference = join(root, 'project', 'reference');
    mkdirSync(rev, { recursive: true });
    mkdirSync(reference, { recursive: true });
    const where: Record<keyof typeof COLOUR, string> = {
      output: join(rev, 'output.png'),
      outputPage2: join(rev, 'output-page-2.png'),
      scaled: join(rev, 'reference-scaled.png'),
      scaledPage2: join(rev, 'reference-scaled-page-2.png'),
      projectReference: join(reference, 'reference.png'),
      projectReferencePage2: join(reference, 'reference-page-2.png'),
    };
    for (const file of files) {
      const [r, g, b] = COLOUR[file];
      writeFileSync(where[file], paintedPng(50, 50, () => [r, g, b]));
    }
    writeFileSync(
      join(rev, 'visual-analysis.json'),
      typeof regions === 'string' ? regions : JSON.stringify({ regions }),
    );
    return rev;
  }

  const firstPixel = (path: string) => [...PNG.sync.read(readFileSync(path)).data.subarray(0, 3)];

  const BOUNDS = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
  const ALL: Array<keyof typeof COLOUR> = [
    'output',
    'outputPage2',
    'scaled',
    'scaledPage2',
    'projectReference',
    'projectReferencePage2',
  ];

  it('cuts a page-2 region from page 2\'s images, not page 1\'s', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont']);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout);
    expect(json.page).toBe(2);
    // The page is in the crop's name, so page 1's crop of the same id survives.
    expect(json.crops.output.path).toBe(join(rev, 'crops', 'cont-page-2-output.png'));
    expect(firstPixel(json.crops.output.path)).toEqual([...COLOUR.outputPage2]);
    expect(firstPixel(json.crops.reference.path)).toEqual([...COLOUR.scaledPage2]);
  });

  it('falls back to the project\'s reference-page-N.png when no scaled copy of the page exists', () => {
    const rev = revision(
      ['output', 'outputPage2', 'scaled', 'projectReference', 'projectReferencePage2'],
      [{ id: 'cont', page: 2, bounds: BOUNDS }],
    );
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont']);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.reference.path)).toEqual([...COLOUR.projectReferencePage2]);
  });

  it('never falls back to page 1\'s images for a page-2 region', () => {
    const rev = revision(['output', 'scaled', 'projectReference'], [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont']);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/neither a reference nor an output image was found .* \(page 2\)/);
  });

  it('cuts a page-1 region, or one with no page, exactly as before, with no `page` in the output', () => {
    const rev = revision(ALL, [
      { id: 'head', bounds: BOUNDS },
      { id: 'body', page: 1, bounds: BOUNDS },
    ]);
    for (const region of ['head', 'body']) {
      const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', region]);
      expect(run.status).toBe(0);
      const json = JSON.parse(run.stdout);
      expect(Object.keys(json)).toEqual(['region', 'bounds', 'pad', 'crops']);
      expect(firstPixel(json.crops.output.path)).toEqual([...COLOUR.output]);
      expect(firstPixel(json.crops.reference.path)).toEqual([...COLOUR.scaled]);
    }
  });

  it('takes the page from the analysis even when --bounds overrides the rectangle', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 2 }]);
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont', '--bounds', '0,0,0.5,0.5']);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.output.path)).toEqual([...COLOUR.outputPage2]);
  });

  it('reads an explicit page-1 --reference as page 1\'s name and crops page N\'s file', () => {
    // The analyse stage documents `--reference <project>/reference/reference.png`.
    const rev = revision(ALL, [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const reference = join(rev, '..', '..', 'reference', 'reference.png');
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont', '--reference', reference]);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout);
    expect(firstPixel(json.crops.reference.path)).toEqual([...COLOUR.projectReferencePage2]);
    expect(firstPixel(json.crops.output.path)).toEqual([...COLOUR.outputPage2]);
  });

  it('uses an explicit path that already names page N as given', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', [
      '--revision',
      rev,
      '--region',
      'cont',
      '--output',
      join(rev, 'output-page-2.png'),
    ]);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.output.path)).toEqual([...COLOUR.outputPage2]);
  });

  it('refuses an explicit page-1 path for a page-N region when page N\'s file is missing', () => {
    const rev = revision(['output', 'scaled', 'scaledPage2'], [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', [
      '--revision',
      rev,
      '--region',
      'cont',
      '--output',
      join(rev, 'output.png'),
    ]);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/the region is on page 2, and --output .*output\.png names another page/);
  });

  it('with --bounds, an analysis that is not an object still crops page 1, as it always did', () => {
    const rev = revision(ALL, 'null');
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'x', '--bounds', '0,0,0.5,0.5']);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.output.path)).toEqual([...COLOUR.output]);
    const noBounds = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'x']);
    expect(noBounds.status).toBe(1);
    expect(noBounds.stderr).toMatch(/has no bounds in visual-analysis\.json/);
  });

  it('refuses an id that is on two pages unless --page says which', () => {
    const rev = revision(ALL, [
      { id: 'header', bounds: BOUNDS },
      { id: 'header', page: 2, bounds: { x: 0, y: 0, w: 0.5, h: 0.5 } },
    ]);
    const bare = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'header']);
    expect(bare.status).toBe(1);
    expect(bare.stderr).toMatch(/is on pages 1, 2 of visual-analysis\.json; pass --page/);

    const two = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'header', '--page', '2']);
    expect(two.status).toBe(0);
    const json = JSON.parse(two.stdout);
    expect(json.page).toBe(2);
    expect(json.bounds).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });
    expect(firstPixel(json.crops.output.path)).toEqual([...COLOUR.outputPage2]);

    const one = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'header', '--page', '1']);
    expect(one.status).toBe(0);
    expect(Object.keys(JSON.parse(one.stdout))).toEqual(['region', 'bounds', 'pad', 'crops']);
    expect(firstPixel(JSON.parse(one.stdout).crops.output.path)).toEqual([...COLOUR.output]);
  });

  it('refuses a --page that is not a positive integer as usage', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    for (const page of ['0', '1.5', 'two']) {
      const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont', '--page', page]);
      expect(run.status).toBe(2);
      expect(run.stderr).toMatch(/--page takes a positive integer/);
    }
  });

  it('refuses an explicit page-N path that does not exist instead of cropping one side', () => {
    const rev = revision(['output', 'outputPage2', 'scaled'], [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', [
      '--revision',
      rev,
      '--region',
      'cont',
      '--reference',
      join(rev, 'reference-scaled-page-2.png'),
    ]);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/--reference .*reference-scaled-page-2\.png does not exist/);
  });

  it('reads the page in an explicit file name regardless of case', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 2, bounds: BOUNDS }]);
    const upper = join(rev, 'SHOT-PAGE-2.png');
    writeFileSync(upper, readFileSync(join(rev, 'output-page-2.png')));
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont', '--output', upper]);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.output.path)).toEqual([...COLOUR.outputPage2]);
  });

  it('refuses a region whose page is not a positive integer instead of cropping page 1', () => {
    const rev = revision(ALL, [{ id: 'cont', page: 0, bounds: BOUNDS }]);
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'cont']);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/has page 0 in visual-analysis\.json; a page is a positive integer/);
  });

  it('with --bounds, an analysis that does not parse still crops page 1, as it always did', () => {
    const rev = revision(ALL, '{ not json');
    const run = runToolCli('crop-region-cli.ts', ['--revision', rev, '--region', 'x', '--bounds', '0,0,0.5,0.5']);
    expect(run.status).toBe(0);
    expect(firstPixel(JSON.parse(run.stdout).crops.output.path)).toEqual([...COLOUR.output]);
  });
});
