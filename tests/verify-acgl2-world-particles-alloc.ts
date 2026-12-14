/**
 * acgl2 world particles (A4.4c), host side: `WorldParticleAdopter.frame` (the per-frame word to acgl2 for every adopted emitter) and acgl2's layout of the adopted
 * emitters (`Particles.beginFrame`) allocate nothing once warm. Measured with the windowed probe (tests/_harness/allocProbe.ts), with a positive control in the same test.
 *
 * Its own file on purpose, away from the behaviour tests of verify-acgl2-world-particles.ts: the allocation of an optimized call depends on the type feedback the
 * function has collected, and those tests feed `frame` many different managers and systems. A production host has one manager.
 *
 * The three.js side (`SpellEffects.update`, which steps the systems) is not in the measured step: it is not this feature's cost, and the emitters sit at their cap with a
 * long life so the step is a steady state. What is measured is exactly what A4.4c adds to a frame: the adopter's walk and acgl2's layout of the adopted emitters.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Particles, particleHostOf, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { addChain, addMesh, frame, makeRec, rig } from './_harness/acgl2WorldRig.ts';

const HW = 0x01000777;
const info = (): ParticleEmitterInfo => ({
  id: 0x32000001, emitterType: 1, particleType: 4, birthrate: 1, maxParticles: 20, initialParticles: 20, totalParticles: 0, totalSeconds: 0, lifespan: 1e9, lifespanRand: 0,
  offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6,
  a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1, c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6,
  startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1, hwGfxObjId: HW, gfxObjId: 0,
}) as unknown as ParticleEmitterInfo;

describe('WorldParticleAdopter.frame and the layout of adopted emitters allocate nothing once warm', () => {
  // `view` is the frame's camera: none (no frustum cull), in front of the emitters (the cull test runs and keeps them), behind them (the cull test rejects every emitter).
  for (const view of ['none', 'in view', 'all culled'] as const) it(`4 adopted emitters (opaque and alpha batches), the adopter walked and acgl2's beginFrame run every frame, frustum: ${view}: under the probe ceiling, with a positive control`, () => {
    const r = rig();
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
    const rec = makeRec(HW, [addChain(r, [mesh])]);
    const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
    const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
    const fx = new SpellEffects(new THREE.Scene());
    fx.setParticleView({ viewer: new THREE.Vector3(38, 3, 50) });
    const adopter = new WorldParticleAdopter(fx);
    const src: ParticleFrameSource = {
      offset: { x: 0.1, y: 0, z: 0.5 },
      getFrame(pos, quat) { pos.x = 40; pos.y = 2; pos.z = 55; quat.x = 0; quat.y = 0; quat.z = 0; quat.w = 1; return true; },
      inLandCell: () => true,
    };
    for (let i = 0; i < 4; i++) fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, undefined, undefined, { frameSource: src });
    fx.update(1 / 60);
    const cam = new Float64Array([38, 3, 50]);
    const fr = view === 'in view' ? frame([38, 3, 30]) : view === 'all culled' ? frame([38, 3, 90]) : null;
    const f = fr ? { cameraPos: fr.cameraPos, view: fr.view, proj: fr.proj, degMul: 0 } : { cameraPos: cam, degMul: 0 };
    const step = (): void => { adopter.frame(p); p.beginFrame(f); };
    for (let i = 0; i < 8; i++) step();
    expect(adopter.adoptedCount).toBe(4);
    expect(p.stats.emitters).toBe(4);
    if (view === 'all culled') { expect(p.stats.culled).toBe(4); expect(p.stats.instances).toBe(0); } else { expect(p.stats.culled).toBe(0); expect(p.stats.instances).toBeGreaterThan(0); }
    expect(p.stats.dropped).toBe(0);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`WorldParticleAdopter.frame + Particles.beginFrame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 300_000);
});
