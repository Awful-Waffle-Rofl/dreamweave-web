/**
 * The perf-pixels server-object mask (tools/lib/perf-pixels.ts capturePixelsTask), run as page source in node:vm against a fake window whose server objects are
 * ObjectRecords (C1b-3f-5). The live run of 2026-12-15 found the mask empty: the game camera's projection is mirrored in x (P[0] < 0), so a signed radius made every
 * rectangle run backwards and no pixel was masked. The cases pin the rectangle itself (position, size, orientation of the sign), not only that some rectangle exists.
 * No three: the camera is plain matrices.
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { MASK_GROW, capturePixelsTask, encodeCapture, type RawCapture } from '../tools/lib/perf-pixels.ts';

const W = 640, H = 320;
type Rec = { geometry: boolean; drawn: boolean; pos: Float64Array };
const rec = (x: number, y: number, z: number, o: Partial<Rec> = {}): Rec => ({ geometry: true, drawn: true, pos: Float64Array.of(x, y, z), ...o });

/** Identity view (camera at the origin looking down -z); the projection's x term is the case under test. */
function capture(p0: number, objs: Rec[]): RawCapture {
  const P = new Array<number>(16).fill(0); P[0] = p0; P[5] = 1.8; P[10] = -1; P[11] = -1;
  const V = new Array<number>(16).fill(0); V[0] = V[5] = V[10] = V[15] = 1;
  const gl = { drawingBufferWidth: W, drawingBufferHeight: H, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, readPixels: (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, out: Uint8Array) => { out.fill(7); } };
  const camera = { updateMatrixWorld: () => undefined, matrixWorldInverse: { elements: V }, projectionMatrix: { elements: P } };
  const sm = { camera, render: () => undefined, renderer: { getContext: () => gl } };
  const all = new Map(objs.map((r, i) => [i + 1, { guid: i + 1, record: r }]));
  const win = { performance: { now: () => 1 }, __ac: { sceneManager: sm, serverObjectManager: { getAllObjects: () => all } } };
  return vm.runInNewContext(capturePixelsTask(true), { window: win, btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'), Date, Math, Uint8Array, String, Object }) as RawCapture;
}

describe('perf-pixels server-object mask', () => {
  it('an object 20 m ahead on the screen centre masks a rectangle of its 2 m sphere grown by MASK_GROW, centred on it, whichever way P[0] points', () => {
    for (const p0 of [0.9, -0.9]) {
      const c = capture(p0, [rec(0, 0, -20)]);
      expect(c.masks).toHaveLength(1);
      const [x0, y0, x1, y1] = c.masks[0];
      const halfX = Math.abs(p0) * 2 * MASK_GROW / 20 * 0.5 * W, halfY = 1.8 * 2 * MASK_GROW / 20 * 0.5 * H;
      expect(x1 - x0, `width at P0 ${p0}`).toBeGreaterThan(0);
      expect(y1 - y0).toBeGreaterThan(0);
      expect((x0 + x1) / 2).toBeCloseTo(W / 2, 0);
      expect((y0 + y1) / 2).toBeCloseTo(H / 2, 0);
      expect(x1 - x0).toBeLessThanOrEqual(Math.ceil(2 * halfX) + 1);
      expect(x1 - x0).toBeGreaterThanOrEqual(Math.floor(2 * halfX));
      expect(y1 - y0).toBeGreaterThanOrEqual(Math.floor(2 * halfY));
    }
  });
  it('a mirrored projection mirrors the rectangle: an object to the view\'s right lands left of centre when P[0] < 0, right of it when P[0] > 0', () => {
    const right = capture(0.9, [rec(5, 0, -20)]).masks[0], mirrored = capture(-0.9, [rec(5, 0, -20)]).masks[0];
    expect((right[0] + right[2]) / 2).toBeGreaterThan(W / 2);
    expect((mirrored[0] + mirrored[2]) / 2).toBeLessThan(W / 2);
  });
  it('the encoded capture masks a positive number of pixels (the live defect read 0.00 %)', () => {
    for (const p0 of [0.9, -0.9]) expect(encodeCapture(capture(p0, [rec(0, 0, -20)])).maskedPct).toBeGreaterThan(1);
  });
  it('an undrawn record, a partless one, one behind the camera and one off screen add no rectangle', () => {
    const c = capture(-0.9, [rec(0, 0, -20, { drawn: false }), rec(0, 0, -20, { geometry: false }), rec(0, 0, 20), rec(500, 0, -20), rec(0, 0, -20)]);
    expect(c.masks).toHaveLength(1);
  });
  it('F4e: a projection that gives a rectangle no area (a NaN term) throws instead of masking nothing and reporting success', () => {
    expect(() => capture(Number.NaN, [rec(0, 0, -20)])).toThrow(/has no area/);
  });
});
