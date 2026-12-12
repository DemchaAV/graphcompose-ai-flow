import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';

import type { LoadedPng } from '../src/diff.js';
import { encodePng, scaleTo } from '../src/scale.js';

function makeSolid(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): LoadedPng {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

function pixelAt(
  img: LoadedPng,
  x: number,
  y: number,
): [number, number, number, number] {
  const at = (y * img.width + x) * 4;
  return [
    img.data[at] ?? 0,
    img.data[at + 1] ?? 0,
    img.data[at + 2] ?? 0,
    img.data[at + 3] ?? 0,
  ];
}

function srgbToLinearRef(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

describe('scaleTo', () => {
  describe('identity fast path and validation', () => {
    it('returns the exact source object when dimensions already match', () => {
      const source = makeSolid(32, 24, 90, 120, 150, 255);
      const out = scaleTo(source, 32, 24);
      expect(out).toBe(source);
    });

    it('throws on non-positive or non-integer target dimensions', () => {
      const source = makeSolid(10, 10, 100, 100, 100, 255);
      expect(() => scaleTo(source, 0, 5)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, 5, 0)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, -4, 5)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, 5, -4)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, 5.5, 5)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, 5, 5.5)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, Number.NaN, 5)).toThrow(/cannot scale/);
      expect(() => scaleTo(source, Number.POSITIVE_INFINITY, 5)).toThrow(
        /cannot scale/,
      );
    });

    it('throws on invalid source dimensions or truncated source buffer', () => {
      expect(() =>
        scaleTo({ width: 0, height: 10, data: Buffer.alloc(0) }, 5, 5),
      ).toThrow(/cannot scale/);
      expect(() =>
        scaleTo({ width: 10, height: -2, data: Buffer.alloc(0) }, 5, 5),
      ).toThrow(/cannot scale/);
      expect(() =>
        scaleTo({ width: 4, height: 4, data: Buffer.alloc(16) }, 2, 2),
      ).toThrow(/source buffer too small/);
    });
  });

  describe('IEC 61966-2-1 linear-light averaging', () => {
    it('averages a 50/50 black/white checkerboard to ~188 sRGB (not 128) at 2x and 4x', () => {
      const w = 20;
      const h = 20;
      const data = Buffer.alloc(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const v = (x + y) % 2 === 0 ? 0 : 255;
          const at = (y * w + x) * 4;
          data[at] = v;
          data[at + 1] = v;
          data[at + 2] = v;
          data[at + 3] = 255;
        }
      }
      const source: LoadedPng = { width: w, height: h, data };

      for (const [dw, dh] of [
        [10, 10],
        [5, 5],
      ] as const) {
        const out = scaleTo(source, dw, dh);
        for (let y = 0; y < dh; y += 1) {
          for (let x = 0; x < dw; x += 1) {
            expect(pixelAt(out, x, y)).toEqual([188, 188, 188, 255]);
          }
        }
      }
    });

    it('averages 25% linear luminance (1 white + 3 black) to 137 sRGB (not 64)', () => {
      const w = 40;
      const h = 4;
      const data = Buffer.alloc(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const v = x % 4 === 0 ? 255 : 0;
          const at = (y * w + x) * 4;
          data[at] = v;
          data[at + 1] = v;
          data[at + 2] = v;
          data[at + 3] = 255;
        }
      }
      const out = scaleTo({ width: w, height: h, data }, 10, 4);
      for (let x = 0; x < 10; x += 1) {
        expect(pixelAt(out, x, 0)).toEqual([137, 137, 137, 255]);
      }
    });

    it('respects the linear toe segment (c <= 0.04045) for dark values', () => {
      // 0 and 10 both lie in the linear IEC toe (10/255 = 0.0392 <= 0.04045),
      // so their linear-light average is exactly 5.
      const source: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([0, 0, 0, 255, 10, 10, 10, 255]),
      };
      const out = scaleTo(source, 1, 1);
      expect(pixelAt(out, 0, 0)).toEqual([5, 5, 5, 255]);
    });

    it('mixes saturated primaries in linear light without darkening', () => {
      const source: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]),
      };
      const out = scaleTo(source, 1, 1);
      expect(pixelAt(out, 0, 0)).toEqual([188, 188, 0, 255]);
    });
  });

  describe('>2x downscale prefiltering and hairline preservation', () => {
    it('preserves a 1px horizontal hairline at every phase offset on 4x downscale', () => {
      for (let offset = 0; offset < 4; offset += 1) {
        const img = makeSolid(40, 40, 255, 255, 255, 255);
        const row = 16 + offset;
        for (let x = 0; x < 40; x += 1) {
          const at = (row * 40 + x) * 4;
          img.data[at] = 0;
          img.data[at + 1] = 0;
          img.data[at + 2] = 0;
        }
        const out = scaleTo(img, 10, 10);
        // Row 16..19 all fall inside destination row 4 -> 3/4 white = 0.75 linear -> 225 sRGB.
        expect(pixelAt(out, 5, 4)).toEqual([225, 225, 225, 255]);
        // Rows away from the hairline remain pure white.
        expect(pixelAt(out, 5, 0)).toEqual([255, 255, 255, 255]);
        expect(pixelAt(out, 5, 9)).toEqual([255, 255, 255, 255]);
      }
    });

    it('preserves a 1px vertical hairline at every phase offset on 4x downscale', () => {
      for (let offset = 0; offset < 4; offset += 1) {
        const img = makeSolid(40, 40, 255, 255, 255, 255);
        const col = 16 + offset;
        for (let y = 0; y < 40; y += 1) {
          const at = (y * 40 + col) * 4;
          img.data[at] = 0;
          img.data[at + 1] = 0;
          img.data[at + 2] = 0;
        }
        const out = scaleTo(img, 10, 10);
        expect(pixelAt(out, 4, 5)).toEqual([225, 225, 225, 255]);
        expect(pixelAt(out, 0, 5)).toEqual([255, 255, 255, 255]);
      }
    });

    it('preserves a 1px hairline at every phase offset on 8x downscale', () => {
      for (let offset = 0; offset < 8; offset += 1) {
        const img = makeSolid(80, 80, 255, 255, 255, 255);
        const row = 32 + offset;
        for (let x = 0; x < 80; x += 1) {
          const at = (row * 80 + x) * 4;
          img.data[at] = 0;
          img.data[at + 1] = 0;
          img.data[at + 2] = 0;
        }
        const out = scaleTo(img, 10, 10);
        // 7/8 white = 0.875 linear -> 240 sRGB.
        expect(pixelAt(out, 5, 4)).toEqual([240, 240, 240, 255]);
      }
    });

    it('conserves linear darkness of a 1px hairline under non-integer 3.5x downscale', () => {
      // 35x35 -> 10x10 (ratio 3.5). Every row offset must remain visible and
      // total linear darkness integrated down a column must equal 1 / 3.5.
      for (let offset = 0; offset < 7; offset += 1) {
        const img = makeSolid(35, 35, 255, 255, 255, 255);
        const row = 14 + offset;
        for (let x = 0; x < 35; x += 1) {
          const at = (row * 35 + x) * 4;
          img.data[at] = 0;
          img.data[at + 1] = 0;
          img.data[at + 2] = 0;
        }
        const out = scaleTo(img, 10, 10);
        let minByte = 255;
        let darknessLinear = 0;
        for (let y = 0; y < 10; y += 1) {
          const v = pixelAt(out, 5, y)[0];
          if (v < minByte) minByte = v;
          darknessLinear += 1 - srgbToLinearRef(v);
        }
        expect(minByte).toBeLessThan(240);
        expect(darknessLinear).toBeCloseTo(1 / 3.5, 2);
      }
    });

    it('does not alias alternating 1px stripes at 4x or 5x downscale', () => {
      const makeStripes = (w: number, h: number): LoadedPng => {
        const data = Buffer.alloc(w * h * 4);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const v = x % 2 === 0 ? 0 : 255;
            const at = (y * w + x) * 4;
            data[at] = v;
            data[at + 1] = v;
            data[at + 2] = v;
            data[at + 3] = 255;
          }
        }
        return { width: w, height: h, data };
      };

      const out4 = scaleTo(makeStripes(40, 8), 10, 8);
      for (let x = 0; x < 10; x += 1) {
        expect(pixelAt(out4, x, 0)[0]).toBe(188);
      }

      // 5x downscale of 1px stripes: each 5px bucket has either 2 or 3 white pixels
      // (linear 0.4 -> 170, linear 0.6 -> 203), never aliasing to 0 or 255.
      const out5 = scaleTo(makeStripes(50, 8), 10, 8);
      for (let x = 0; x < 10; x += 1) {
        const expected = x % 2 === 0 ? 170 : 203;
        expect(pixelAt(out5, x, 0)[0]).toBe(expected);
      }
    });
  });

  describe('premultiplied linear alpha', () => {
    it('prevents dark or bright halos from transparent neighbors', () => {
      const withTransparentBlack: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([255, 0, 0, 255, 0, 0, 0, 0]),
      };
      const withTransparentWhite: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([255, 0, 0, 255, 255, 255, 255, 0]),
      };
      expect(pixelAt(scaleTo(withTransparentBlack, 1, 1), 0, 0)).toEqual([
        255, 0, 0, 128,
      ]);
      expect(pixelAt(scaleTo(withTransparentWhite, 1, 1), 0, 0)).toEqual([
        255, 0, 0, 128,
      ]);
    });

    it('matches horizontal and vertical premultiplied alpha blending', () => {
      const vertical: LoadedPng = {
        width: 1,
        height: 2,
        data: Buffer.from([255, 0, 0, 255, 0, 0, 0, 0]),
      };
      expect(pixelAt(scaleTo(vertical, 1, 1), 0, 0)).toEqual([255, 0, 0, 128]);
    });

    it('preserves premultiplied alpha across both 2D downscale and alpha upscale', () => {
      // 2x2 -> 1x1: 1 opaque red + 3 transparent (black or white) -> pure red at 25% alpha (64).
      const quadBlack: LoadedPng = {
        width: 2,
        height: 2,
        data: Buffer.from([
          255, 0, 0, 255, 0, 0, 0, 0,
          0, 0, 0, 0, 0, 0, 0, 0,
        ]),
      };
      const quadWhite: LoadedPng = {
        width: 2,
        height: 2,
        data: Buffer.from([
          255, 0, 0, 255, 255, 255, 255, 0,
          255, 255, 255, 0, 255, 255, 255, 0,
        ]),
      };
      expect(pixelAt(scaleTo(quadBlack, 1, 1), 0, 0)).toEqual([255, 0, 0, 64]);
      expect(pixelAt(scaleTo(quadWhite, 1, 1), 0, 0)).toEqual([255, 0, 0, 64]);

      // Upscaling 2x1 -> 3x1 next to transparent black produces midpoint [255, 0, 0, 128].
      const alphaUp: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([255, 0, 0, 255, 0, 0, 0, 0]),
      };
      const outUp = scaleTo(alphaUp, 3, 1);
      expect(pixelAt(outUp, 0, 0)).toEqual([255, 0, 0, 255]);
      expect(pixelAt(outUp, 1, 0)).toEqual([255, 0, 0, 128]);
      expect(pixelAt(outUp, 2, 0)).toEqual([0, 0, 0, 0]);
    });

    it('weights colors by linear alpha when blending semi-transparent pixels', () => {
      // Red at alpha=255 (1.0) + blue at alpha=128 (128/255):
      // premul avg: r=0.5, b=64/255, a=383/510 -> unpremul r=255/383 (~213), b=128/383 (~156), a=192.
      const source: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([255, 0, 0, 255, 0, 0, 255, 128]),
      };
      expect(pixelAt(scaleTo(source, 1, 1), 0, 0)).toEqual([213, 0, 156, 192]);
    });

    it('outputs clean zeros for fully transparent and sub-quantum alpha regions', () => {
      const source = makeSolid(8, 8, 123, 45, 67, 0);
      const out = scaleTo(source, 3, 5);
      for (let i = 0; i < out.data.length; i += 1) {
        expect(out.data[i]).toBe(0);
      }

      // 1 pixel with alpha=1 averaged with 3 transparent pixels yields alpha=0.25/255
      // which rounds to outA=0; channels must still be zeroed, not unpremultiplied to 255.
      const subQuantum: LoadedPng = {
        width: 4,
        height: 1,
        data: Buffer.from([
          255, 0, 0, 1,
          0, 0, 0, 0,
          0, 0, 0, 0,
          0, 0, 0, 0,
        ]),
      };
      expect(pixelAt(scaleTo(subQuantum, 1, 1), 0, 0)).toEqual([0, 0, 0, 0]);
    });
  });

  describe('solid color preservation, upscaling, and mixed-axis scaling', () => {
    it('preserves every solid RGBA byte value (0..255) across mixed downscale and upscale', () => {
      for (let v = 0; v <= 255; v += 1) {
        const out = scaleTo(makeSolid(3, 3, v, v, v, v), 2, 4);
        for (let i = 0; i < out.data.length; i += 1) {
          expect(out.data[i]).toBe(v);
        }
      }
      // Also test distinct R/G/B/A channels together.
      const colored = scaleTo(makeSolid(9, 7, 17, 143, 231, 199), 4, 13);
      for (let y = 0; y < 13; y += 1) {
        for (let x = 0; x < 4; x += 1) {
          expect(pixelAt(colored, x, y)).toEqual([17, 143, 231, 199]);
        }
      }
    });

    it('upscales in linear light (2px black/white -> 3px has 188 midpoint)', () => {
      const horiz: LoadedPng = {
        width: 2,
        height: 1,
        data: Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]),
      };
      const outH = scaleTo(horiz, 3, 1);
      expect(pixelAt(outH, 0, 0)).toEqual([0, 0, 0, 255]);
      expect(pixelAt(outH, 1, 0)).toEqual([188, 188, 188, 255]);
      expect(pixelAt(outH, 2, 0)).toEqual([255, 255, 255, 255]);

      const vert: LoadedPng = {
        width: 1,
        height: 2,
        data: Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]),
      };
      const outV = scaleTo(vert, 1, 3);
      expect(pixelAt(outV, 0, 0)).toEqual([0, 0, 0, 255]);
      expect(pixelAt(outV, 0, 1)).toEqual([188, 188, 188, 255]);
      expect(pixelAt(outV, 0, 2)).toEqual([255, 255, 255, 255]);
    });

    it('handles 1x1 source upscaling cleanly', () => {
      const out = scaleTo(makeSolid(1, 1, 42, 128, 210, 255), 5, 7);
      expect(out.width).toBe(5);
      expect(out.height).toBe(7);
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 5; x += 1) {
          expect(pixelAt(out, x, y)).toEqual([42, 128, 210, 255]);
        }
      }
    });

    it('preserves monotonicity of gradients on both downscale and upscale', () => {
      const makeGradient = (w: number, h: number): LoadedPng => {
        const data = Buffer.alloc(w * h * 4);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const v = Math.round((x / (w - 1)) * 255);
            const at = (y * w + x) * 4;
            data[at] = v;
            data[at + 1] = v;
            data[at + 2] = v;
            data[at + 3] = 255;
          }
        }
        return { width: w, height: h, data };
      };

      const down = scaleTo(makeGradient(200, 4), 47, 4);
      for (let x = 1; x < 47; x += 1) {
        expect(pixelAt(down, x, 0)[0]).toBeGreaterThanOrEqual(
          pixelAt(down, x - 1, 0)[0],
        );
      }

      const up = scaleTo(makeGradient(16, 4), 53, 4);
      for (let x = 1; x < 53; x += 1) {
        expect(pixelAt(up, x, 0)[0]).toBeGreaterThanOrEqual(
          pixelAt(up, x - 1, 0)[0],
        );
      }
    });

    it('handles asymmetric scaling (upscale X, downscale Y) without dropping hairlines', () => {
      for (let offset = 0; offset < 4; offset += 1) {
        const img = makeSolid(10, 40, 255, 255, 255, 255);
        const row = 16 + offset;
        for (let x = 0; x < 10; x += 1) {
          const at = (row * 10 + x) * 4;
          img.data[at] = 0;
          img.data[at + 1] = 0;
          img.data[at + 2] = 0;
        }
        const out = scaleTo(img, 25, 10);
        expect(pixelAt(out, 12, 4)).toEqual([225, 225, 225, 255]);
      }
    });
  });

  describe('encodePng', () => {
    it('round-trips a scaled LoadedPng losslessly through PNG encoding', () => {
      const scaled = scaleTo(makeSolid(12, 8, 33, 144, 222, 200), 6, 4);
      const decoded = PNG.sync.read(encodePng(scaled));
      expect(decoded.width).toBe(6);
      expect(decoded.height).toBe(4);
      expect(Buffer.compare(decoded.data, scaled.data)).toBe(0);
    });
  });
});
