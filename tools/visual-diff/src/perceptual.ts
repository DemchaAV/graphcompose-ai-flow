/**
 * A perceptual similarity beside the pixel count.
 *
 * ## Why
 *
 * The pixel count against a rasterised design reference is never zero and is
 * mostly glyph anti-aliasing: every one of fifty real revisions classified
 * CRITICAL on it (5.2%–12.5% of the page), including the ones approved as
 * finished, so the classification carried no information and every review
 * said so in prose. What a person sees when they call a render "close" is
 * structure — the same blocks in the same places at the same weight — which
 * the pixel count cannot separate from a different hinting of the same glyph.
 *
 * This computes that: both images to luminance, downsampled by block mean so
 * a glyph edge becomes a smear of the same grey on both sides, lightly
 * blurred, then the structural similarity (SSIM) over 8x8 windows, averaged.
 * Identical pages score 1; the same layout in a substituted typeface scores
 * high; a block in the wrong place or missing scores low.
 *
 * Luminance cannot see a colour swap at equal brightness, so the same grid
 * (in linear light, blurred the same way) also yields CIE L*a*b* colour
 * differences — CIEDE2000, CIE76 and chroma — under `color`. They are reported
 * beside the SSIM and do not change its classification.
 *
 * It is a second signal, not a replacement. The pixel diff still localises
 * (region-diff, the diff image); this says how far the page is, in the sense
 * a reader means. Thresholds are provisional and stated as such — see
 * `classifyPerceptual`.
 */

export interface PerceptualOptions {
  /** Block size for the downsample. Default 4: a 1240x1753 page becomes 310x439 (the trailing row is measured, in an edge-anchored block). */
  downsample?: number;
  /** Apply one 3x3 box blur after downsampling. Default true. */
  blur?: boolean;
  /** SSIM window edge, in downsampled pixels. Default 8. */
  window?: number;
}

export type PerceptualClassification = 'IDENTICAL' | 'MINOR' | 'MAJOR' | 'CRITICAL' | 'UNMEASURED';

/** A color in the CIE 1976 L*a*b* space (D65 2° standard observer). */
export interface LabColor {
  L: number;
  a: number;
  b: number;
}

/** The window with the largest mean CIEDE2000 color difference, in full-resolution pixels. */
export interface ColorWorstWindow {
  /** Mean CIEDE2000 ΔE over the window. */
  deltaE2000: number;
  /** Mean CIE76 ΔE over the window. */
  deltaE76: number;
  /** Mean absolute chroma difference |C*_ref - C*_out| over the window. */
  chromaDiff: number;
  /** Top-left x coordinate in full-resolution pixels. */
  x: number;
  /** Top-left y coordinate in full-resolution pixels. */
  y: number;
  /** Nominal window edge in full-resolution pixels. */
  size: number;
}

/**
 * Additive CIE L*a*b* color difference and chroma metrics computed over the
 * same downsampled grid as SSIM, so isoluminant color swaps (which luminance
 * SSIM scores as 1.0) are measured and localised.
 */
export interface PerceptualColorMetrics {
  /** Mean CIEDE2000 ΔE across all downsampled blocks. */
  meanDeltaE2000: number;
  /** 95th-percentile (nearest-rank) CIEDE2000 ΔE across all downsampled blocks. */
  p95DeltaE2000: number;
  /** Maximum CIEDE2000 ΔE across all downsampled blocks. */
  maxDeltaE2000: number;
  /** Mean CIE76 ΔE across all downsampled blocks. */
  meanDeltaE76: number;
  /** Maximum CIE76 ΔE across all downsampled blocks. */
  maxDeltaE76: number;
  /** Mean absolute chroma difference |C*_ref - C*_out| where C* = sqrt(a*^2 + b*^2). */
  meanChromaDiff: number;
  /** 95th-percentile (nearest-rank) absolute chroma difference across all downsampled blocks. */
  p95ChromaDiff: number;
  /** Maximum absolute chroma difference across all downsampled blocks. */
  maxChromaDiff: number;
  /** Window with the highest mean CIEDE2000 ΔE, in full-resolution pixels. */
  worstWindow: ColorWorstWindow | null;
}

