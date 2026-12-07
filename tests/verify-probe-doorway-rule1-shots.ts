/**
 * tools/probe-doorway-rule1-shots.ts: the host-side image work on synthetic frames (two differing pixels of known colours), and the page task's syntax.
 */
import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffMap, diffPixels, nearestDoor, regionsOf, shotsTask, topDown, triptych, writeShots, type Frame } from '../tools/probe-doorway-rule1-shots.ts';

const frame = (w: number, h: number, v: number): Frame => { const px = new Uint8Array(w * h * 4); for (let i = 0; i < px.length; i += 4) { px[i] = v; px[i + 1] = v; px[i + 2] = v; px[i + 3] = 255; } return { w, h, px }; };
const poke = (f: Frame, x: number, y: number, c: [number, number, number]): void => { const o = (y * f.w + x) * 4; f.px[o] = c[0]; f.px[o + 1] = c[1]; f.px[o + 2] = c[2]; };

describe('rule1 shots: image work', () => {
  const A = frame(300, 200, 100), B = frame(300, 200, 100);
  poke(B, 50, 20, [90, 100, 100]); poke(B, 53, 21, [100, 100, 120]); poke(B, 250, 150, [100, 70, 100]);
  it('finds the differing pixels (GL row order), merges near ones into regions, and reports the max per-channel delta', () => {
    const d = diffPixels(A, B);
    expect(d.map((p) => [p.x, p.y, p.d])).toEqual([[50, 20, 10], [53, 21, 20], [250, 150, 30]]);
    const r = regionsOf(d, 24);
    expect(r.length).toBe(2);
    expect(r[0]).toMatchObject({ x0: 50, y0: 20, x1: 53, y1: 21, maxDelta: 20 });
    expect(r[0].pixels.length).toBe(2);
    expect(r[1]).toMatchObject({ x0: 250, y0: 150, maxDelta: 30 });
  });
  it('the top-down image flips the rows: GL row 20 of 200 is image row 179', () => {
    const png = topDown(B);
    const o = (179 * 300 + 50) * 4;
    expect([png.data[o], png.data[o + 1], png.data[o + 2]]).toEqual([90, 100, 100]);
  });
  it('the diff map darkens to 30%, paints differing pixels magenta at their flipped rows and boxes each region in cyan', () => {
    const d = diffPixels(A, B), regions = regionsOf(d, 24);
    const m = diffMap(A, d, regions);
    const at = (x: number, y: number): number[] => { const o = (y * m.width + x) * 4; return [m.data[o], m.data[o + 1], m.data[o + 2]]; };
    expect(at(10, 10)).toEqual([30, 30, 30]);
    expect(at(50, 179)).toEqual([255, 0, 255]);
    expect(at(250, 49)).toEqual([255, 0, 255]);
    expect(at(50 - 6, 179)).toEqual([0, 255, 255]); // the left edge of the box around region 1
  });
  it('the triptych is A | B | amplified diff, nearest neighbour at the scale, clamped inside the frame', () => {
    const At = topDown(A), Bt = topDown(B);
    const { png, win } = triptych(At, Bt, 50, 179, 64, 32, 12, 20);
    expect(png.width).toBe(64 * 12 * 3 + 16);
    expect(png.height).toBe(32 * 12);
    const px = (x: number, y: number): number[] => { const o = (y * png.width + x) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; };
    const sx = (50 - win.x0) * 12 + 3, sy = (179 - win.y0) * 12 + 3;
    expect(px(sx, sy)).toEqual([100, 100, 100]);                    // A
    expect(px(64 * 12 + 8 + sx, sy)).toEqual([90, 100, 100]);       // B
    expect(px(2 * (64 * 12 + 8) + sx, sy)).toEqual([200, 0, 0]);    // |A-B| x 20
    expect(triptych(At, Bt, 2, 2, 64, 32, 12, 20).win).toMatchObject({ x0: 0, y0: 0 });
  });
  it('the nearest door is the one whose projected box is closest (0 when touching)', () => {
    const r = regionsOf(diffPixels(A, B), 24)[0];
    const doors = [{ name: 'far', worldBox: [], cameraToCentreM: 9, px: [200, 100, 220, 120] }, { name: 'near', worldBox: [], cameraToCentreM: 5, px: [40, 22, 52, 40] }];
    expect(nearestDoor(r, doors)).toMatchObject({ door: { name: 'near' }, pxGap: 1 });
  });
  it('writes the three frames, a crop pair per region and the JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rule1shots-'));
    try {
      const res = writeShots(dir, A, B, [], { x: 1 }) as { regions: Array<{ files: string[]; pixelCount: number }>; diffPixels: number };
      expect(res.diffPixels).toBe(3);
      for (const f of ['1-A-full.png', '2-B-full.png', '3-diffmap.png', '4-region-1-crop-12x.png', '5-region-1-context-3x.png', '4-region-2-crop-12x.png', '5-region-2-context-3x.png', 'rule1-shots.json']) expect(readFileSync(join(dir, f)).length, f).toBeGreaterThan(0);
      expect(PNG.sync.read(readFileSync(join(dir, '2-B-full.png'))).width).toBe(300);
      expect(JSON.parse(readFileSync(join(dir, 'rule1-shots.json'), 'utf8')).regions[0].pixelCount).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('writes the rule 1 pixel-bound verdict: ok for a differing pixel in a door\'s bottom row, failing for one in its body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rule1shots-'));
    try {
      const door = [{ name: 'server_7a9b401e_Door', worldBox: [], cameraToCentreM: 70, px: [40, 20, 60, 60] }]; // GL order: bottom row y 20
      const a = frame(300, 200, 100), b = frame(300, 200, 100);
      poke(b, 50, 20, [95, 100, 100]);
      const ok = writeShots(dir, a, b, door, {}) as { rule1Bound: { ok: boolean; pixels: number } };
      expect(ok.rule1Bound).toMatchObject({ ok: true, pixels: 1 });
      expect(JSON.parse(readFileSync(join(dir, 'rule1-shots.json'), 'utf8')).rule1Bound.ok).toBe(true);
      poke(b, 50, 40, [95, 100, 100]); // mid-door: a room interior showing
      const bad = writeShots(dir, a, b, door, {}) as { rule1Bound: { ok: boolean; outsideDoorBottom: number } };
      expect(bad.rule1Bound).toMatchObject({ ok: false, outsideDoorBottom: 1 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the page task parses as an async-free script and reads no Node identifier', () => {
    expect(() => new Function(`return ${shotsTask()}`)).not.toThrow();
    expect(shotsTask()).not.toMatch(/\b(require|process|Buffer)\b/);
  });
});
