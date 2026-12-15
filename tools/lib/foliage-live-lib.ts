/** Pure helpers of tools/acgl2-foliage-live.ts (the live check of the `foliage` effect), apart so a test can run them without a browser. */
import { PNG } from 'pngjs';

export function median(v: readonly number[]): number { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN; }
export function p95(v: readonly number[]): number { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]! : NaN; }
export const r2 = (x: number): number => Math.round(x * 100) / 100;

/** The top-left corner of the `w` x `h` window (stepped by `step`) with the largest summed absolute colour difference between two same-size images. */
export function densestWindow(a: PNG, b: PNG, w: number, h: number, step = 8): { x: number; y: number; sum: number } {
  if (a.width !== b.width || a.height !== b.height) throw new Error('densestWindow: the two images differ in size');
  const W = a.width, H = a.height;
  const d = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++) d[i] = Math.abs(a.data[i * 4]! - b.data[i * 4]!) + Math.abs(a.data[i * 4 + 1]! - b.data[i * 4 + 1]!) + Math.abs(a.data[i * 4 + 2]! - b.data[i * 4 + 2]!);
  let best = { x: 0, y: 0, sum: -1 };
  for (let y = 0; y + h <= H; y += step) for (let x = 0; x + w <= W; x += step) {
    let s = 0;
    for (let yy = y; yy < y + h; yy += 2) for (let xx = x; xx < x + w; xx += 2) s += d[yy * W + xx]!;
    if (s > best.sum) best = { x, y, sum: s };
  }
  return best;
}

/** Crop `w` x `h` at (x, y) and scale it 2x with nearest-neighbour (no smoothing: the edge pixels are the evidence). */
export function crop2x(src: PNG, x: number, y: number, w: number, h: number): PNG {
  const out = new PNG({ width: w * 2, height: h * 2 });
  for (let yy = 0; yy < h * 2; yy++) for (let xx = 0; xx < w * 2; xx++) {
    const s = ((y + (yy >> 1)) * src.width + x + (xx >> 1)) * 4, o = (yy * w * 2 + xx) * 4;
    out.data[o] = src.data[s]!; out.data[o + 1] = src.data[s + 1]!; out.data[o + 2] = src.data[s + 2]!; out.data[o + 3] = 255;
  }
  return out;
}

/** The share of pixels (0..1) of the two images whose colours differ by more than `tol` in any channel. */
export function differingShare(a: PNG, b: PNG, tol = 8): number {
  let n = 0;
  for (let i = 0; i < a.width * a.height; i++) if (Math.abs(a.data[i * 4]! - b.data[i * 4]!) > tol || Math.abs(a.data[i * 4 + 1]! - b.data[i * 4 + 1]!) > tol || Math.abs(a.data[i * 4 + 2]! - b.data[i * 4 + 2]!) > tol) n++;
  return n / (a.width * a.height);
}