export interface PerceptualResult {
  /**
   * Mean SSIM over the windows, in [0, 1] — or null when the image is too
   * small to hold one window after the downsample (under 32 source pixels on
   * a side at the defaults), in which case the classification is UNMEASURED.
   * A crop that cannot be measured must not read as IDENTICAL.
   */
  ssim: number | null;
  /**
   * The worst window, so a page that is right everywhere but one block still says so.
   * Coordinates are in full-resolution pixels and `size` is `window * downsample`;
   * the box always lies inside the image (an edge-anchored window on a
   * non-multiple dimension is reported flush with the right/bottom edge, a box
   * that contains every source pixel the window measured).
   */
  worstWindow: { ssim: number; x: number; y: number; size: number } | null;
  downsample: number;
  blurred: boolean;
  window: number;
  classification: PerceptualClassification;
  /**
   * Additive CIE Lab ΔE (CIEDE2000 and CIE76) and chroma difference metrics
   * over the same downsampled grid, or null when the image is UNMEASURED.
   */
  color?: PerceptualColorMetrics | null;
}

/**
 * Provisional thresholds, read off the audited corpus and named as such: a
 * run should quote the number, and a threshold nobody has measured against a
 * person's judgement should not end a loop.
 *
 * The distribution they were read off (50 revisions, reference-scaled vs
 * output, pixel mismatch 5–12% on every one): the invoices approved as
 * finished sit at 0.93–0.95; proposals with a substituted face and a wrong
 * card at 0.88–0.92; a poster built at a different aspect at 0.64; a one-page
 * render measured against page 1 of a two-page reference at 0.44–0.55. The
 * pixel count ordered none of that.
 */
export const PERCEPTUAL_THRESHOLDS = Object.freeze({
  identical: 0.999,
  minor: 0.93,
  major: 0.8,
});

export function classifyPerceptual(ssim: number): PerceptualClassification {
  if (ssim >= PERCEPTUAL_THRESHOLDS.identical) return 'IDENTICAL';
  if (ssim >= PERCEPTUAL_THRESHOLDS.minor) return 'MINOR';
  if (ssim >= PERCEPTUAL_THRESHOLDS.major) return 'MAJOR';
  return 'CRITICAL';
}

const INV_255 = 1 / 255;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const POW25_7 = 6_103_515_625; // 25^7, exact in IEEE-754 float64

// High-precision 7-digit D65 sRGB -> XYZ matrix derived from IEC 61966-2-1
// primaries (Lindbloom / CSS Color 4).
const M_XR = 0.4124564;
const M_XG = 0.3575761;
const M_XB = 0.1804375;
const M_YR = 0.2126729;
const M_YG = 0.7151522;
const M_YB = 0.0721750;
const M_ZR = 0.0193339;
const M_ZG = 0.1191920;
const M_ZB = 0.9503041;

// D65 reference white point defined as the exact matrix row sums so sRGB white
// maps to exact L*=100, a*=0, b*=0 and every neutral gray has zero chroma drift.
const D65_XN = M_XR + M_XG + M_XB;
const D65_YN = M_YR + M_YG + M_YB;
const D65_ZN = M_ZR + M_ZG + M_ZB;

// Exact rational constants for the CIE 1976 L*a*b* transfer function.
const LAB_EPSILON = 216 / 24389; // (6/29)^3
const LAB_KAPPA = 24389 / 27; // (29/3)^3

/** IEC 61966-2-1 sRGB [0..1] -> linear light [0..1]. */
function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Exact IEC 61966-2-1 sRGB byte [0..255] -> linear light [0..1] lookup table. */
const SRGB_TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i += 1) {
  SRGB_TO_LINEAR[i] = srgbChannelToLinear(i * INV_255);
}

function labTransfer(t: number): number {
  return t > LAB_EPSILON ? Math.cbrt(t) : (LAB_KAPPA * t + 16) / 116;
}

function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

function round4(v: number): number {
  const r = Math.round(v * 10000) / 10000;
  return r === 0 ? 0 : r;
}

/**
 * Convert linear-light RGB channels (nominally in [0..1]) to CIE 1976 L*a*b*
 * under D65 (IEC 61966-2-1 RGB -> XYZ matrix).
 */
