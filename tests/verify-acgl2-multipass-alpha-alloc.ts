/**
 * Multiple Pass Alpha allocates nothing per frame: the whole world frame (beginFrame, drawOpaque, drawAlpha) with the effect on, once the blended pipeline table exists, against the same frame with
 * it off. Its own file, away from the behaviour tests (allocation probes need a quiet fake GL and a warm function), modelled on verify-acgl2-soft-glow-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import * as v8 from 'node:v8';
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/draw/Pipelines.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';

const ORDERS: Array<{ name: string; depthFirst: boolean; cut: number }> = [
  { name: 'depth first with a depth cut', depthFirst: true, cut: 0.6 },
  { name: 'legacy order (mpaDepthFirst off)', depthFirst: false, cut: 0 },
];

describe('the multi-pass alpha frame allocates nothing per frame once its pipeline table exists', () => {
  for (const order of ORDERS) it(`beginFrame + drawOpaque + drawAlpha with the effect on (${order.name}) adds under the probe ceiling over the same frame with it off, with a positive control and a check the blended table really ran`, () => {
    // Worst case on every machine (as verify-acgl2-soft-glow-alloc.ts): no inlining, so a double passed to a call is boxed wherever it is passed.
    v8.setFlagsFromString('--no-turbo-inlining');
    try {
      const r = rig();
      (r.fake.gl as unknown as { getError: () => number }).getError = () => r.fake.gl.NO_ERROR;
      const s0 = r.w.addBlock(blockId(0, 0));
      const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 2 })]);
      const m = matrix(96, 2, 96);
      r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
      const target = { framebuffer: null, width: 640, height: 480 };
      const f = frame([96, 30, -250]);
      // Both frame objects have ONE shape (the host's frame input always carries `multiPassAlpha`): two shapes through beginFrame read a constant bytes/frame high on the one that differs.
      const fOff = { ...f, multiPassAlpha: false, multiPassAlphaDepthFirst: order.depthFirst, multiPassAlphaDepthCut: order.cut };
      const fOn = { ...f, multiPassAlpha: true, multiPassAlphaDepthFirst: order.depthFirst, multiPassAlphaDepthCut: order.cut };
      const stepOn = (): void => { r.a.beginFrame(fOn); r.a.drawOpaque(target); r.a.drawAlpha(target); };
      const stepOff = (): void => { r.a.beginFrame(fOff); r.a.drawOpaque(target); r.a.drawAlpha(target); };
      for (let i = 0; i < 5; i++) stepOn(); // builds the blended table
      const lists = r.a.multiPassAlphaStats.lists, depths = r.a.multiPassAlphaStats.depthPasses;
      expect(lists).toBeGreaterThan(0);
      r.fake.setQuiet(true);
      for (let i = 0; i < 8; i++) { stepOn(); stepOff(); }
      const off = allocPerFrame(stepOff, { frames: 1500, warmup: 15000 });
      const on = allocPerFrame(stepOn, { frames: 1500, warmup: 15000 });
      console.log(`multi-pass alpha on: ${describeAlloc(on)}; off: ${describeAlloc(off)}`);
      expect(r.a.multiPassAlphaStats.depthPasses).toBeGreaterThan(depths); // the depth-only redraw ran inside the measured frames too
      expect(r.a.multiPassAlphaStats.lists).toBeGreaterThan(lists); // the probe ran the effect's draw, not a table it never used
      expect(on.bytesPerFrame - off.bytesPerFrame, `on ${describeAlloc(on)} vs off ${describeAlloc(off)}`).toBeLessThan(8);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      r.fake.setQuiet(false);
    } finally { v8.setFlagsFromString('--turbo-inlining'); }
  });
});
