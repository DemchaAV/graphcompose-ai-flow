import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';

import {
  classifyPerceptual,
  deltaE2000,
  deltaE76,
  labChroma,
  linearRgbToLab,
  perceptualSimilarity,
  PERCEPTUAL_THRESHOLDS,
  srgbToLab,
  toGray,
} from '../src/perceptual.js';

function solidPage(width: number, height: number, rgba: [number, number, number, number]): PNG {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgba[0];
    png.data[i + 1] = rgba[1];
    png.data[i + 2] = rgba[2];
    png.data[i + 3] = rgba[3];
  }
  return png;
}

function paintRect(
  png: PNG,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgba: [number, number, number, number],
): void {
  for (let y = y0; y < y0 + h && y < png.height; y += 1) {
    for (let x = x0; x < x0 + w && x < png.width; x += 1) {
      const i = (y * png.width + x) * 4;
      png.data[i] = rgba[0];
      png.data[i + 1] = rgba[1];
      png.data[i + 2] = rgba[2];
      png.data[i + 3] = rgba[3];
    }
  }
}

/** A white page with one dark block, optionally shifted, optionally with a speckle of AA noise. */
function page(width: number, height: number, block: { x: number; y: number; w: number; h: number } | null, noise = 0): PNG {
  const png = new PNG({ width, height });
  png.data.fill(255);
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const inside = block && x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
      let v = inside ? 30 : 255;
      if (noise > 0 && rand() < noise) v = Math.max(0, Math.min(255, v + (rand() < 0.5 ? -40 : 40)));
      png.data[i] = v;
      png.data[i + 1] = v;
      png.data[i + 2] = v;
      png.data[i + 3] = 255;
    }
  }
  return png;
}

describe('perceptualSimilarity', () => {
  it('scores identical images 1 and classifies them IDENTICAL', () => {
    const a = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const b = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBe(1);
    expect(r.classification).toBe('IDENTICAL');
    expect(r.downsample).toBe(4);
  });

  it('forgives edge noise the pixel count would not', () => {
    // 4% of pixels perturbed by ±40: a pixel diff calls this several percent
    // of the page; the perceptual score barely moves.
    const a = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const b = page(256, 256, { x: 40, y: 40, w: 120, h: 60 }, 0.04);
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBeGreaterThan(PERCEPTUAL_THRESHOLDS.minor);
    expect(r.classification).toBe('MINOR');
  });

  it('a block in a different place scores low, and the worst window is where it moved', () => {
    const a = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const b = page(256, 256, { x: 40, y: 150, w: 120, h: 60 });
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBeLessThan(PERCEPTUAL_THRESHOLDS.major);
    expect(r.classification).toBe('CRITICAL');
    expect(r.worstWindow).not.toBeNull();
    // The worst window sits inside one of the two block positions.
    const ww = r.worstWindow as { x: number; y: number };
    const inOld = ww.y >= 32 && ww.y < 104;
    const inNew = ww.y >= 144 && ww.y < 216;
    expect(inOld || inNew).toBe(true);
  });

  it('a missing block scores between a moved one and identity', () => {
    const a = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const b = page(256, 256, null);
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBeLessThan(0.95);
    expect(r.ssim).toBeGreaterThan(0.3);
  });

  it('an image too small for one window is UNMEASURED, not IDENTICAL', () => {
    const a = page(30, 30, { x: 2, y: 2, w: 10, h: 10 });
    const b = page(30, 30, null);
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBeNull();
    expect(r.classification).toBe('UNMEASURED');
  });

  it('the trailing strip of a page whose size is not a multiple of the window still counts', () => {
    // 260 wide: 8 windows of 32 cover 256, and the block at x 256..260 is only
    // seen by the edge-anchored window.
    const a = page(260, 128, null);
    const b = page(260, 128, { x: 244, y: 40, w: 16, h: 40 });
    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBeLessThan(1);
    expect(r.worstWindow).not.toBeNull();
  });

  it('refuses images of different sizes', () => {
    expect(() => perceptualSimilarity(page(64, 64, null), page(32, 64, null))).toThrow(/differ/);
  });

  it('the thresholds are what classifyPerceptual reads', () => {
    expect(classifyPerceptual(1)).toBe('IDENTICAL');
    expect(classifyPerceptual(PERCEPTUAL_THRESHOLDS.minor)).toBe('MINOR');
    expect(classifyPerceptual(PERCEPTUAL_THRESHOLDS.major)).toBe('MAJOR');
    expect(classifyPerceptual(0.5)).toBe('CRITICAL');
  });

  it('rejects negative/non-integer dimensions and truncated RGBA buffers', () => {
    expect(() =>
      perceptualSimilarity(
        { width: -4, height: 32, data: new Uint8Array(0) },
        { width: -4, height: 32, data: new Uint8Array(0) },
      ),
    ).toThrow(/invalid/i);
    expect(() =>
      perceptualSimilarity(
        { width: 32.5, height: 32, data: new Uint8Array(32 * 32 * 4) },
        { width: 32.5, height: 32, data: new Uint8Array(32 * 32 * 4) },
      ),
    ).toThrow(/invalid/i);
    expect(() =>
      perceptualSimilarity(
        { width: 32, height: 32, data: new Uint8Array(100) },
        { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4) },
      ),
    ).toThrow(/buffer too small/i);
  });
});