export function linearRgbToLab(r: number, g: number, b: number): LabColor {
  const lr = Math.max(0, r);
  const lg = Math.max(0, g);
  const lb = Math.max(0, b);
  const X = M_XR * lr + M_XG * lg + M_XB * lb;
  const Y = M_YR * lr + M_YG * lg + M_YB * lb;
  const Z = M_ZR * lr + M_ZG * lg + M_ZB * lb;
  const fx = labTransfer(X / D65_XN);
  const fy = labTransfer(Y / D65_YN);
  const fz = labTransfer(Z / D65_ZN);
  return {
    L: normalizeZero(116 * fy - 16),
    a: normalizeZero(500 * (fx - fy)),
    b: normalizeZero(200 * (fy - fz)),
  };
}

/**
 * Convert an 8-bit sRGB color (each channel in [0..255]) to CIE 1976 L*a*b*
 * via IEC 61966-2-1 linearization and D65 CIE XYZ.
 */
export function srgbToLab(r: number, g: number, b: number): LabColor {
  const toLinear = (v: number): number => {
    const clamped = Math.min(255, Math.max(0, v));
    const idx = Math.trunc(clamped);
    return idx === clamped
      ? (SRGB_TO_LINEAR[idx] ?? 0)
      : srgbChannelToLinear(clamped * INV_255);
  };
  return linearRgbToLab(toLinear(r), toLinear(g), toLinear(b));
}

/** CIE Lab chroma `C* = sqrt(a*^2 + b*^2)`. */
export function labChroma(lab: LabColor): number {
  return Math.hypot(lab.a, lab.b);
}

/** CIE76 Euclidean color difference in CIE L*a*b* space. */
export function deltaE76(c1: LabColor, c2: LabColor): number {
  return Math.hypot(c1.L - c2.L, c1.a - c2.a, c1.b - c2.b);
}

function hueAngleDeg(aPrime: number, b: number): number {
  if (aPrime === 0 && b === 0) return 0;
  let deg = Math.atan2(b, aPrime) * RAD_TO_DEG;
  if (deg < 0) deg += 360;
  return deg >= 360 || deg === 0 ? 0 : deg;
}

/**
 * CIEDE2000 perceptual color difference (Sharma, Wu, Dalal 2005) with
 * standard parametric weights kL = kC = kH = 1.
 */
export function deltaE2000(c1: LabColor, c2: LabColor): number {
  if (c1.L === c2.L && c1.a === c2.a && c1.b === c2.b) return 0;

  const C1 = Math.hypot(c1.a, c1.b);
  const C2 = Math.hypot(c2.a, c2.b);
  const avgC = 0.5 * (C1 + C2);
  const avgC7 = Math.pow(avgC, 7);
  const G = 0.5 * (1 - Math.sqrt(avgC7 / (avgC7 + POW25_7)));

  const a1p = (1 + G) * c1.a;
  const a2p = (1 + G) * c2.a;
  const C1p = Math.hypot(a1p, c1.b);
  const C2p = Math.hypot(a2p, c2.b);
  const h1p = hueAngleDeg(a1p, c1.b);
  const h2p = hueAngleDeg(a2p, c2.b);

  const dLp = c2.L - c1.L;
  const dCp = C2p - C1p;
  const C1pC2p = C1p * C2p;

  let dhp: number;
  if (C1pC2p === 0) {
    dhp = 0;
  } else {
    const diff = h2p - h1p;
    if (Math.abs(diff) <= 180) dhp = diff;
    else if (diff > 180) dhp = diff - 360;
    else dhp = diff + 360;
  }
  const dHp = 2 * Math.sqrt(C1pC2p) * Math.sin(0.5 * dhp * DEG_TO_RAD);

  const avgLp = 0.5 * (c1.L + c2.L);
  const avgCp = 0.5 * (C1p + C2p);

  let avghp: number;
  if (C1pC2p === 0) {
    avghp = h1p + h2p;
  } else if (Math.abs(h1p - h2p) <= 180) {
    avghp = 0.5 * (h1p + h2p);
  } else if (h1p + h2p < 360) {
    avghp = 0.5 * (h1p + h2p + 360);
  } else {
    avghp = 0.5 * (h1p + h2p - 360);
  }

  const T =
    1 -
    0.17 * Math.cos((avghp - 30) * DEG_TO_RAD) +
    0.24 * Math.cos(2 * avghp * DEG_TO_RAD) +
    0.32 * Math.cos((3 * avghp + 6) * DEG_TO_RAD) -
    0.20 * Math.cos((4 * avghp - 63) * DEG_TO_RAD);

  const dTheta = 30 * Math.exp(-Math.pow((avghp - 275) / 25, 2));
  const avgCp7 = Math.pow(avgCp, 7);
  const RC = 2 * Math.sqrt(avgCp7 / (avgCp7 + POW25_7));

  const lpMinus50Sq = (avgLp - 50) * (avgLp - 50);
  const SL = 1 + (0.015 * lpMinus50Sq) / Math.sqrt(20 + lpMinus50Sq);
  const SC = 1 + 0.045 * avgCp;
  const SH = 1 + 0.015 * avgCp * T;
  const RT = -Math.sin(2 * dTheta * DEG_TO_RAD) * RC;

  const tL = dLp / SL;
  const tC = dCp / SC;
  const tH = dHp / SH;
  return Math.sqrt(Math.max(0, tL * tL + tC * tC + tH * tH + RT * tC * tH));
}

