/**
 * Reference scaling for the diff.
 *
 * pixelmatch requires equal dimensions, and a reference screenshot almost
 * never matches the render's resolution. Scaling is deterministic and pure JS,
 * so diff numbers stay comparable across passes without external binaries.
 *
 * Resampling runs in two separable passes in premultiplied linear light
 * (IEC 61966-2-1 sRGB <-> linear), streaming horizontal rows through a bounded
 * ring buffer so peak scratch memory stays O(width * maxVerticalTaps):
 * - Downscaled axes (`src > dst`) use exact area-averaging (box prefilter over
 *   the full fractional source footprint `[d * ratio, (d + 1) * ratio]`), so
 *   >2x downscales conserve linear energy and never alias or drop 1px hairlines.
 * - Upscaled axes (`src < dst`) use pixel-center linear-light bilinear (tent)
 *   interpolation.
 * - Equal axes (`src === dst`) pass through without resampling, and matching
 *   dimensions return the source unchanged.
 */

import { PNG } from 'pngjs';

import type { LoadedPng } from './diff.js';

const INV_255 = 1 / 255;

/** IEC 61966-2-1 sRGB [0..1] -> linear light [0..1]. */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Exact IEC 61966-2-1 sRGB byte [0..255] -> linear light [0..1] lookup table. */
const SRGB_TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i += 1) {
  SRGB_TO_LINEAR[i] = srgbToLinear(i * INV_255);
}

/**
 * Exact linear-light decision thresholds for 8-bit sRGB rounding:
 * `linearToSrgbByte(x)` returns `k` iff `THRESHOLDS[k - 1] <= x < THRESHOLDS[k]`,
 * matching `Math.round(linearToSrgb(x) * 255)` without per-pixel `Math.pow`.
 */
const LINEAR_TO_SRGB_THRESHOLDS = new Float64Array(255);
for (let i = 0; i < 255; i += 1) {
  LINEAR_TO_SRGB_THRESHOLDS[i] = srgbToLinear((i + 0.5) * INV_255);
}