describe('edge padding and UNMEASURED boundaries', () => {
  it('toGray uses ceil dimensions and an edge-anchored full last block', () => {
    const img = solidPage(259, 127, [180, 180, 180, 255]);
    const g = toGray(img.data, img.width, img.height, 4);
    expect(g.width).toBe(65);
    expect(g.height).toBe(32);
    // The trailing blocks hold only real pixels: no zero-padding darkening.
    expect(g.data[64]).toBeCloseTo(180, 4);
    expect(g.data[31 * 65 + 64]).toBeCloseTo(180, 4);

    // The last block on a non-multiple axis is anchored at the far edge
    // (columns 255..258 of 259), so one black trailing column is a quarter of
    // it, as it would be inside any interior block — not a third of a partial
    // block (170) and not a dropped column (255).
    const edge = solidPage(259, 4, [255, 255, 255, 255]);
    paintRect(edge, 258, 0, 1, 4, [0, 0, 0, 255]);
    const gEdge = toGray(edge.data, edge.width, edge.height, 4);
    expect(gEdge.data[64]).toBeCloseTo(255 * 0.75, 3);
    expect(gEdge.data[63]).toBeCloseTo(255, 4);

    // An image smaller than one block is one block over all of its pixels.
    const tiny = solidPage(3, 2, [180, 180, 180, 255]);
    const gTiny = toGray(tiny.data, tiny.width, tiny.height, 4);
    expect(gTiny.width).toBe(1);
    expect(gTiny.height).toBe(1);
    expect(gTiny.data[0]).toBeCloseTo(180, 4);

    const a4 = solidPage(1240, 1753, [255, 255, 255, 255]);
    const gA4 = toGray(a4.data, a4.width, a4.height, 4);
    expect(gA4.width).toBe(310);
    expect(gA4.height).toBe(439);
  });

  it('detects 1..3px right-edge defects on non-multiple widths', () => {
    for (const trailing of [1, 2, 3]) {
      const width = 256 + trailing;
      const height = 128;
      const ref = solidPage(width, height, [255, 255, 255, 255]);
      const out = solidPage(width, height, [255, 255, 255, 255]);
      paintRect(out, 256, 0, trailing, height, [0, 0, 0, 255]);

      const r = perceptualSimilarity(ref, out);
      expect(r.ssim).not.toBeNull();
      expect(r.ssim as number).toBeLessThan(0.95);
      expect(r.worstWindow).not.toBeNull();
      // Flush with the right edge, inside the image.
      expect(r.worstWindow?.x).toBe(width - 32);
      expect(r.worstWindow?.size).toBe(32);
      expect(r.color).not.toBeNull();
      expect(r.color?.maxDeltaE2000).toBeGreaterThan(3);
      expect(r.color?.worstWindow?.x).toBe(width - 32);
    }
  });

  it('detects 1..3px bottom-edge defects on non-multiple heights including 1240x1753', () => {
    for (const trailing of [1, 2, 3]) {
      const width = 128;
      const height = 124 + trailing;
      const ref = solidPage(width, height, [255, 255, 255, 255]);
      const out = solidPage(width, height, [255, 255, 255, 255]);
      paintRect(out, 0, 124, width, trailing, [0, 0, 0, 255]);

      const r = perceptualSimilarity(ref, out);
      expect(r.ssim).not.toBeNull();
      expect(r.ssim as number).toBeLessThan(0.95);
      expect(r.worstWindow?.y).toBe(height - 32);
      expect(r.color?.maxDeltaE2000).toBeGreaterThan(3);
      expect(r.color?.worstWindow?.y).toBe(height - 32);
    }

    // Standard 150-DPI A4: 1240x1753 has 1 trailing row (y = 1752).
    const refA4 = solidPage(1240, 1753, [255, 255, 255, 255]);
    const outA4 = solidPage(1240, 1753, [255, 255, 255, 255]);
    paintRect(outA4, 0, 1752, 1240, 1, [0, 0, 0, 255]);
    const rA4 = perceptualSimilarity(refA4, outA4);
    expect(rA4.ssim as number).toBeLessThan(1);
    expect(rA4.worstWindow?.y).toBe(1753 - 32);
    expect(rA4.color?.maxDeltaE2000).toBeGreaterThan(3);
    expect(rA4.color?.worstWindow?.y).toBe(1753 - 32);
  });

  it('weighs a trailing-edge pixel like an interior one, and a shared pixel at most twice', () => {
    // 1753 rows at downsample 4: row 1752 is the only row past the stride, the
    // edge-anchored block covers 1749..1752 and shares 1749..1751 with the
    // block before it. Measured without the blur, whose clamped edge is a
    // separate, older effect. A partial edge block averaged over its single
    // real row would score the 1px rule on row 1752 like a 4px band
    // (worst window 0.008, max deltaE2000 100, against 0.1147 and 6.36).
    const score = (row: number, blur = false) => {
      const ref = solidPage(1240, 1753, [255, 255, 255, 255]);
      const out = solidPage(1240, 1753, [255, 255, 255, 255]);
      paintRect(out, 0, row, 1240, 1, [0, 0, 0, 255]);
      return perceptualSimilarity(ref, out, { blur });
    };
    const interior = score(1700);
    const trailing = score(1752);
    const shared = score(1751);
    expect(trailing.ssim as number).toBeCloseTo(interior.ssim as number, 4);
    expect(trailing.worstWindow?.ssim as number).toBeCloseTo(interior.worstWindow?.ssim as number, 4);
    expect(trailing.color?.maxDeltaE2000 as number).toBeCloseTo(interior.color?.maxDeltaE2000 as number, 4);

    const deficit = (r: ReturnType<typeof perceptualSimilarity>) => 1 - (r.ssim as number);
    expect(deficit(shared)).toBeGreaterThanOrEqual(deficit(interior));
    expect(deficit(shared)).toBeLessThanOrEqual(2 * deficit(interior));

    // With the default blur too, every reported window lies inside the page.
    for (const r of [score(1752, true), score(1751, true), trailing, shared]) {
      expect((r.worstWindow?.y as number) + (r.worstWindow?.size as number)).toBeLessThanOrEqual(1753);
      expect((r.color?.worstWindow?.y as number) + (r.color?.worstWindow?.size as number)).toBeLessThanOrEqual(1753);
    }
  });

  it('detects an isoluminant color strip inside the trailing 3 right pixels', () => {
    const ref = solidPage(259, 127, [90, 90, 90, 255]);
    const out = solidPage(259, 127, [90, 90, 90, 255]);
    // Teal (0, 128, 128) has nearly the same BT.601 luminance (~89.7) as gray 90.
    paintRect(out, 256, 0, 3, 127, [0, 128, 128, 255]);

    const r = perceptualSimilarity(ref, out);
    expect(r.ssim).toBe(1);
    expect(r.color?.maxDeltaE2000).toBeGreaterThan(15);
    expect(r.color?.maxChromaDiff).toBeGreaterThan(10);
    expect(r.color?.worstWindow?.x).toBe(259 - 32);
  });

  it('preserves UNMEASURED whenever width or height is below window * downsample', () => {
    // 29, 30, 31 all have Math.ceil(dim / 4) === 8, so without an explicit
    // source-dimension check they would falsely measure as 1 window.
    for (const [w, h] of [
      [29, 29],
      [30, 30],
      [31, 31],
      [32, 31],
      [31, 64],
    ] as const) {
      const a = solidPage(w, h, [255, 255, 255, 255]);
      const b = solidPage(w, h, [0, 0, 0, 255]);
      const r = perceptualSimilarity(a, b);
      expect(r.ssim).toBeNull();
      expect(r.worstWindow).toBeNull();
      expect(r.color).toBeNull();
      expect(r.classification).toBe('UNMEASURED');
    }

    const rZero = perceptualSimilarity(
      { width: 0, height: 0, data: new Uint8Array(0) },
      { width: 0, height: 0, data: new Uint8Array(0) },
    );
    expect(rZero.ssim).toBeNull();
    expect(rZero.color).toBeNull();
    expect(rZero.classification).toBe('UNMEASURED');

    // Exact 32x32 at default downsample=4, window=8 IS measured.
    const a32 = solidPage(32, 32, [255, 255, 255, 255]);
    const b32 = solidPage(32, 32, [255, 255, 255, 255]);
    const r32 = perceptualSimilarity(a32, b32);
    expect(r32.ssim).toBe(1);
    expect(r32.classification).toBe('IDENTICAL');
    expect(r32.color).not.toBeNull();
    expect(r32.color?.meanDeltaE2000).toBe(0);

    // Custom options: downsample=2, window=8 -> threshold is 16px.
    const r15 = perceptualSimilarity(
      solidPage(15, 16, [255, 255, 255, 255]),
      solidPage(15, 16, [0, 0, 0, 255]),
      { downsample: 2, window: 8 },
    );
    expect(r15.classification).toBe('UNMEASURED');
    expect(r15.color).toBeNull();

    const r16 = perceptualSimilarity(
      solidPage(16, 16, [255, 255, 255, 255]),
      solidPage(16, 16, [255, 255, 255, 255]),
      { downsample: 2, window: 8 },
    );
    expect(r16.classification).toBe('IDENTICAL');
    expect(r16.color?.meanDeltaE2000).toBe(0);
  });
});

