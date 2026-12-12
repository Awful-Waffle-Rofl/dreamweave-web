/**
 * acgl2 particles (A4.4): a MEASUREMENT of the per-frame young-generation growth, not a pin of zero. A frame is the whole host sequence: the parent moves,
 * `update(dt)` (parent read, advance, kill / emission checks, outputs), `beginFrame` (degrade level per particle, billboard re-orientation, the sort, the
 * instance write) and both draws (record walk, GL calls on the fake). The growth is read as young-generation growth over a long window
 * (tests/_harness/youngGrowth.ts), with a positive control measured the same way so a probe that has gone blind fails.
 *
 * What this file does NOT claim: that the frame allocates nothing. Stage probes (2026-12-12, 6000 frames each) found a residual of about 70 B per frame
 * (about 0.4 MB over 6000 frames) that moves between the `update` stage and the `beginFrame` stage depending on what V8 inlined in that run, and a hard bound
 * below it failed 4 of 5 isolated runs of the previous version of this file. So the only bound here is the regression guard for the classes of bug that were
 * actually found: `Math.hypot` boxing its result (25 MB over 6000 frames, now `Math.sqrt`), a boxed computed double passed to a call that is not inlined, a
 * captured `let` double in a closure, and a per-frame object. Each of those reads well over 2 MB at this size.
 *
 * The allocation harness itself (making a stable sub-100-KB pin possible) belongs to a separate acgl2 allocation investigation (branch `acgl2-alloc`); when
 * it lands, tighten the bound here instead of probing again in this file.
 *
 * The emitters sit at their cap with a long life: an emission draws from the injected random stream and V8 boxes the double a non-inlined stream
 * returns, which is the stream's cost and not the renderer's (the same exclusion verify-world-geom-particle-kinematics.ts makes).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, Particles, particleHostOf, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const HW = 0x01000777;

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
  const m = matrix(0, 0, 0);
  const rng = (): number => 0.37;
  p.start(emitter({}), { matrix: m }, -1, { x: 0.1, y: 0, z: 0.5 }, { rng, inLandCell: true });
  p.start(emitter({ particleType: 3, startTrans: 0, finalTrans: 0 }), { matrix: m }, -1, { x: 0, y: 0, z: 0 }, { rng, inLandCell: true });
  const camPos = new Float64Array([0, 1, 40]);
  const f = { cameraPos: camPos, degMul: 0 };
  const clock = new Float64Array(1); // not a captured `let`: a double in a closure context is boxed on every write
  const move = (): void => {
    clock[0] += 0.016;
    m[12] = 5 * Math.sin(clock[0]); m[14] = 5 * Math.cos(clock[0]); // the parent moves
    camPos[0] = 30 * Math.sin(clock[0] * 0.3); // the camera swings through the 20 m degrade boundary
  };
  for (let i = 0; i < 4; i++) { move(); p.update(0.016); p.beginFrame(f); p.draw(0); p.draw(1); } // real fake-GL frames first (uploads and first binds)
  r.fake.setQuiet(true);
  return { r, p, f, move };
}

describe('acgl2 particles - the per-frame path is MEASURED (young-generation growth over 6000 frames; the bound is a hypot-class regression guard, not a zero pin)', () => {
  it('a whole frame (parent move, update, beginFrame, both draws) stays under a loose bound; the figure is printed', () => {
    const { r, p, f, move } = rigParticles();
    try {
      const frame = (): void => { move(); p.update(0.016); p.beginFrame(f); p.draw(0); p.draw(1); };
      for (let i = 0; i < 6000; i++) frame(); // warm-up
      expect(p.stats.emitters).toBe(2); // both emitters alive and reading their moving parent every update
      expect(p.stats.instances).toBeGreaterThan(0);
      const growth = youngGrowth(frame, 6000);
      console.log(`acgl2 particles frame: ${growth} bytes of young-generation growth over 6000 frames of 2 emitters (${(growth / 6000).toFixed(1)} B per frame)`);
      expect(growth).toBeGreaterThanOrEqual(0);
      expect(growth).toBeLessThan(2_000_000); // `Math.hypot` boxing read 25 MB here; one boxed double per frame reads about 0.1 MB, so this does not catch that, and is not meant to
      expect(p.stats.dropped).toBe(0);
      // positive control: the probe is not blind (a typed array per frame inside this very loop reads high), and it stands clear of the measurement
      expect(controlGrowth()).toBeGreaterThan(250_000);
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { frame(); keep = new Float64Array(64); }, 6000);
      void keep;
      expect(control).toBeGreaterThan(growth + 250_000);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 180_000);
});