/** Convert a linear-light channel value in [0..1] to an 8-bit sRGB byte. */
function linearToSrgbByte(linear: number): number {
  if (linear <= 0) return 0;
  if (linear >= 1) return 255;
  let lo = 0;
  let hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (linear >= (LINEAR_TO_SRGB_THRESHOLDS[mid] ?? 1)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

interface AxisPlan {
  /** Starting offset into `indices` and `weights` for each destination pixel. */
  offsets: Int32Array;
  /** Number of contributing source taps for each destination pixel. */
  counts: Int32Array;
  /** Source pixel indices for all taps (contiguous & increasing per dst pixel). */
  indices: Int32Array;
  /** Normalized non-negative weights (summing to 1 for each destination pixel). */
  weights: Float64Array;
  /** Maximum tap count across all destination pixels in this plan. */
  maxCount: number;
}

/**
 * Build a 1D resampling plan from `srcLen` to `dstLen` (`srcLen !== dstLen`).
 *
 * - `srcLen > dstLen`: exact area-averaging over the full source footprint.
 * - `srcLen < dstLen`: pixel-center linear (tent) interpolation.
 */
function buildAxisPlan(srcLen: number, dstLen: number): AxisPlan {
  if (srcLen > dstLen) {
    // Each interior destination boundary splits at most one source pixel, so
    // the exact tap count is <= srcLen + dstLen - 1; allocate with slack.
    const maxTaps = srcLen + dstLen * 2;
    const offsets = new Int32Array(dstLen);
    const counts = new Int32Array(dstLen);
    const indices = new Int32Array(maxTaps);
    const weights = new Float64Array(maxTaps);

    let cursor = 0;
    let maxCount = 0;
    for (let d = 0; d < dstLen; d += 1) {
      const start = (d * srcLen) / dstLen;
      const end =
        d === dstLen - 1
          ? srcLen
          : Math.min(srcLen, ((d + 1) * srcLen) / dstLen);
      const first = Math.max(0, Math.floor(start));
      const last = Math.min(srcLen - 1, Math.ceil(end) - 1);

      offsets[d] = cursor;
      let weightSum = 0;
      let count = 0;
      for (let s = first; s <= last; s += 1) {
        const overlap = Math.min(s + 1, end) - Math.max(s, start);
        if (overlap > 0) {
          indices[cursor + count] = s;
          weights[cursor + count] = overlap;
          weightSum += overlap;
          count += 1;
        }
      }

      const invSum = 1 / weightSum;
      for (let i = 0; i < count; i += 1) {
        weights[cursor + i] = (weights[cursor + i] ?? 0) * invSum;
      }

      counts[d] = count;
      if (count > maxCount) maxCount = count;
      cursor += count;
    }

    return { offsets, counts, indices, weights, maxCount };
  }

  // Upscaling (srcLen < dstLen): pixel-center bilinear (tent) interpolation.
  const maxTaps = dstLen * 2;
  const offsets = new Int32Array(dstLen);
  const counts = new Int32Array(dstLen);
  const indices = new Int32Array(maxTaps);
  const weights = new Float64Array(maxTaps);

  let cursor = 0;
  let maxCount = 0;
  for (let d = 0; d < dstLen; d += 1) {
    const srcPos = ((d + 0.5) * srcLen) / dstLen - 0.5;
    offsets[d] = cursor;
    let count: number;
    if (srcPos <= 0) {
      indices[cursor] = 0;
      weights[cursor] = 1;
      count = 1;
    } else if (srcPos >= srcLen - 1) {
      indices[cursor] = srcLen - 1;
      weights[cursor] = 1;
      count = 1;
    } else {
      const s0 = Math.floor(srcPos);
      const frac = srcPos - s0;
      if (frac === 0) {
        indices[cursor] = s0;
        weights[cursor] = 1;
        count = 1;
      } else {
        indices[cursor] = s0;
        weights[cursor] = 1 - frac;
        indices[cursor + 1] = s0 + 1;
        weights[cursor + 1] = frac;
        count = 2;
      }
    }
    counts[d] = count;
    if (count > maxCount) maxCount = count;
    cursor += count;
  }

  return { offsets, counts, indices, weights, maxCount };
}

/**
 * Unpremultiply linear-light RGBA floats and encode them into 8-bit sRGB RGBA.
 */
function encodeLinearPixels(
  src: Float64Array,
  out: Buffer,
  outOffset: number,
  pixelCount: number,
): void {
  const floatCount = pixelCount * 4;
  for (let i = 0; i < floatCount; i += 4) {
    const a = Math.min(1, Math.max(0, src[i + 3] ?? 0));
    const outA = Math.round(a * 255);
    const oAt = outOffset + i;
    if (outA === 0) {
      out[oAt] = 0;
      out[oAt + 1] = 0;
      out[oAt + 2] = 0;
      out[oAt + 3] = 0;
    } else {
      const invA = 1 / a;
      out[oAt] = linearToSrgbByte((src[i] ?? 0) * invA);
      out[oAt + 1] = linearToSrgbByte((src[i + 1] ?? 0) * invA);
      out[oAt + 2] = linearToSrgbByte((src[i + 2] ?? 0) * invA);
      out[oAt + 3] = outA;
    }
  }
}

/**
 * Scale `source` to exactly `width`×`height` in premultiplied linear light
 * using separable area-averaging for downscaled axes and linear interpolation
 * for upscaled axes.
 */
export function scaleTo(
  source: LoadedPng,
  width: number,
  height: number,
): LoadedPng {
  if (
    width <= 0 ||
    height <= 0 ||
    !Number.isInteger(width) ||
    !Number.isInteger(height)
  ) {
    throw new Error(`cannot scale to ${width}x${height}`);
  }
  if (
    source.width <= 0 ||
    source.height <= 0 ||
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height)
  ) {
    throw new Error(`cannot scale from ${source.width}x${source.height}`);
  }
  const expectedSourceBytes = source.width * source.height * 4;
  if (source.data.length < expectedSourceBytes) {
    throw new Error(
      `source buffer too small: expected at least ${expectedSourceBytes} bytes for ${source.width}x${source.height}, got ${source.data.length}`,
    );
  }
  if (source.width === width && source.height === height) return source;

  const srcWidth = source.width;
  const srcHeight = source.height;
  const srcData = source.data;
  const rowFloats = width * 4;

  const xPlan = srcWidth === width ? null : buildAxisPlan(srcWidth, width);
  const rowLinear = xPlan === null ? null : new Float64Array(srcWidth * 4);

  const resampleHorizontalRow = (
    srcY: number,
    dst: Float64Array,
    dstOffset: number,
  ): void => {
    const srcRowBase = srcY * srcWidth * 4;
    if (xPlan === null || rowLinear === null) {
      for (let sx = 0; sx < srcWidth; sx += 1) {
        const sAt = srcRowBase + sx * 4;
        const dAt = dstOffset + sx * 4;
        const a = (srcData[sAt + 3] ?? 0) * INV_255;
        dst[dAt] = (SRGB_TO_LINEAR[srcData[sAt] ?? 0] ?? 0) * a;
        dst[dAt + 1] = (SRGB_TO_LINEAR[srcData[sAt + 1] ?? 0] ?? 0) * a;
        dst[dAt + 2] = (SRGB_TO_LINEAR[srcData[sAt + 2] ?? 0] ?? 0) * a;
        dst[dAt + 3] = a;
      }
      return;
    }

    for (let sx = 0; sx < srcWidth; sx += 1) {
      const sAt = srcRowBase + sx * 4;
      const rAt = sx * 4;
      const a = (srcData[sAt + 3] ?? 0) * INV_255;
      rowLinear[rAt] = (SRGB_TO_LINEAR[srcData[sAt] ?? 0] ?? 0) * a;
      rowLinear[rAt + 1] = (SRGB_TO_LINEAR[srcData[sAt + 1] ?? 0] ?? 0) * a;
      rowLinear[rAt + 2] = (SRGB_TO_LINEAR[srcData[sAt + 2] ?? 0] ?? 0) * a;
      rowLinear[rAt + 3] = a;
    }

    const xOffsets = xPlan.offsets;
    const xCounts = xPlan.counts;
    const xIndices = xPlan.indices;
    const xWeights = xPlan.weights;
    for (let x = 0; x < width; x += 1) {
      const start = xOffsets[x] ?? 0;
      const end = start + (xCounts[x] ?? 0);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let t = start; t < end; t += 1) {
        const w = xWeights[t] ?? 0;
        const rAt = (xIndices[t] ?? 0) * 4;
        r += (rowLinear[rAt] ?? 0) * w;
        g += (rowLinear[rAt + 1] ?? 0) * w;
        b += (rowLinear[rAt + 2] ?? 0) * w;
        a += (rowLinear[rAt + 3] ?? 0) * w;
      }
      const dAt = dstOffset + x * 4;
      dst[dAt] = r;
      dst[dAt + 1] = g;
      dst[dAt + 2] = b;
      dst[dAt + 3] = a;
    }
  };

  const out = Buffer.alloc(width * height * 4);
  const dstRow = new Float64Array(rowFloats);

  if (srcHeight === height) {
    for (let y = 0; y < height; y += 1) {
      resampleHorizontalRow(y, dstRow, 0);
      encodeLinearPixels(dstRow, out, y * rowFloats, width);
    }
    return { width, height, data: out };
  }

  const yPlan = buildAxisPlan(srcHeight, height);
  const yOffsets = yPlan.offsets;
  const yCounts = yPlan.counts;
  const yIndices = yPlan.indices;
  const yWeights = yPlan.weights;
  const ringSize = Math.max(1, yPlan.maxCount);
  const ring = new Float64Array(ringSize * rowFloats);

  let nextSrcRow = 0;
  for (let y = 0; y < height; y += 1) {
    const start = yOffsets[y] ?? 0;
    const count = yCounts[y] ?? 0;
    const end = start + count;
    const lastSy = yIndices[end - 1] ?? 0;

    while (nextSrcRow <= lastSy) {
      resampleHorizontalRow(
        nextSrcRow,
        ring,
        (nextSrcRow % ringSize) * rowFloats,
      );
      nextSrcRow += 1;
    }

    dstRow.fill(0);
    for (let t = start; t < end; t += 1) {
      const w = yWeights[t] ?? 0;
      const slotBase = ((yIndices[t] ?? 0) % ringSize) * rowFloats;
      for (let i = 0; i < rowFloats; i += 1) {
        dstRow[i] = (dstRow[i] ?? 0) + (ring[slotBase + i] ?? 0) * w;
      }
    }

    encodeLinearPixels(dstRow, out, y * rowFloats, width);
  }

  return { width, height, data: out };
}

/** Encode a LoadedPng back to a PNG buffer. */
export function encodePng(image: LoadedPng): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  image.data.copy(png.data);
  return PNG.sync.write(png);
}