interface Gray {
  width: number;
  height: number;
  data: Float32Array;
}

interface LinearRgbPlanes {
  width: number;
  height: number;
  r: Float64Array;
  g: Float64Array;
  b: Float64Array;
}

/**
 * Window origins on the stride, plus one anchored at the far edge when the
 * dimension is not a multiple of the window — otherwise the trailing strip
 * never contributes to any score, and a page's right margin and footer line
 * sit right there.
 */
function windowOrigins(extent: number, window: number): number[] {
  const out: number[] = [];
  for (let o = 0; o + window <= extent; o += window) out.push(o);
  if (extent >= window && (out.length === 0 || (out[out.length - 1] ?? 0) + window < extent)) {
    out.push(extent - window);
  }
  return out;
}

/**
 * First source pixel of block `index` on an axis of `extent` pixels split into
 * `step`-pixel blocks on a `Math.ceil(extent / step)` grid.
 *
 * Blocks sit on the stride, except the last one on a non-multiple extent: it
 * is anchored at the far edge (`extent - step`), overlapping the block before
 * it, so the trailing 1..(step - 1) pixels are measured inside a full
 * `step`-pixel block, each at the weight of an interior pixel. The pixels the
 * two last blocks share are counted in both: at most twice per axis (four
 * times in the corner), and the blur's clamped edge adds to that near the
 * edge. A partial block averaged over only its real pixels would instead give
 * a trailing pixel up to `step` times the weight of an interior one — a 1px
 * rule on the last row of an A4 page would read like a 4px band. An extent
 * shorter than one block keeps a single block over all of it.
 */
function blockStart(index: number, step: number, extent: number): number {
  return Math.max(0, Math.min(index * step, extent - step));
}

/**
 * RGBA → luminance, downsampled by exact block mean.
 *
 * Uses `Math.ceil(dim / factor)` blocks so the trailing 1..(factor - 1)
 * columns/rows on non-multiple dimensions are measured rather than silently
 * dropped; the last block on such an axis is edge-anchored (see `blockStart`).
 * Reads RGB channels directly (alpha is ignored, assuming opaque rendered pages).
 */
