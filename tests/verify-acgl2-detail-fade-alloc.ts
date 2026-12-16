/**
 * V4 detail fade: zero allocation per frame once warm, with parts that fade in and out. Its own file (like verify-acgl2-list-fill-alloc.ts): a probe run after the other tests of a worker
 * shares V8's feedback with every frame shape they fed World.cull and reads their megamorphic cost (measured: 15.7 B/frame with the fade OFF, in the shared worker; 0 here and in a fresh process).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';

const OX = 60, OZ = 60;
const NEAR_CAM: [number, number, number] = [OX, 0, OZ - 5];
const FAR_CAM: [number, number, number] = [OX, 0, OZ - 8];
const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
const mk = (cam: [number, number, number], fade: boolean): any => ({ ...frame(cam), degradeDistance: 0, timeSec: 0.001, detailFade: fade });

function scene() {
  const r = rig({ dynamicParts: 16 });
  const slot = r.w.addBlock(blockId(0, 0));
  const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 0.5 });
  const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
  const chain = addChain(r, [near, far], [lod(1, 0, 6, 6), lod(2, 6, 1e9, 1e9)]);
  r.w.addPart(slot, chain, matrix(OX, 0, OZ), OX, 0, OZ, 0);
  return r;
}

describe('V4 detail fade: allocation', () => {
  for (const fade of [false, true]) {
    it(`culling a part that switches level every 8 frames allocates nothing once warm (fade ${fade ? 'ON: each switch is a 5 frame fade' : 'OFF'}); the positive control reads far above`, () => {
      const r = scene();
      const clock = new Float64Array(1), k = new Int32Array(1);
      const fN = mk(NEAR_CAM, fade), fF = mk(FAR_CAM, fade);
      const once = (): void => {
        clock[0] += 0.05; k[0]++;
        const f = (k[0] >> 3) & 1 ? fF : fN;
        f.timeSec = clock[0];
        r.w.cull(f);
      };
      r.fake.setQuiet(true);
      try {
        const res = allocPerFrame(once, { frames: 2000 });
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(res.noiseFloor + 1);
        let faded = 0; // outside the probe: the loop really fades (ON) or never does (OFF)
        for (let i = 0; i < 64; i++) { once(); if (r.w.fadingParts > 0) faded++; }
        if (fade) expect(faded).toBeGreaterThan(10); else expect(faded).toBe(0);
        const control = positiveControl();
        expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      } finally {
        r.fake.setQuiet(false);
      }
    }, 120_000);
  }
});