describe('CIE Lab, chroma, CIE76, and CIEDE2000 color metrics', () => {
  it('converts sRGB D65 reference colors accurately to CIE L*a*b*', () => {
    const black = srgbToLab(0, 0, 0);
    expect(black).toEqual({ L: 0, a: 0, b: 0 });

    const white = srgbToLab(255, 255, 255);
    expect(white.L).toBeCloseTo(100, 6);
    expect(white.a).toBeCloseTo(0, 6);
    expect(white.b).toBeCloseTo(0, 6);

    // All 256 neutral grays must have zero chroma.
    for (let v = 0; v <= 255; v += 1) {
      expect(labChroma(srgbToLab(v, v, v))).toBeLessThan(1e-10);
    }

    // Standard D65 sRGB primaries.
    const red = srgbToLab(255, 0, 0);
    expect(red.L).toBeCloseTo(53.2408, 3);
    expect(red.a).toBeCloseTo(80.0925, 3);
    expect(red.b).toBeCloseTo(67.2032, 3);

    const green = srgbToLab(0, 255, 0);
    expect(green.L).toBeCloseTo(87.7347, 3);
    expect(green.a).toBeCloseTo(-86.1827, 3);
    expect(green.b).toBeCloseTo(83.1793, 3);

    const blue = srgbToLab(0, 0, 255);
    expect(blue.L).toBeCloseTo(32.297, 3);
    expect(blue.a).toBeCloseTo(79.1875, 3);
    expect(blue.b).toBeCloseTo(-107.8602, 3);

    // Linear toe segment (sRGB <= 10) produces finite positive L*.
    const dark = srgbToLab(5, 5, 5);
    expect(dark.L).toBeGreaterThan(0);
    expect(dark.L).toBeLessThan(2);

    // Fractional and out-of-range inputs are handled cleanly without NaN.
    const midFrac = srgbToLab(127.5, 127.5, 127.5);
    expect(midFrac.L).toBeGreaterThan(53);
    expect(midFrac.L).toBeLessThan(54);
    expect(labChroma(midFrac)).toBeLessThan(1e-10);
    expect(srgbToLab(-10, -1, 0)).toEqual({ L: 0, a: 0, b: 0 });
    expect(srgbToLab(300, 260, 999).L).toBeCloseTo(100, 6);

    // Direct linearRgbToLab clamps negative channels to 0.
    expect(linearRgbToLab(-0.5, -0.1, 0)).toEqual({ L: 0, a: 0, b: 0 });
    expect(linearRgbToLab(1, 1, 1).L).toBeCloseTo(100, 6);
  });

  it('matches Sharma, Wu, Dalal (2005) Table 1 CIEDE2000 reference pairs', () => {
    const pairs: Array<[number, number, number, number, number, number, number]> = [
      // Blue-region rotation term RT
      [50.0, 2.6772, -79.7751, 50.0, 0.0, -82.7485, 2.0425],
      [50.0, 3.1571, -77.2803, 50.0, 0.0, -82.7485, 2.8615],
      [50.0, 2.8361, -74.0200, 50.0, 0.0, -82.7485, 3.4412],
      [50.0, -1.3802, -84.2814, 50.0, 0.0, -82.7485, 1.0000],
      [50.0, -1.1848, -84.8006, 50.0, 0.0, -82.7485, 1.0000],
      [50.0, -0.9009, -85.5211, 50.0, 0.0, -82.7485, 1.0000],
      // Zero-chroma handling (C1'*C2' === 0)
      [50.0, 0.0, 0.0, 50.0, -1.0, 2.0, 2.3669],
      [50.0, -1.0, 2.0, 50.0, 0.0, 0.0, 2.3669],
      // Hue-mean discontinuity near 180°
      [50.0, 2.4900, -0.0010, 50.0, -2.4900, 0.0009, 7.1792],
      [50.0, 2.4900, -0.0010, 50.0, -2.4900, 0.0010, 7.1792],
      [50.0, 2.4900, -0.0010, 50.0, -2.4900, 0.0011, 7.2195],
      [50.0, 2.4900, -0.0010, 50.0, -2.4900, 0.0012, 7.2195],
      [50.0, -0.0010, 2.4900, 50.0, 0.0009, -2.4900, 4.8045],
      [50.0, -0.0010, 2.4900, 50.0, 0.0010, -2.4900, 4.8045],
      [50.0, -0.0010, 2.4900, 50.0, 0.0011, -2.4900, 4.7461],
      // Hue wrap across 0°/360° and large differences
      [50.0, 2.5, 0.0, 50.0, 0.0, -2.5, 4.3065],
      [50.0, 2.5, 0.0, 73.0, 25.0, -18.0, 27.1492],
      [50.0, 2.5, 0.0, 61.0, -5.0, 29.0, 22.8977],
      [50.0, 2.5, 0.0, 56.0, -27.0, -3.0, 31.9030],
      [50.0, 2.5, 0.0, 58.0, 24.0, 15.0, 19.4535],
      [50.0, 2.5, 0.0, 50.0, 3.1736, 0.5854, 1.0000],
      [50.0, 2.5, 0.0, 50.0, 3.2972, 0.0, 1.0000],
      [50.0, 2.5, 0.0, 50.0, 1.8634, 0.5757, 1.0000],
      [50.0, 2.5, 0.0, 50.0, 3.2592, 0.3350, 1.0000],
      [60.2574, -34.0099, 36.2677, 60.4626, -34.1751, 39.4387, 1.2644],
      [63.0109, -31.0961, -5.8663, 62.8187, -29.7946, -4.0864, 1.2630],
      [61.2901, 3.7196, -5.3901, 61.4292, 2.2480, -4.9620, 1.8731],
      [35.0831, -44.1164, 3.7933, 35.0232, -40.0716, 1.5901, 1.8645],
      [22.7233, 20.0904, -46.6940, 23.0331, 14.9730, -42.5619, 2.0373],
      [36.4612, 47.8580, 18.3852, 36.2715, 50.5065, 21.2231, 1.4146],
      [90.8027, -2.0831, 1.4410, 91.1528, -1.6435, 0.0447, 1.4441],
      [90.9257, -0.5406, -0.9208, 88.6381, -0.8985, -0.7239, 1.5381],
      [6.7747, -0.2908, -2.4247, 5.8714, -0.0985, -2.2286, 0.6377],
      [2.0776, 0.0795, -1.1350, 0.9033, -0.0636, -0.5514, 0.9082],
    ];

    for (const [L1, a1, b1, L2, a2, b2, expected] of pairs) {
      const c1 = { L: L1, a: a1, b: b1 };
      const c2 = { L: L2, a: a2, b: b2 };
      expect(deltaE2000(c1, c2)).toBeCloseTo(expected, 4);
      // Symmetry
      expect(deltaE2000(c2, c1)).toBeCloseTo(expected, 4);
    }

    // Two achromatic colors (C1 = C2 = 0, L1 !== L2): black vs white has SL = 1 -> ΔE00 = 100.
    expect(deltaE2000({ L: 0, a: 0, b: 0 }, { L: 100, a: 0, b: 0 })).toBeCloseTo(100, 10);

    // Equal-chroma hue rotation: chromaDiff is 0, but deltaE2000 detects the hue swap.
    const cRed = { L: 50, a: 30, b: 0 };
    const cGreen = { L: 50, a: -30, b: 0 };
    expect(Math.abs(labChroma(cRed) - labChroma(cGreen))).toBe(0);
    expect(deltaE2000(cRed, cGreen)).toBeGreaterThan(30);

    // Identity and CIE76 Euclidean distance
    const sample = { L: 50, a: 20, b: -30 };
    expect(deltaE2000(sample, sample)).toBe(0);
    expect(deltaE76(sample, sample)).toBe(0);
    expect(deltaE76({ L: 50, a: 0, b: 0 }, { L: 53, a: 4, b: 0 })).toBeCloseTo(5, 10);
  });

  it('scores identical colored images 0 on every deltaE and chroma metric', () => {
    const a = solidPage(128, 128, [32, 145, 210, 255]);
    paintRect(a, 16, 16, 48, 48, [220, 60, 40, 255]);
    const b = solidPage(128, 128, [32, 145, 210, 255]);
    paintRect(b, 16, 16, 48, 48, [220, 60, 40, 255]);

    const r = perceptualSimilarity(a, b);
    expect(r.ssim).toBe(1);
    expect(r.classification).toBe('IDENTICAL');
    expect(r.color).toEqual({
      meanDeltaE2000: 0,
      p95DeltaE2000: 0,
      maxDeltaE2000: 0,
      meanDeltaE76: 0,
      maxDeltaE76: 0,
      meanChromaDiff: 0,
      p95ChromaDiff: 0,
      maxChromaDiff: 0,
      worstWindow: {
        deltaE2000: 0,
        deltaE76: 0,
        chromaDiff: 0,
        x: 0,
        y: 0,
        size: 32,
      },
    });
  });

  it('catches isoluminant full-page color swaps that luminance SSIM scores as 1', () => {
    // Teal (0, 128, 128) Y=89.728 vs red-orange (255, 23, 0) Y=89.746.
    const ref = solidPage(128, 128, [0, 128, 128, 255]);
    const out = solidPage(128, 128, [255, 23, 0, 255]);

    const r = perceptualSimilarity(ref, out);
    // Backward-compatible luminance SSIM fields remain intact.
    expect(r.ssim).toBe(1);
    expect(r.classification).toBe('IDENTICAL');

    const expectedDe00 = deltaE2000(srgbToLab(0, 128, 128), srgbToLab(255, 23, 0));
    const expectedDe76 = deltaE76(srgbToLab(0, 128, 128), srgbToLab(255, 23, 0));
    const expectedChroma = Math.abs(
      labChroma(srgbToLab(0, 128, 128)) - labChroma(srgbToLab(255, 23, 0)),
    );

    expect(r.color).not.toBeNull();
    expect(r.color?.meanDeltaE2000).toBeCloseTo(expectedDe00, 3);
    expect(r.color?.p95DeltaE2000).toBeCloseTo(expectedDe00, 3);
    expect(r.color?.maxDeltaE2000).toBeCloseTo(expectedDe00, 3);
    expect(r.color?.meanDeltaE76).toBeCloseTo(expectedDe76, 3);
    expect(r.color?.maxDeltaE76).toBeCloseTo(expectedDe76, 3);
    expect(r.color?.meanChromaDiff).toBeCloseTo(expectedChroma, 3);
    expect(r.color?.maxChromaDiff).toBeCloseTo(expectedChroma, 3);
  });

  it('localizes a localized isoluminant color block via p95 and worstWindow', () => {
    const ref = solidPage(256, 256, [255, 255, 255, 255]);
    const out = solidPage(256, 256, [255, 255, 255, 255]);
    paintRect(ref, 40, 40, 120, 60, [90, 90, 90, 255]);
    paintRect(out, 40, 40, 120, 60, [0, 128, 128, 255]);

    const r = perceptualSimilarity(ref, out);
    expect(r.ssim).toBe(1);
    expect(r.color).not.toBeNull();
    expect(r.color?.meanDeltaE2000).toBeGreaterThan(1);
    expect(r.color?.p95DeltaE2000).toBeGreaterThan(20);
    expect(r.color?.maxDeltaE2000).toBeGreaterThan(20);
    expect(r.color?.p95ChromaDiff).toBeGreaterThan(25);
    expect(r.color?.maxChromaDiff).toBeGreaterThan(25);
    expect(r.color?.worstWindow).not.toBeNull();
    const ww = r.color?.worstWindow as { x: number; y: number; deltaE2000: number; chromaDiff: number };
    expect(ww.x).toBeGreaterThanOrEqual(32);
    expect(ww.x).toBeLessThan(160);
    expect(ww.y).toBeGreaterThanOrEqual(32);
    expect(ww.y).toBeLessThan(100);
    expect(ww.deltaE2000).toBeGreaterThan(20);
    expect(ww.chromaDiff).toBeGreaterThan(25);
  });

  it('reports zero chromaDiff for achromatic grayscale differences while measuring deltaE', () => {
    const a = page(256, 256, { x: 40, y: 40, w: 120, h: 60 });
    const b = page(256, 256, null);
    const r = perceptualSimilarity(a, b);
    expect(r.color?.maxDeltaE2000).toBeGreaterThan(50);
    expect(r.color?.meanChromaDiff).toBe(0);
    expect(r.color?.p95ChromaDiff).toBe(0);
    expect(r.color?.maxChromaDiff).toBe(0);
  });

  it('supports blur: false and sanitizes non-finite or non-positive options', () => {
    const ref = solidPage(128, 128, [255, 255, 255, 255]);
    const out = solidPage(128, 128, [255, 255, 255, 255]);
    paintRect(out, 32, 32, 32, 32, [0, 128, 128, 255]);

    const rNoBlur = perceptualSimilarity(ref, out, { blur: false });
    expect(rNoBlur.blurred).toBe(false);
    const expectedDe00 = deltaE2000(srgbToLab(255, 255, 255), srgbToLab(0, 128, 128));
    expect(rNoBlur.color?.maxDeltaE2000).toBeCloseTo(expectedDe00, 3);
    expect(rNoBlur.color?.worstWindow).toEqual({
      deltaE2000: Math.round(expectedDe00 * 10000) / 10000,
      deltaE76: Math.round(deltaE76(srgbToLab(255, 255, 255), srgbToLab(0, 128, 128)) * 10000) / 10000,
      chromaDiff: Math.round(labChroma(srgbToLab(0, 128, 128)) * 10000) / 10000,
      x: 32,
      y: 32,
      size: 32,
    });

    // The color grid is blurred with the SSIM grid: one 4x4 dot, a single
    // downsampled block, spreads over its 3x3 neighbourhood and its peak drops.
    const dot = solidPage(128, 128, [255, 255, 255, 255]);
    paintRect(dot, 64, 64, 4, 4, [0, 128, 128, 255]);
    const dotSharp = perceptualSimilarity(ref, dot, { blur: false });
    const dotBlurred = perceptualSimilarity(ref, dot);
    expect(dotSharp.color?.maxDeltaE2000).toBeCloseTo(expectedDe00, 3);
    expect(dotBlurred.color?.maxDeltaE2000 as number).toBeLessThan((dotSharp.color?.maxDeltaE2000 as number) / 2);

    const rNan = perceptualSimilarity(ref, ref, { downsample: Number.NaN, window: Number.POSITIVE_INFINITY });
    expect(rNan.downsample).toBe(4);
    expect(rNan.window).toBe(8);
    expect(rNan.ssim).toBe(1);

    const rZero = perceptualSimilarity(ref, ref, { downsample: 0, window: -5 });
    expect(rZero.downsample).toBe(1);
    expect(rZero.window).toBe(2);
    expect(rZero.ssim).toBe(1);
  });
});