export function toGray(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  factor: number,
): Gray {
  const step = Math.max(1, Math.floor(factor));
  const w = Math.max(1, Math.ceil(width / step));
  const h = Math.max(1, Math.ceil(height / step));
  const out = new Float32Array(w * h);
  for (let by = 0; by < h; by += 1) {
    const yStart = blockStart(by, step, height);
    const yEnd = Math.min(height, yStart + step);
    for (let bx = 0; bx < w; bx += 1) {
      const xStart = blockStart(bx, step, width);
      const xEnd = Math.min(width, xStart + step);
      let sum = 0;
      let n = 0;
      for (let y = yStart; y < yEnd; y += 1) {
        for (let x = xStart; x < xEnd; x += 1) {
          const i = (y * width + x) * 4;
          sum += 0.299 * (rgba[i] ?? 0) + 0.587 * (rgba[i + 1] ?? 0) + 0.114 * (rgba[i + 2] ?? 0);
          n += 1;
        }
      }
      out[by * w + bx] = n > 0 ? sum / n : 0;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * RGBA → downsampled linear-light RGB planes by exact block mean, on the same
 * `Math.ceil(dim / factor)` grid with the same edge-anchored last block as `toGray`.
 * Reads RGB channels directly (alpha is ignored, assuming opaque rendered pages).
 */
function toLinearRgb(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  factor: number,
): LinearRgbPlanes {
  const step = Math.max(1, Math.floor(factor));
  const w = Math.max(1, Math.ceil(width / step));
  const h = Math.max(1, Math.ceil(height / step));
  const size = w * h;
  const r = new Float64Array(size);
  const g = new Float64Array(size);
  const b = new Float64Array(size);
  for (let by = 0; by < h; by += 1) {
    const yStart = blockStart(by, step, height);
    const yEnd = Math.min(height, yStart + step);
    for (let bx = 0; bx < w; bx += 1) {
      const xStart = blockStart(bx, step, width);
      const xEnd = Math.min(width, xStart + step);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let n = 0;
      for (let y = yStart; y < yEnd; y += 1) {
        for (let x = xStart; x < xEnd; x += 1) {
          const i = (y * width + x) * 4;
          sr += SRGB_TO_LINEAR[rgba[i] ?? 0] ?? 0;
          sg += SRGB_TO_LINEAR[rgba[i + 1] ?? 0] ?? 0;
          sb += SRGB_TO_LINEAR[rgba[i + 2] ?? 0] ?? 0;
          n += 1;
        }
      }
      const dst = by * w + bx;
      if (n > 0) {
        const inv = 1 / n;
        r[dst] = sr * inv;
        g[dst] = sg * inv;
        b[dst] = sb * inv;
      }
    }
  }
  return { width: w, height: h, r, g, b };
}

/** One 3x3 box blur, edges clamped. */
export function boxBlur(g: Gray): Gray {
  const { width, height, data } = g;
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += data[yy * width + xx] ?? 0;
          n += 1;
        }
      }
      out[y * width + x] = sum / n;
    }
  }
  return { width, height, data: out };
}

function boxBlurPlane(data: Float64Array, width: number, height: number): Float64Array {
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += data[yy * width + xx] ?? 0;
        }
      }
      out[y * width + x] = sum / 9;
    }
  }
  return out;
}

function boxBlurRgb(planes: LinearRgbPlanes): LinearRgbPlanes {
  return {
    width: planes.width,
    height: planes.height,
    r: boxBlurPlane(planes.r, planes.width, planes.height),
    g: boxBlurPlane(planes.g, planes.width, planes.height),
    b: boxBlurPlane(planes.b, planes.width, planes.height),
  };
}

/**
 * Mean SSIM over non-overlapping windows, with the worst window named.
 *
 * The standard constants (K1 = 0.01, K2 = 0.03, L = 255).
 */
export function ssimWindows(a: Gray, b: Gray, window: number): { mean: number; worst: PerceptualResult['worstWindow'] } {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`ssim: images differ in size (${a.width}x${a.height} vs ${b.width}x${b.height})`);
  }
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let total = 0;
  let count = 0;
  let worst: PerceptualResult['worstWindow'] = null;
  const ys = windowOrigins(a.height, window);
  const xs = windowOrigins(a.width, window);
  for (const wy of ys) {
    for (const wx of xs) {
      let ma = 0;
      let mb = 0;
      const n = window * window;
      for (let y = 0; y < window; y += 1) {
        for (let x = 0; x < window; x += 1) {
          const i = (wy + y) * a.width + (wx + x);
          ma += a.data[i] ?? 0;
          mb += b.data[i] ?? 0;
        }
      }
      ma /= n;
      mb /= n;
      let va = 0;
      let vb = 0;
      let cov = 0;
      for (let y = 0; y < window; y += 1) {
        for (let x = 0; x < window; x += 1) {
          const i = (wy + y) * a.width + (wx + x);
          const da = (a.data[i] ?? 0) - ma;
          const db = (b.data[i] ?? 0) - mb;
          va += da * da;
          vb += db * db;
          cov += da * db;
        }
      }
      va /= n - 1;
      vb /= n - 1;
      cov /= n - 1;
      const s = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      total += s;
      count += 1;
      if (!worst || s < worst.ssim) worst = { ssim: s, x: wx, y: wy, size: window };
    }
  }
  if (count === 0) return { mean: 1, worst: null };
  return { mean: total / count, worst };
}

