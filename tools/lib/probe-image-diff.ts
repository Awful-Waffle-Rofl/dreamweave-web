/**
 * Host-side image work shared by the shot probes: two frames read back as RGBA, their pixel diff, the diff regions, and the top-down / diff-map / triptych PNGs.
 * Pure (no page, no browser), so it is unit-tested on synthetic frames.
 */
import { PNG } from 'pngjs';

export interface Frame { w: number; h: number; /** RGBA, GL order: row 0 is the BOTTOM row. */ px: Uint8Array }
export interface DiffPixel { x: number; y: number; a: [number, number, number]; b: [number, number, number]; d: number }
export interface Region { x0: number; y0: number; x1: number; y1: number; pixels: DiffPixel[]; maxDelta: number }

/** Every pixel whose RGB differs between the frames (x from the left, y from the BOTTOM, as readPixels returns them). */
export function diffPixels(A: Frame, B: Frame): DiffPixel[] {
  const out: DiffPixel[] = [];
  for (let i = 0, p = 0; i < A.px.length; i += 4, p++) {
    let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(A.px[i + k] - B.px[i + k]));
    if (d) out.push({ x: p % A.w, y: Math.floor(p / A.w), a: [A.px[i], A.px[i + 1], A.px[i + 2]], b: [B.px[i], B.px[i + 1], B.px[i + 2]], d });
  }
  return out;
}

/** Merge diff pixels into regions: two pixels join when both axis distances are within `gap` (single linkage). */
export function regionsOf(px: DiffPixel[], gap: number): Region[] {
  const parent = px.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < px.length; i++) for (let j = i + 1; j < px.length; j++) {
    if (Math.abs(px[i].x - px[j].x) <= gap && Math.abs(px[i].y - px[j].y) <= gap) parent[find(i)] = find(j);
  }
  const by = new Map<number, DiffPixel[]>();
  px.forEach((p, i) => { const r = find(i); (by.get(r) ?? by.set(r, []).get(r)!).push(p); });
  return [...by.values()].map((ps) => ({
    x0: Math.min(...ps.map((p) => p.x)), y0: Math.min(...ps.map((p) => p.y)), x1: Math.max(...ps.map((p) => p.x)), y1: Math.max(...ps.map((p) => p.y)),
    pixels: ps, maxDelta: Math.max(...ps.map((p) => p.d)),
  })).sort((p, q) => q.pixels.length - p.pixels.length);
}

/** A top-left-origin RGBA image from a frame (flips the rows). */
export function topDown(f: Frame): PNG {
  const png = new PNG({ width: f.w, height: f.h });
  for (let y = 0; y < f.h; y++) {
    const src = (f.h - 1 - y) * f.w * 4;
    for (let x = 0; x < f.w * 4; x += 4) {
      const o = (y * f.w) * 4 + x;
      png.data[o] = f.px[src + x]; png.data[o + 1] = f.px[src + x + 1]; png.data[o + 2] = f.px[src + x + 2]; png.data[o + 3] = 255;
    }
  }
  return png;
}

const setPx = (png: PNG, x: number, y: number, c: [number, number, number]): void => {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const o = (y * png.width + x) * 4; png.data[o] = c[0]; png.data[o + 1] = c[1]; png.data[o + 2] = c[2]; png.data[o + 3] = 255;
};
const boxOutline = (png: PNG, x0: number, y0: number, x1: number, y1: number, c: [number, number, number]): void => {
  for (let x = x0; x <= x1; x++) { setPx(png, x, y0, c); setPx(png, x, y1, c); }
  for (let y = y0; y <= y1; y++) { setPx(png, x0, y, c); setPx(png, x1, y, c); }
};

/** The A frame darkened to 30%, differing pixels magenta, a cyan box (6 px margin) around each region. */
export function diffMap(A: Frame, diff: DiffPixel[], regions: Region[]): PNG {
  const png = topDown(A);
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = Math.round(png.data[i] * 0.3); png.data[i + 1] = Math.round(png.data[i + 1] * 0.3); png.data[i + 2] = Math.round(png.data[i + 2] * 0.3); }
  for (const p of diff) setPx(png, p.x, A.h - 1 - p.y, [255, 0, 255]);
  for (const r of regions) boxOutline(png, r.x0 - 6, A.h - 1 - r.y1 - 6, r.x1 + 6, A.h - 1 - r.y0 + 6, [0, 255, 255]);
  return png;
}

/**
 * A | B | amplified |A-B| of a (cw x ch) window centred on (cx, cy) (top-left coordinates), each pixel scaled `scale` times by nearest neighbour, 8 px gaps.
 * The window is clamped inside the frame. `outline` draws a yellow rectangle (window coordinates of the frame, top-left) onto the A panel only.
 */
export function triptych(At: PNG, Bt: PNG, cx: number, cy: number, cw: number, ch: number, scale: number, amp: number, outline?: { x0: number; y0: number; x1: number; y1: number }): { png: PNG; win: { x0: number; y0: number; w: number; h: number } } {
  const x0 = Math.max(0, Math.min(At.width - cw, Math.round(cx - cw / 2))), y0 = Math.max(0, Math.min(At.height - ch, Math.round(cy - ch / 2)));
  const gap = 8, pw = cw * scale, ph = ch * scale;
  const png = new PNG({ width: pw * 3 + gap * 2, height: ph });
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 24; png.data[i + 1] = 24; png.data[i + 2] = 24; png.data[i + 3] = 255; }
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const sx = x0 + Math.floor(x / scale), sy = y0 + Math.floor(y / scale), si = (sy * At.width + sx) * 4;
    const put = (panel: number, r: number, g: number, b: number): void => { const o = (y * png.width + panel * (pw + gap) + x) * 4; png.data[o] = r; png.data[o + 1] = g; png.data[o + 2] = b; png.data[o + 3] = 255; };
    put(0, At.data[si], At.data[si + 1], At.data[si + 2]);
    put(1, Bt.data[si], Bt.data[si + 1], Bt.data[si + 2]);
    put(2, Math.min(255, Math.abs(At.data[si] - Bt.data[si]) * amp), Math.min(255, Math.abs(At.data[si + 1] - Bt.data[si + 1]) * amp), Math.min(255, Math.abs(At.data[si + 2] - Bt.data[si + 2]) * amp));
  }
  if (outline) {
    const ox0 = (outline.x0 - x0) * scale, oy0 = (outline.y0 - y0) * scale, ox1 = (outline.x1 + 1 - x0) * scale - 1, oy1 = (outline.y1 + 1 - y0) * scale - 1;
    const sub = new PNG({ width: pw, height: ph });
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const o = (y * png.width + x) * 4, q = (y * pw + x) * 4; sub.data[q] = png.data[o]; sub.data[q + 1] = png.data[o + 1]; sub.data[q + 2] = png.data[o + 2]; sub.data[q + 3] = 255; }
    boxOutline(sub, ox0, oy0, ox1, oy1, [255, 255, 0]);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const o = (y * png.width + x) * 4, q = (y * pw + x) * 4; png.data[o] = sub.data[q]; png.data[o + 1] = sub.data[q + 1]; png.data[o + 2] = sub.data[q + 2]; }
  }
  return { png, win: { x0, y0, w: cw, h: ch } };
}
