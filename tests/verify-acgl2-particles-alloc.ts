/**
 * acgl2 particles (A4.4b): the per-frame path allocates nothing once warm. Measured with the windowed probe (tests/_harness/allocProbe.ts: windows that ran a GC are
 * discarded, an empty-body floor, a positive control), in a file of its own so no other probe has shaped V8's feedback first.
 *
 * What the old youngGrowth reading of this file hid: a frame read anywhere from 5 B to 133 B depending on the run. The mechanism, verified by mutation with V8's
 * inlining off: `ParticleEmitter.readFrame` passed the parent's position to `sim.setFrameOrigin(x, y, z)` as three doubles read from a typed array, and
 * `Particles.landCell` passed two more to `landCellCenterInto`. A double argument that comes out of a typed-array read is a fresh unboxed value, and a call V8
 * does not inline boxes it (16 B each): 32 B per emitter for the origin and 32 B per land-cell emitter for the cell centre, 128 B for these two emitters
 * together. Whether those calls are inlined depends on the run (the inlining budget is shared by everything compiled before it in the worker), so the same frame
 * read 0 B in one run and 64 or 128 B in the next (the 69 and 133 B readings are those plus the probe's floor). Both calls are gone: the frame is written into
 * the sim's own fields and the cell centre is computed inline. Mutation proof: restoring only the `setFrameOrigin` call reads 64 B in test 1 (inlining off).
 *
 * Two tests, and the first is what makes the second trustworthy. (1) The update stage with V8's inlining turned off (`--no-turbo-inlining` set at run time, restored
 * in `finally`): the stand-in for "the call was not inlined", so the boxing shows in EVERY run instead of in some of them. Before the fix this read 128 B per frame
 * every run; the bound is 1 B. (2) The whole host frame through `Acgl2` (parent move, `update`, `beginFrame`, `drawOpaque`, `drawAlpha`) with both particle alpha
 * records AND the world's own alpha records present, so `executeWithParticles` (the splitter over the world alpha list, the land / env filter) runs for real; the bound
 * is 12 B per frame (less than one boxed double), with the positive control in the same test.
 *
 * Not claimed: that the frame is 0 B with inlining off. With `--no-turbo-inlining` the rest of `beginFrame` (and the world's own cull) reads about 2.4 KB per frame; that
 * is the stand-in over-reporting every non-inlined double in the whole renderer, not a measurement of the particle path, and it is out of this file's scope.
 *
 * The emitters sit at their cap with a long life: an emission draws from the injected random stream and V8 boxes the double a non-inlined stream returns, which is
 * the stream's cost and not the renderer's (the same exclusion verify-world-geom-particle-kinematics.ts makes).
 */
import * as v8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, Particles, particleHostOf, type DrawTarget, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const HW = 0x01000777;
const TARGET: DrawTarget = { framebuffer: null, width: 640, height: 480 };

function emitter(over: Record<string, unknown>): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 4, birthrate: 1, maxParticles: 20, initialParticles: 20, totalParticles: 0, totalSeconds: 0, lifespan: 1e9, lifespanRand: 0,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6,
    a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1, c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6,
    startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

function rigParticles() {
  const r = rig();
  // The world's own alpha records, in front of the camera at several distances: the particle alpha records are merged into them by `executeWithParticles`.
  const slot = r.w.addBlock(blockId(0, 0));
  const wchain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { radius: 3 })]);
  for (let i = 0; i < 6; i++) r.w.addPart(slot, wchain, matrix(2 + i * 3, 2, 80 + i * 6), 2 + i * 3, 2, 80 + i * 6);
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
  // Three levels: get_max_degrade_distance takes the second-to-last level's max_dist from 3 levels up (the first level's, 20 m, with two), which would degrade the emitter out.
  // Level 0 a plain level to 20 m, beyond it a billboard level (mode 2): both the degrade pick and the billboard re-orientation run.
  const chain = addChain(r, [mesh, mesh, mesh], [
    { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 20, maxDist: 20 },
    { gfxObjId: 2, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
    { gfxObjId: 3, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
  ] as never);
  const rec = makeRec(HW, [chain]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  (r.a as unknown as { particles: Particles | null }).particles = p; // `Acgl2.beginFrame` / `drawOpaque` / `drawAlpha` drive it, as the host's attached module is
  const m = matrix(0, 0, 0);
  const rng = (): number => 0.37;
  p.start(emitter({}), { matrix: m }, -1, { x: 0.1, y: 0, z: 0.5 }, { rng, inLandCell: true });
  p.start(emitter({ particleType: 3, startTrans: 0, finalTrans: 0 }), { matrix: m }, -1, { x: 0, y: 0, z: 0 }, { rng, inLandCell: true });
  const f = frame([0, 1, 40]);
  const clock = new Float64Array(1); // not a captured `let`: a double in a closure context is boxed on every write
  const move = (): void => {
    clock[0] += 0.016;
    m[12] = 5 * Math.sin(clock[0]); m[14] = 5 * Math.cos(clock[0]); // the parent moves
    f.cameraPos[0] = 30 * Math.sin(clock[0] * 0.3); // the camera swings through the 20 m degrade boundary
  };
  for (let i = 0; i < 4; i++) { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); } // real fake-GL frames first (uploads and first binds)
  r.fake.setQuiet(true);
  return { r, p, move, f };
}

describe('acgl2 particles - the per-frame path allocates nothing once warm', () => {
  it('the update stage with V8 inlining off (the stand-in for a call that was not inlined): no boxed double per emitter per frame', () => {
    const { r, p, move } = rigParticles();
    v8.setFlagsFromString('--no-turbo-inlining');
    try {
      const step = (): void => { move(); p.update(0.016); };
      const got = allocPerFrame(step, { frames: 500 });
      expect(p.stats.emitters).toBe(2);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(1); // 128 before the fix, in every run with inlining off
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      v8.setFlagsFromString('--turbo-inlining');
      r.fake.setQuiet(false);
    }
  }, 300_000);

  it('a whole host frame through Acgl2 (parent move, update, beginFrame, drawOpaque, drawAlpha with particle AND world alpha records) stays under one boxed double per frame', () => {
    const { r, p, move, f } = rigParticles();
    try {
      const step = (): void => { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
      const got = allocPerFrame(step);
      expect(p.stats.emitters).toBe(2);
      expect(p.stats.instances).toBeGreaterThan(0);
      expect(p.stats.dropped).toBe(0);
      expect(r.w.alphaCount).toBeGreaterThan(0); // the splitter really has a world list to merge into
      expect(p.recordCount(1)).toBeGreaterThan(0); // and particle alpha records to place
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(12);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 300_000);
});