/** Nearest-rank 95th percentile (mutates `values` by sorting in place). */
function percentile95InPlace(values: Float64Array): number {
  const n = values.length;
  if (n === 0) return 0;
  values.sort();
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return values[idx] ?? 0;
}

/**
 * A window's origin on the downsampled grid, back in full-resolution pixels,
 * clamped so the `window * downsample` box stays inside an `extent`-pixel axis.
 * On a non-multiple extent the last grid window ends on the edge-anchored block
 * (`blockStart`), so the unclamped `origin * downsample` box would run up to
 * `downsample - 1` pixels past the edge; the clamped one covers the same
 * measured pixels and stays in the image.
 */
function windowToSource(origin: number, window: number, downsample: number, extent: number): number {
  return Math.max(0, Math.min(origin * downsample, extent - window * downsample));
}

/**
 * Compute CIE Lab ΔE (CIEDE2000 and CIE76) and chroma difference metrics over
 * two matching downsampled linear-RGB grids, including the worst `window × window`
 * region mapped back to full-resolution pixel coordinates.
 */
function computeColorMetrics(
  refRgb: LinearRgbPlanes,
  outRgb: LinearRgbPlanes,
  window: number,
  downsample: number,
  sourceWidth: number,
  sourceHeight: number,
): PerceptualColorMetrics {
  const { width, height } = refRgb;
  const total = width * height;
  const de2000Arr = new Float64Array(total);
  const de76Arr = new Float64Array(total);
  const chromaArr = new Float64Array(total);

  let sumDe2000 = 0;
  let maxDe2000 = 0;
  let sumDe76 = 0;
  let maxDe76 = 0;
  let sumChroma = 0;
  let maxChroma = 0;

  for (let i = 0; i < total; i += 1) {
    const rr = refRgb.r[i] ?? 0;
    const rg = refRgb.g[i] ?? 0;
    const rb = refRgb.b[i] ?? 0;
    const or = outRgb.r[i] ?? 0;
    const og = outRgb.g[i] ?? 0;
    const ob = outRgb.b[i] ?? 0;
    if (rr === or && rg === og && rb === ob) {
      continue;
    }
    const labRef = linearRgbToLab(rr, rg, rb);
    const labOut = linearRgbToLab(or, og, ob);
    const de00 = deltaE2000(labRef, labOut);
    const de76 = deltaE76(labRef, labOut);
    const dc = Math.abs(labChroma(labRef) - labChroma(labOut));
    de2000Arr[i] = de00;
    de76Arr[i] = de76;
    chromaArr[i] = dc;
    sumDe2000 += de00;
    if (de00 > maxDe2000) maxDe2000 = de00;
    sumDe76 += de76;
    if (de76 > maxDe76) maxDe76 = de76;
    sumChroma += dc;
    if (dc > maxChroma) maxChroma = dc;
  }

  let worst: ColorWorstWindow | null = null;
  const ys = windowOrigins(height, window);
  const xs = windowOrigins(width, window);
  const winArea = window * window;
  for (const wy of ys) {
    for (const wx of xs) {
      let wDe2000 = 0;
      let wDe76 = 0;
      let wChroma = 0;
      for (let y = 0; y < window; y += 1) {
        const rowOffset = (wy + y) * width + wx;
        for (let x = 0; x < window; x += 1) {
          const i = rowOffset + x;
          wDe2000 += de2000Arr[i] ?? 0;
          wDe76 += de76Arr[i] ?? 0;
          wChroma += chromaArr[i] ?? 0;
        }
      }
      const meanWinDe2000 = wDe2000 / winArea;
      const meanWinDe76 = wDe76 / winArea;
      const meanWinChroma = wChroma / winArea;
      if (worst === null || meanWinDe2000 > worst.deltaE2000) {
        worst = {
          deltaE2000: meanWinDe2000,
          deltaE76: meanWinDe76,
          chromaDiff: meanWinChroma,
          x: windowToSource(wx, window, downsample, sourceWidth),
          y: windowToSource(wy, window, downsample, sourceHeight),
          size: window * downsample,
        };
      }
    }
  }

  const p95De2000 = percentile95InPlace(de2000Arr);
  const p95Chroma = percentile95InPlace(chromaArr);

  return {
    meanDeltaE2000: round4(total > 0 ? sumDe2000 / total : 0),
    p95DeltaE2000: round4(p95De2000),
    maxDeltaE2000: round4(maxDe2000),
    meanDeltaE76: round4(total > 0 ? sumDe76 / total : 0),
    maxDeltaE76: round4(maxDe76),
    meanChromaDiff: round4(total > 0 ? sumChroma / total : 0),
    p95ChromaDiff: round4(p95Chroma),
    maxChromaDiff: round4(maxChroma),
    worstWindow: worst
      ? {
          deltaE2000: round4(worst.deltaE2000),
          deltaE76: round4(worst.deltaE76),
          chromaDiff: round4(worst.chromaDiff),
          x: worst.x,
          y: worst.y,
          size: worst.size,
        }
      : null,
  };
}

