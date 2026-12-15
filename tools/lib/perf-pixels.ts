/**
 * Pixel fidelity capture and comparison for perf-ab. A capture is ONE frame rendered with the page's clocks frozen (frozenTask: performance.now,
 * Date.now and Math.random replay one seeded stream), particles hidden (hideParticlesTask) and the scenario's pins already holding (sky emitters
 * hidden). Unless the scenario's population is `hidden`, every pixel under a server object's projected bounding sphere (grown 1.5x) is MASKED: those
 * objects move between sessions (the plan's measured Holtburg repeat diffs), so a cross-session diff over them measures the world, not the code.
 *
 * Masked pixels travel in the PNG as alpha 0. comparePngs zeroes a pixel masked in either capture, leaves it out of the denominator and reports the
 * percent of the remaining pixels pixelmatch calls different (threshold 0.1, anti-aliasing detection on). A size mismatch is 100%.
 *
 * The page task needs a live game page and is exercised only by perf-ab's first live run; the Node side is unit-tested with PNGs written by pngjs.
 */
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { frozenTask, hideParticlesTask, restoreParticlesTask } from './inline-ab.ts';
import { SERVER_OBJECT_RECORDS_JS } from './server-object-records.ts';
import type { PerfPage, PerfScenario } from './perf-scenario.ts';

export const PIXEL_THRESHOLD = 0.1;
export const MASK_GROW = 1.5;

export interface RawCapture {
  w: number;
  h: number;
  /** base64 of w*h*4 RGBA bytes in GL order (row 0 is the BOTTOM row). */
  b64: string;
  /** Masked rectangles in GL pixel coordinates: [x0, y0, x1, y1] (inclusive-exclusive), y up from the bottom. */
  masks: Array<[number, number, number, number]>;
}

/** Page expression: freeze, hide particles, render one frame, read it back, restore. Returns a RawCapture. */
export function capturePixelsTask(maskServerObjects: boolean): string {
  return frozenTask(`(reseed) => {
    const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    reseed(); sm.render();
    const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let bin = ''; for (let i = 0; i < px.length; i += 0x8000) bin += String.fromCharCode.apply(null, px.subarray(i, i + 0x8000));
    const masks = [];
    if (${maskServerObjects}) {
      ${SERVER_OBJECT_RECORDS_JS}
      const cam = sm.camera; cam.updateMatrixWorld();
      const V = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements;
      const all = ac.serverObjectManager && ac.serverObjectManager.getAllObjects && ac.serverObjectManager.getAllObjects();
      if (all) for (const [, o] of all) {
        // A server object is its record (C1b-3f-5): it is drawn while record.drawn holds, at record.pos (the Y-up place a three root had). The old root was a Group with no
        // geometry, so the mask was always the root's origin with a 2 m sphere (grown by MASK_GROW): the same here.
        const rec = recOf(o); if (!rec || !rec.drawn) continue;
        const cx = rec.pos[0], cy = rec.pos[1], cz = rec.pos[2], r = 2;
        const vx = V[0]*cx + V[4]*cy + V[8]*cz + V[12], vy = V[1]*cx + V[5]*cy + V[9]*cz + V[13], vz = V[2]*cx + V[6]*cy + V[10]*cz + V[14];
        if (vz >= -0.1) continue; // behind the camera
        const clipW = -vz;
        const ndcX = (P[0]*vx) / clipW, ndcY = (P[5]*vy) / clipW;
        // |P[0]|, |P[5]|: the game camera's projection is mirrored in x (P[0] < 0, found live 2026-12-15: a signed radius made every rectangle run backwards, so no pixel was masked).
        const rx = (Math.abs(P[0])*r*${MASK_GROW}) / clipW, ry = (Math.abs(P[5])*r*${MASK_GROW}) / clipW;
        const x0 = Math.floor((ndcX - rx) * 0.5 * w + 0.5 * w), x1 = Math.ceil((ndcX + rx) * 0.5 * w + 0.5 * w);
        const y0 = Math.floor((ndcY - ry) * 0.5 * h + 0.5 * h), y1 = Math.ceil((ndcY + ry) * 0.5 * h + 0.5 * h);
        if (x1 < 0 || y1 < 0 || x0 > w || y0 > h) continue;
        // A rectangle with no area is a defect of the projection (a sign, a NaN), never a real object: the live run of 2026-12-15 masked 0 px for want of this check.
        if (!(x1 > x0) || !(y1 > y0)) throw new Error('perf-pixels: the mask rectangle of server object ' + (o.guid >>> 0).toString(16) + ' has no area (' + x0 + ',' + y0 + ',' + x1 + ',' + y1 + '): the projection is not usable');
        masks.push([Math.max(0, x0), Math.max(0, y0), Math.min(w, x1), Math.min(h, y1)]);
      }
    }
    return { w, h, b64: btoa(bin), masks };
  }`);
}

/** Take one capture on a live page: particles hidden around it, restored after. */
export async function capturePixels(page: PerfPage, scenario: Pick<PerfScenario, 'population'>): Promise<RawCapture> {
  await page.evaluate(hideParticlesTask());
  try {
    return (await page.evaluate(capturePixelsTask(scenario.population.mode !== 'hidden'))) as RawCapture;
  } finally {
    await page.evaluate(restoreParticlesTask());
  }
}

/** A top-down RGBA PNG from a capture: rows flipped from GL order, masked rectangles written as alpha 0. Returns the PNG and the masked share (percent). */
export function encodeCapture(c: RawCapture): { png: Buffer; maskedPct: number } {
  const raw = Buffer.from(c.b64, 'base64');
  if (raw.length !== c.w * c.h * 4) throw new Error(`capture is ${raw.length} bytes, expected ${c.w * c.h * 4} for ${c.w}x${c.h}`);
  const img = new PNG({ width: c.w, height: c.h });
  for (let y = 0; y < c.h; y++) raw.copy(img.data, (c.h - 1 - y) * c.w * 4, y * c.w * 4, (y + 1) * c.w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  let masked = 0;
  const seen = new Uint8Array(c.w * c.h);
  for (const [x0, y0, x1, y1] of c.masks) {
    for (let gy = Math.max(0, y0); gy < Math.min(c.h, y1); gy++) {
      const row = c.h - 1 - gy;
      for (let x = Math.max(0, x0); x < Math.min(c.w, x1); x++) {
        const k = row * c.w + x;
        if (!seen[k]) { seen[k] = 1; masked++; }
        img.data[k * 4 + 3] = 0;
      }
    }
  }
  return { png: PNG.sync.write(img), maskedPct: (100 * masked) / (c.w * c.h) };
}

/** Percent of unmasked pixels that differ between two PNG captures (alpha 0 in either = masked). */
export function comparePngs(a: Buffer, b: Buffer): number {
  const A = PNG.sync.read(a), B = PNG.sync.read(b);
  if (A.width !== B.width || A.height !== B.height) return 100;
  const n = A.width * A.height;
  let masked = 0;
  for (let i = 0; i < n; i++) {
    if (A.data[i * 4 + 3] === 0 || B.data[i * 4 + 3] === 0) {
      masked++;
      for (let k = 0; k < 4; k++) { A.data[i * 4 + k] = 0; B.data[i * 4 + k] = 0; }
    }
  }
  const live = n - masked;
  if (live <= 0) throw new Error('every pixel is masked: nothing to compare');
  const diff = pixelmatch(A.data, B.data, undefined, A.width, A.height, { threshold: PIXEL_THRESHOLD, includeAA: false });
  return (100 * diff) / live;
}