/**
 * Compare two same-sized RGBA images perceptually (luminance SSIM plus additive
 * CIE Lab ΔE / chroma metrics). Assumes opaque rendered pages (RGB channels are
 * read directly and alpha is ignored).
 */
export function perceptualSimilarity(
  reference: { width: number; height: number; data: Uint8Array | Buffer },
  output: { width: number; height: number; data: Uint8Array | Buffer },
  options: PerceptualOptions = {},
): PerceptualResult {
  if (reference.width !== output.width || reference.height !== output.height) {
    throw new Error(
      `perceptual: image dimensions differ (${reference.width}x${reference.height} vs ${output.width}x${output.height})`,
    );
  }
  if (
    reference.width < 0 ||
    reference.height < 0 ||
    !Number.isInteger(reference.width) ||
    !Number.isInteger(reference.height)
  ) {
    throw new Error(`perceptual: invalid image dimensions (${reference.width}x${reference.height})`);
  }
  const expectedBytes = reference.width * reference.height * 4;
  if (reference.data.length < expectedBytes || output.data.length < expectedBytes) {
    throw new Error(
      `perceptual: RGBA buffer too small for ${reference.width}x${reference.height} (expected ${expectedBytes} bytes)`,
    );
  }

  const rawDownsample = options.downsample ?? 4;
  const downsample = Number.isFinite(rawDownsample) ? Math.max(1, Math.floor(rawDownsample)) : 4;
  const blur = options.blur ?? true;
  const rawWindow = options.window ?? 8;
  const window = Number.isFinite(rawWindow) ? Math.max(2, Math.floor(rawWindow)) : 8;

  // Preserve the UNMEASURED contract in source-pixel space: even with
  // Math.ceil edge blocks, an image narrower or shorter than one full source
  // window (e.g. 30x30 at defaults 4*8 = 32) cannot hold a full window and
  // must report UNMEASURED rather than a padded score.
  if (reference.width < window * downsample || reference.height < window * downsample) {
    return {
      ssim: null,
      worstWindow: null,
      downsample,
      blurred: blur,
      window,
      classification: 'UNMEASURED',
      color: null,
    };
  }

  let a = toGray(reference.data, reference.width, reference.height, downsample);
  let b = toGray(output.data, output.width, output.height, downsample);
  let refRgb = toLinearRgb(reference.data, reference.width, reference.height, downsample);
  let outRgb = toLinearRgb(output.data, output.width, output.height, downsample);
  if (blur) {
    a = boxBlur(a);
    b = boxBlur(b);
    refRgb = boxBlurRgb(refRgb);
    outRgb = boxBlurRgb(outRgb);
  }
  const { mean, worst } = ssimWindows(a, b, window);
  if (worst === null) {
    return {
      ssim: null,
      worstWindow: null,
      downsample,
      blurred: blur,
      window,
      classification: 'UNMEASURED',
      color: null,
    };
  }
  const ssim = Math.max(0, Math.min(1, mean));
  const color = computeColorMetrics(refRgb, outRgb, window, downsample, reference.width, reference.height);
  return {
    ssim: round4(ssim),
    worstWindow: {
      ssim: round4(worst.ssim),
      // Back in the full-resolution image's pixels, inside the image.
      x: windowToSource(worst.x, window, downsample, reference.width),
      y: windowToSource(worst.y, window, downsample, reference.height),
      size: worst.size * downsample,
    },
    downsample,
    blurred: blur,
    window,
    classification: classifyPerceptual(ssim),
    color,
  };
}
