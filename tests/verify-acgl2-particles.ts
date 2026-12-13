/**
 * acgl2 particles (A4.4), the manager and the draw: what the particle draw RECEIVES. No dats: a hand-built arena mesh and chain on the fake GL, a stand-in
 * model library, hand-derived emitters.
 *
 *  - instance data for a known emitter at a known time (position relative to the camera, scale, rotation, opacity), derived on paper;
 *  - the records and GL calls the draw issues for them (instance count, element range, divisors, the u_draw surface slot, the instance upload);
 *  - a fading emitter draws through the alpha pipeline, a plain one through the opaque pipeline; particles far to near within an alpha mesh;
 *  - the retail update pacing (`CPhysicsObj::update_object` @ 00515d10: drop below 0.0002 s, ignore above 2 s, 0.2 s chunks, carried remainder);
 *  - ShouldDrawParticles' distance half, the parents (matrix, dynamic object, static part), stop / destroy, the retail "no HW gfxobj, no emitter" rule,
 *    the staging capacity bound.
 * The sim itself is pinned by verify-acgl2-particles-golden.ts.
 */
import { describe, expect, it } from 'vitest';
import { ParticleEmitterSim, landCellCenterInto, selectDegradeLevel, selectDegradeLevelIn } from '@ac/world-geom';
import { ParticleSplitter, particleSplit } from '../packages/acgl2/src/draw/ParticleSplit.js';
import { ParticleEmitter, PARENT_POSED, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, Particles, PARTICLE_MAX_QUANTUM, particleHostOf, type ParticleHost } from '../packages/acgl2/src/index.js';
import type { ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { meshFragment } from '../packages/acgl2/src/shaders/mesh.js';
import { particleFragment } from '../packages/acgl2/src/shaders/particle.js';
import { PART_CELL } from '../packages/acgl2/src/world/World.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const HW = 0x01000777;

/** The emitter fields the simulation reads, plus the draw's (HW gfxobj). Still particles (type 1), nothing random unless a test asks. */
function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 3, initialParticles: 3, totalParticles: 0, totalSeconds: 0,
    lifespan: 100, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
    startScale: 2, finalScale: 2, scaleRand: 0, startTrans: 0.25, finalTrans: 0.25, transRand: 0, isParentLocal: 0,
    hwGfxObjId: HW, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

interface Setup { r: Rig; p: Particles; host: ParticleHost; released: () => number; mesh: number; chain: number }

/** A rig whose model library hands back one chain (one mesh, batches of `pipelines`) for the HW gfxobj; a Particles on it. */
function setup(pipelines: number[] = [PIPE_MESH_ALPHA], capacity?: number, maxDists: number[] | null = null, maxCapacity?: number): Setup {
  const r = rig();
  const mesh = addMesh(r, pipelines);
  const chain = maxDists
    ? addChain(r, maxDists.map(() => mesh), maxDists.map((d, k) => ({ gfxObjId: 1 + k, degradeMode: 1, minDist: 0, idealDist: d, maxDist: d })) as never)
    : addChain(r, [mesh]);
  const rec = makeRec(HW, [chain]);
  let released = 0;
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => (id === HW ? rec : null),
    retainObject: () => { /* counted by released() */ },
    releaseObject: () => { released++; },
  } as unknown as ModelLib;
  const host = particleHostOf(r.a, lib);
  const p = new Particles(host, { getFileData: () => null }, capacity, null, undefined, 1, maxCapacity);
  return { r, p, host, released: () => released, mesh, chain };
}

const cam = (x: number, y: number, z: number, degMul = 0): { cameraPos: Float64Array; degMul: number } => ({ cameraPos: new Float64Array([x, y, z]), degMul });
const f32 = Math.fround;

describe('acgl2 particles - what the draw receives', () => {
  it('instance data of a known emitter: three Still particles at the parent, seen from 10 m away', () => {
    const s = setup();
    const h = s.p.start(info(), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, { rng: () => 0.5, inLandCell: true });
    expect(h).toBeGreaterThan(0);
    s.p.beginFrame(cam(90, 5, -40));
    expect(s.p.instanceCount).toBe(3);
    const d = s.p.instanceData;
    for (let i = 0; i < 3; i++) {
      const o = i * 9;
      // camera-relative position (100-90, 5-5, -40+40), scale, orientation (identity parent), opacity 1 - translucency 0.25
      expect(Array.from(d.subarray(o, o + 9))).toEqual([10, 0, 0, 2, 0, 0, 0, 1, f32(0.75)]);
    }
    expect(s.p.stats).toMatchObject({ emitters: 1, particles: 3, instances: 3, degradedOut: 0 });
  });

  it('the position is the f64 difference: a particle 1e5 m from the origin: the difference is taken in f64 from f32 positions, within f32 spacing', () => {
    const s = setup();
    s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(100000.123, 5, -70000.456) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(99990.123, 5, -70000.456));
    // The sim's output is f32 (as in three.js): 100000.123 -> f32 spacing 0.0078; the difference is taken in f64 from that.
    expect(s.p.instanceData[0]).toBeCloseTo(10, 1);
    expect(Math.abs(s.p.instanceData[0] - 10)).toBeLessThan(0.01);
  });

  it('the draw: one instanced draw per batch with the instance count, the surface slot in u_draw, divisor-1 attributes and one upload of the instance floats', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    s.p.start(info(), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(90, 5, -40));
    const fake = s.r.fake;
    const from = fake.log.length;
    expect(s.p.recordCount(1)).toBe(1);
    expect(s.p.recordCount(0)).toBe(0);
    expect(s.p.draw(0)).toBe(0);
    expect(s.p.draw(1)).toBe(1);
    const calls = fake.since(from);
    const draws = calls.filter((c) => c.name === 'drawElementsInstanced');
    expect(draws).toHaveLength(1);
    const rec = s.p.recordInfo(1, 0);
    expect(draws[0].args.slice(1)).toEqual([rec.count, fake.gl.UNSIGNED_INT, rec.first * 4, 3]);
    const divisors = calls.filter((c) => c.name === 'vertexAttribDivisor').map((c) => c.args.join(','));
    expect(divisors).toEqual(expect.arrayContaining(['4,1', '5,1', '6,1']));
    const isInstanceUpload = (c: { name: string; args: unknown[] }): boolean => c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && (c.args[2] as Float32Array).length === s.p.instanceData.length; // the log holds copies; the arena's own uploads are other sizes
    const uploads = calls.filter(isInstanceUpload);
    expect(uploads).toHaveLength(1);
    expect(uploads[0].args.slice(1, 2)).toEqual([0]);
    expect(uploads[0].args[3]).toBe(0);
    expect(uploads[0].args[4]).toBe(3 * 9);
    expect(Array.from((uploads[0].args[2] as Float32Array).subarray(0, 9))).toEqual([10, 0, 0, 2, 0, 0, 0, 1, f32(0.75)]); // the bytes that reached the buffer
    const u = calls.filter((c) => c.name === 'uniform2i').map((c) => c.args.slice(1).join(','));
    expect(u).toContain(`0,${rec.slot}`);
    // The attributes point at the instance run: 36-byte stride, position+scale, rotation, opacity.
    const ptr = calls.filter((c) => c.name === 'vertexAttribPointer' && (c.args[0] as number) >= 4).map((c) => c.args.join(','));
    expect(ptr).toEqual([`4,4,${fake.gl.FLOAT},false,36,0`, `5,4,${fake.gl.FLOAT},false,36,16`, `6,1,${fake.gl.FLOAT},false,36,32`]);
  });

  it('a second draw of the same frame uploads nothing again; a new frame uploads once more', () => {
    const s = setup([PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
    s.p.start(info({ startTrans: 0, finalTrans: 0 }), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(90, 5, -40));
    const fake = s.r.fake;
    const from = fake.log.length;
    expect(s.p.draw(0)).toBe(1);
    expect(s.p.draw(1)).toBe(1);
    expect(fake.since(from).filter((c) => c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && (c.args[2] as Float32Array).length === s.p.instanceData.length)).toHaveLength(1);
    s.p.beginFrame(cam(91, 5, -40));
    const from2 = fake.log.length;
    s.p.draw(0);
    expect(fake.since(from2).filter((c) => c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && (c.args[2] as Float32Array).length === s.p.instanceData.length)).toHaveLength(1);
  });

  it('pipelines: a plain emitter keeps opaque / clip in the opaque pass; a fading one draws them through the alpha pipeline (retail SetSurface with a faded part)', () => {
    const s = setup([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA]);
    s.p.start(info({ startTrans: 0, finalTrans: 0 }), { matrix: matrix(1, 2, 3) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(0, 2, 3));
    expect([0, 1].map((i) => s.p.recordInfo(0, i).pipeline)).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]);
    expect(s.p.recordInfo(1, 0).pipeline).toBe(PIPE_MESH_ALPHA);
    const f = setup([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA]);
    f.p.start(info({ startTrans: 0, finalTrans: 0.5 }), { matrix: matrix(1, 2, 3) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    f.p.beginFrame(cam(0, 2, 3));
    expect(f.p.recordCount(0)).toBe(0);
    expect(f.p.recordCount(1)).toBe(3);
    for (let i = 0; i < 3; i++) expect(f.p.recordInfo(1, i).pipeline).toBe(PIPE_MESH_ALPHA);
  });

  it('alpha particles of one mesh are laid out far to near', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    // Still particles spread along x by the seeded offset draw: positions differ, so the order is observable.
    let n = 0;
    const rng = (): number => { n++; return ((n * 0.6180339887) % 1); };
    s.p.start(info({ maxParticles: 12, initialParticles: 12, offsetDir: { x: 1, y: 0, z: 0 }, minOffset: 1, maxOffset: 9 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { rng, inLandCell: true });
    s.p.beginFrame(cam(-5, 0.3, 0));
    expect(s.p.instanceCount).toBe(12);
    const d = s.p.instanceData;
    const dist = (i: number): number => Math.hypot(d[i * 9], d[i * 9 + 1], d[i * 9 + 2]);
    for (let i = 1; i < 12; i++) expect(dist(i)).toBeLessThanOrEqual(dist(i - 1) + 1e-6);
    expect(dist(0)).toBeGreaterThan(dist(11) + 0.5); // not all equal: the control that the order was observable
  });

  it('INVALID degrade level / zero opacity: nothing is laid out for a particle that draws nothing', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    s.p.start(info({ startTrans: 1, finalTrans: 1 }), { matrix: matrix(1, 2, 3) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(0, 2, 3));
    expect(s.p.instanceCount).toBe(0); // opacity 0: SetTranslucency(1) hides the part
    expect(s.p.stats.particles).toBe(3);
  });
});

describe('acgl2 particles - the particle distance cut-off (A5.4)', () => {
  const pdOf = (p: Particles): number => (p as unknown as { particleDistance2dSq: number }).particleDistance2dSq;

  it('the host controller\'s particle_distance_2dsq is used as given whatever the frame\'s degMul (the bias slider) says; omitted, it is derived from degMul; the two switch cleanly both ways', () => {
    const s = setup();
    s.p.beginFrame({ ...cam(0, 0, 0, 1), particleDistance2dSq: 16 }); // retail's startup 16.0 unsquared, bias slider at +1
    expect(pdOf(s.p)).toBe(16);
    s.p.beginFrame({ ...cam(0, 0, 0, -1), particleDistance2dSq: 256 });
    expect(pdOf(s.p)).toBe(256);
    s.p.beginFrame(cam(0, 0, 0, 1)); // omitted: derived from degMul 1 (25 m squared = 625)
    expect(pdOf(s.p)).toBe(625);
    s.p.beginFrame({ ...cam(0, 0, 0, 1), particleDistance2dSq: 64 });
    expect(pdOf(s.p)).toBe(64);
    s.p.beginFrame(cam(0, 0, 0, 1)); // the same degMul as the frame before the host value: the derived value must come back
    expect(pdOf(s.p)).toBe(625);
  });

  it('the level pick\'s inputs (selectDegradeLevelIn) keep the frame\'s degMul as the bias and the degrade distance, whether or not the host gives a particle distance: only the 2-D distance cut-off comes from the controller', () => {
    const s = setup();
    const lvlOf = (): number[] => Array.from((s.p as unknown as { lvl: Float64Array }).lvl);
    s.p.beginFrame({ ...cam(0, 0, 0, -1), degradeDistance: 70, particleDistance2dSq: 16 });
    expect(lvlOf().slice(1)).toEqual([70, -1]);
    expect(pdOf(s.p)).toBe(16);
    s.p.beginFrame({ ...cam(0, 0, 0, 1), degradeDistance: 30, particleDistance2dSq: 16 }); // the host value unchanged, the slider moved: the bias follows the slider
    expect(lvlOf().slice(1)).toEqual([30, 1]);
    expect(pdOf(s.p)).toBe(16);
    s.p.beginFrame({ ...cam(0, 0, 0, 0.5), degradeDistance: 50 }); // no host value
    expect(lvlOf().slice(1)).toEqual([50, 0.5]);
  });
});

describe('acgl2 particles - the manager', () => {
  it('pacing: under 0.0002 s is dropped, over 2 s is ignored, a long gap runs in 0.2 s chunks and a remainder of 1/30 s or less carries (update_object @ 00515d10)', () => {
    const s = setup();
    const h = s.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const t = (): number => s.p.emitterOf(h)!.sim.elapsedTime;
    s.p.update(0.0001);
    expect(t()).toBe(0);
    s.p.update(0.0001);
    expect(t()).toBe(0); // dropped, NOT carried: two 0.0001 s updates never add up to a step (update_object @ 00515d10 sets update_time = cur_time)
    s.p.update(0.0002);
    expect(t()).toBeCloseTo(0.0002, 9);
    s.p.update(2.5);
    expect(t()).toBeCloseTo(0.0002, 9); // ignored
    s.p.update(0.5);
    expect(t()).toBeCloseTo(0.5002, 9); // 0.2 + 0.2 + 0.1 (the remainder is above 1/30 s)
    const before = t();
    s.p.update(0.41);
    expect(t()).toBeCloseTo(before + 2 * PARTICLE_MAX_QUANTUM, 9); // 0.2 + 0.2, the 0.01 remainder carries
    s.p.update(0.02);
    expect(t()).toBeCloseTo(before + 0.4 + 0.03, 9); // carried 0.01 + 0.02
    s.p.update(0);
    s.p.update(-1);
    expect(t()).toBeCloseTo(before + 0.43, 9);
    // the fast path (nothing carried, 0.0002 s .. 0.2 s) is the same rule: steps of exactly dt, nothing left over
    const t1 = t();
    s.p.update(0.016);
    s.p.update(0.2);
    expect(t()).toBeCloseTo(t1 + 0.216, 9);
    s.p.update(0.0001);
    expect(t()).toBeCloseTo(t1 + 0.216, 9); // below the minimum: dropped, not stepped
    s.p.update(0.0001);
    expect(t()).toBeCloseTo(t1 + 0.216, 9); // and still not carried into the next one
  });

  it('retail: no HW GfxObj (or no info, or no model) means no emitter', () => {
    const s = setup();
    expect(s.p.start(info({ hwGfxObjId: 0 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true })).toBe(0);
    expect(s.p.start(info({ hwGfxObjId: 0x01000999 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true })).toBe(0);
    expect(s.p.start(0x32000001, { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true })).toBe(0); // the portal has no such file
    expect(s.p.stats.refused).toBe(3);
    expect(s.p.stats.emitters).toBe(0);
  });

  it('ShouldDrawParticles (distance half): beyond the emitter degrade distance (100 m with no chain) the emitter is degraded out, near again it draws', () => {
    const s = setup();
    const h = s.p.start(info({ maxParticles: 5, initialParticles: 1, birthrate: 0.1, totalParticles: 0 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(0, 0, 500));
    s.p.update(0.1);
    s.p.beginFrame(cam(0, 0, 500));
    expect(s.p.stats.degradedOut).toBe(1);
    expect(s.p.instanceCount).toBe(0);
    expect(s.p.emitterOf(h)!.drawn).toBe(false);
    s.p.beginFrame(cam(0, 0, 50));
    s.p.update(0.1);
    s.p.beginFrame(cam(0, 0, 50));
    expect(s.p.emitterOf(h)!.drawn).toBe(true);
    expect(s.p.instanceCount).toBeGreaterThan(0);
  });

  it('the emitter degrade distance is get_max_degrade_distance (@ 0051e2d0): the second-to-last level from three levels up, the first level with fewer; FLT_MAX is never', () => {
    const drawnAt = (maxDists: number[], z: number): boolean => {
      const s = setup([PIPE_MESH_ALPHA], undefined, maxDists);
      const h = s.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false }); // an env-cell emitter: the plain 3-D distance (a land cell's centre distance would apply beyond 50 m)
      s.p.beginFrame(cam(0, 0, z));
      s.p.update(0.1);
      return s.p.emitterOf(h)!.drawn;
    };
    expect(drawnAt([20, 60, 1e9], 50)).toBe(true);   // 3 levels: levels[1].maxDist = 60
    expect(drawnAt([20, 60, 1e9], 70)).toBe(false);
    expect(drawnAt([20, 1e9], 10)).toBe(true);        // 2 levels: levels[0].maxDist = 20
    expect(drawnAt([20, 1e9], 50)).toBe(false);
    expect(drawnAt([3.4028234663852886e38], 5000)).toBe(true); // FLT_MAX: never degraded out
  });

  it('stop lets the live particles play out and the emitter then goes; destroy removes it at once and releases the model', () => {
    const s = setup();
    const a = s.p.start(info({ lifespan: 1 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const b = s.p.start(info({ lifespan: 1 }), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    expect(s.p.stats.emitters).toBe(0); // counted by beginFrame
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.stats.emitters).toBe(2);
    expect(s.p.stop(a)).toBe(true);
    s.p.update(0.1);
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.stats.emitters).toBe(2); // a's particles are still alive
    for (let i = 0; i < 12; i++) s.p.update(0.1);
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.stats.emitters).toBe(1); // a played out and was removed; b was never stopped
    expect(s.p.stop(a)).toBe(false);
    expect(s.released()).toBe(0); // b still uses the model
    expect(s.p.destroy(b)).toBe(true);
    expect(s.released()).toBe(1);
    expect(s.p.destroy(b)).toBe(false);
  });

  it('parents: a dynamic object part rides the object, a static part rides its row', () => {
    const s = setup();
    s.r.w.addBlock(blockId(0, 0));
    const dyn = s.r.w.dyn!;
    const rec = makeRec(5, [s.chain, s.chain], { offsets: [[0, 0, 0], [3, 0, 0]] });
    const o = dyn.addObject(rec);
    expect(o).toBeGreaterThanOrEqual(0);
    dyn.setObjectPose(o, matrix(100, 0, 100));
    const h = s.p.start(info({ maxParticles: 1, initialParticles: 1 }), o, 1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    expect(h).toBeGreaterThan(0);
    s.p.beginFrame(cam(100, 0, 100));
    expect(Array.from(s.p.instanceData.subarray(0, 3))).toEqual([3, 0, 0]); // part row 1 sits 3 m along x from the object
    dyn.setObjectPose(o, matrix(110, 0, 100));
    s.p.update(0.05);
    s.p.beginFrame(cam(100, 0, 100));
    // a Still emitter's particle keeps the position it was born at: the emitter moved, the particle stayed
    expect(s.p.instanceData[0]).toBe(3);
    expect(s.p.start(info(), 987654, 0, { x: 0, y: 0, z: 0 }, { inLandCell: true })).toBe(0); // not a live object: refused
    const i = s.r.w.addPart(s.r.w.addBlock(blockId(1, 1)), s.chain, matrix(199, 2, 201), 192, 0, 192); // a part's matrix is a WORLD matrix; the block origin only feeds the packed row
    expect(i).toBeGreaterThanOrEqual(0);
    const hs = s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { staticPart: i }, -1, { x: 0, y: 0, z: 0 });
    expect(hs).toBeGreaterThan(0);
    s.p.beginFrame(cam(199, 2, 201));
    const sim = s.p.emitterOf(hs)!.sim;
    expect(sim.positions[0]).toBeCloseTo(199, 3);
    expect(sim.positions[1]).toBeCloseTo(2, 3);
    expect(sim.positions[2]).toBeCloseTo(201, 3);
  });

  it('F2: a static part parent that is freed (unload) or freed and reused stops the emitter; the replacement part is not adopted', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const near = (s: Setup, r = 1): boolean => {
      const d = s.p.instanceData;
      for (let k = 0; k < s.p.instanceCount; k++) if (Math.abs(d[k * 9]) < r && Math.abs(d[k * 9 + 1]) < r && Math.abs(d[k * 9 + 2]) < r) return true;
      return false;
    };
    // unload then reuse: the next addPart takes the freed row (freeParts.pop), at a different place
    {
      const s = setup();
      const blk = s.r.w.addBlock(blockId(1, 1));
      const i = s.r.w.addPart(blk, s.chain, matrix(199, 2, 201), 192, 0, 192);
      const h = s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { staticPart: i }, -1, zero);
      expect(h).toBeGreaterThan(0);
      s.p.update(0.05);
      s.p.beginFrame(cam(199, 2, 201));
      expect(s.p.emitterOf(h)!.sim.parentGone).toBe(false);
      expect(near(s)).toBe(true); // the particle sits at the part
      s.r.w.clearObjects(blk);
      const j = s.r.w.addPart(blk, s.chain, matrix(150, 2, 150), 192, 0, 192);
      expect(j).toBe(i); // the row was reused: `alive` is 1 again, only the generation tells the parts apart
      s.p.update(0.05);
      s.p.beginFrame(cam(150, 2, 150));
      expect(s.p.emitterOf(h)!.sim.parentGone).toBe(true);
      expect(s.p.emitterOf(h)!.sim.stopped).toBe(true);
      expect(near(s)).toBe(false); // nothing was born at, or moved to, the replacement part
    }
    // unload without reuse
    {
      const s = setup();
      const blk = s.r.w.addBlock(blockId(1, 1));
      const i = s.r.w.addPart(blk, s.chain, matrix(199, 2, 201), 192, 0, 192);
      const h = s.p.start(info(), { staticPart: i }, -1, zero);
      s.r.w.clearObjects(blk);
      s.p.update(0.05);
      expect(s.p.emitterOf(h)!.sim.parentGone).toBe(true);
    }
    // a row that is already freed is refused
    {
      const s = setup();
      const blk = s.r.w.addBlock(blockId(1, 1));
      const i = s.r.w.addPart(blk, s.chain, matrix(199, 2, 201), 192, 0, 192);
      s.r.w.clearObjects(blk);
      expect(s.p.start(info(), { staticPart: i }, -1, zero)).toBe(0);
    }
  });

  it('F3: a dynamic parent that is alive but unposed (never posed, hidden, pose rejected) holds the emitter; only the handle dying stops it', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const s = setup();
    s.r.w.addBlock(blockId(0, 0));
    const dyn = s.r.w.dyn!;
    const rec = makeRec(5, [s.chain]);
    const o = dyn.addObject(rec);
    // (a) start BEFORE the first pose (A3.3 fires hooks at creation): accepted, nothing drawn, the clock holds, the burst waits
    const h = s.p.start(info({ maxParticles: 2, initialParticles: 2 }), o, 0, zero, { inLandCell: true });
    expect(h).toBeGreaterThan(0);
    const sim = s.p.emitterOf(h)!.sim;
    expect(sim.particles.length).toBe(0);
    s.p.update(0.05);
    s.p.beginFrame(cam(100, 0, 100));
    expect(s.p.instanceCount).toBe(0);
    expect(s.p.stats.waiting).toBe(1);
    expect(sim.parentGone).toBe(false);
    expect(sim.elapsedTime).toBe(0);
    dyn.setObjectPose(o, matrix(100, 0, 100));
    s.p.update(0.05);
    s.p.beginFrame(cam(100, 0, 100));
    expect(s.p.stats.waiting).toBe(0);
    expect(s.p.instanceCount).toBe(2);
    expect(Array.from(s.p.instanceData.subarray(0, 3))).toEqual([0, 0, 0]); // born at the first pose, at the object
    expect(sim.elapsedTime).toBeCloseTo(0.05, 9);
    // (b) hidden for a frame: held, not killed, and it resumes at the next pose
    dyn.hideObject(o);
    s.p.update(0.05);
    s.p.beginFrame(cam(100, 0, 100));
    expect(s.p.instanceCount).toBe(0);
    expect(s.p.stats.waiting).toBe(1);
    expect(sim.parentGone).toBe(false);
    expect(sim.elapsedTime).toBeCloseTo(0.05, 9);
    dyn.setObjectPose(o, matrix(110, 0, 100));
    s.p.update(0.05);
    s.p.beginFrame(cam(100, 0, 100));
    expect(s.p.instanceCount).toBe(2);
    expect(sim.elapsedTime).toBeCloseTo(0.1, 9);
    expect(sim.parentGone).toBe(false);
    // (c) the handle dies and its slot is reused by a new object: the old emitter is killed, and does not follow the new object
    const first = { first: 0, count: 0 }, again = { first: 0, count: 0 };
    dyn.rowsOf(o, first);
    expect(dyn.removeObject(o)).toBe(true);
    const o2 = dyn.addObject(rec);
    expect(o2).not.toBe(o);
    dyn.rowsOf(o2, again);
    expect(again.first).toBe(first.first); // the same band rows: only the handle generation tells the objects apart
    dyn.setObjectPose(o2, matrix(300, 0, 300));
    s.p.update(0.05);
    s.p.beginFrame(cam(300, 0, 300));
    expect(sim.parentGone).toBe(true);
    const d = s.p.instanceData;
    for (let k = 0; k < s.p.instanceCount; k++) expect(Math.abs(d[k * 9]) + Math.abs(d[k * 9 + 2])).toBeGreaterThan(50); // none at the new object (camera-relative origin)
  });

  it('F3: a stop() before the first pose does not run the deferred burst', () => {
    const s = setup();
    s.r.w.addBlock(blockId(0, 0));
    const dyn = s.r.w.dyn!;
    const o = dyn.addObject(makeRec(5, [s.chain]));
    const h = s.p.start(info(), o, 0, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.stop(h);
    dyn.setObjectPose(o, matrix(0, 0, 0));
    s.p.update(0.05);
    expect(s.p.emitterOf(h)?.sim.particles.length ?? 0).toBe(0);
  });

  it('F6: inLandCell is required for a handle or matrix parent and derived for a static part; an env-cell emitter 70 m away takes the 3-D distance', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const s = setup();
    expect(() => (s.p as unknown as { start(...a: unknown[]): number }).start(info(), { matrix: matrix(0, 0, 0) }, -1, zero)).toThrow(/inLandCell/);
    // 70 m away along z with a 65 m degrade distance (3 levels: levels[1].maxDist): the 3-D distance is 70 (out), the land cell's centre distance is 59.2 (in)
    const drawn = (inLandCell: boolean): boolean => {
      const t = setup([PIPE_MESH_ALPHA], undefined, [65, 65, 1e9]);
      const h = t.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, zero, { inLandCell });
      expect(h).toBeGreaterThan(0);
      t.p.beginFrame(cam(0, 0, 70));
      t.p.update(0.1);
      return t.p.emitterOf(h)!.drawn;
    };
    expect(drawn(false)).toBe(false);
    expect(drawn(true)).toBe(true);
    // a static part: the PART_CELL flag decides, with no option given. Viewer 70 m away (3-D) / 67.2 m (cell centre), degrade distance 68.5 m.
    const staticDrawn = (flags: number): boolean => {
      const t = setup([PIPE_MESH_ALPHA], undefined, [68.5, 68.5, 1e9]);
      const blk = t.r.w.addBlock(blockId(1, 1));
      const i = t.r.w.addPart(blk, t.chain, matrix(199, 2, 201), 192, 0, 192, flags);
      expect(i).toBeGreaterThanOrEqual(0);
      const h = t.p.start(info(), { staticPart: i }, -1, zero);
      expect(h).toBeGreaterThan(0);
      t.p.beginFrame(cam(199, 2, 271));
      t.p.update(0.1);
      return t.p.emitterOf(h)!.drawn;
    };
    expect(staticDrawn(0)).toBe(true); // a land part: the cell rule
    expect(staticDrawn(PART_CELL)).toBe(false); // an env-cell part: the 3-D rule
  });

  it('F5: particle alpha records are merged into the world alpha list by viewer distance (farther world records first, nearer ones after), and nothing changes without particles', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const target = { framebuffer: null, width: 64, height: 64 };
    // Camera z = 60 looking +z. World alpha parts: far at z 170 (key ~110), near at z 100 (key ~40); the emitter sits at z 140 (key ~80).
    const build = (withParticles: boolean): { s: Setup; offs: { particle: number; near: number; far: number } } => {
      const s = setup([PIPE_MESH_ALPHA]);
      const nearMesh = addMesh(s.r, [PIPE_MESH_ALPHA]);
      const farMesh = addMesh(s.r, [PIPE_MESH_ALPHA]);
      const slot = s.r.w.addBlock(0);
      s.r.w.addPart(slot, addChain(s.r, [nearMesh]), matrix(96, 0, 100), 96, 0, 100);
      s.r.w.addPart(slot, addChain(s.r, [farMesh]), matrix(96, 0, 170), 96, 0, 170);
      if (withParticles) {
        (s.r.a as unknown as { particles: Particles | null }).particles = s.p;
        expect(s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 0, 140) }, -1, zero, { inLandCell: false })).toBeGreaterThan(0);
      }
      const off = (m: number): number => s.r.batches.first[s.r.meshes[m].batchStart] * 4;
      return { s, offs: { particle: off(s.mesh), near: off(nearMesh), far: off(farMesh) } };
    };
    const order = (s: Setup): number[] => {
      s.r.a.beginFrame(frame([96, 3, 60]));
      const from = s.r.fake.log.length;
      s.r.a.drawAlpha(target);
      return s.r.fake.since(from).filter((c) => c.name === 'drawElements' || c.name === 'drawElementsInstanced').map((c) => c.args[3] as number);
    };
    const { s, offs } = build(true);
    expect(new Set([offs.particle, offs.near, offs.far]).size).toBe(3); // the three meshes are told apart by their index offset
    expect(order(s)).toEqual([offs.far, offs.particle, offs.near]);
    expect(s.p.recordCount(1)).toBe(1);
    // no particles: the world's own order, untouched (an attached but empty manager draws the same calls)
    const plain = build(false);
    expect(order(plain.s)).toEqual([plain.offs.far, plain.offs.near]);
    const empty = build(false);
    (empty.s.r.a as unknown as { particles: Particles | null }).particles = empty.s.p;
    expect(order(empty.s)).toEqual([empty.offs.far, empty.offs.near]);
    // a particle nearer than everything goes after the whole world list
    const nearest = build(false);
    (nearest.s.r.a as unknown as { particles: Particles | null }).particles = nearest.s.p;
    nearest.s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 0, 70) }, -1, zero, { inLandCell: false });
    expect(order(nearest.s)).toEqual([nearest.offs.far, nearest.offs.near, nearest.offs.particle]);
  });

  it('R2: particleSplit picks the fewest-inversion split, not the first smaller key (a low-key outlier cannot drag a particle in front of farther records)', () => {
    const wk = Float32Array.of(100, 30, 90, 80);
    const at = (key: number, from = 0, count = 4): number => particleSplit(0, from, count, Float64Array.of(key), wk);
    expect(at(60)).toBe(4); // first-fit would stop at 1 and draw the particle before the farther 90 and 80
    expect(at(95)).toBe(1);
    expect(at(200)).toBe(0);
    expect(at(5)).toBe(4);
    expect(at(85, 1)).toBe(3); // never before `from`
    expect(at(60, 4, 4)).toBe(4); // an empty remainder
    expect(particleSplit(0, 0, 3, Float64Array.of(90), Float32Array.of(100, 90, 80))).toBe(2); // equal key: the world record first
    const mono = Float32Array.of(110, 40);
    expect(particleSplit(0, 0, 2, Float64Array.of(80), mono)).toBe(1);
    expect(particleSplit(0, 0, 0, Float64Array.of(80), mono)).toBe(0);
  });

  it('R2: with a non-monotone world list the particle lands at the min-inversion split, and several records at one split draw in one call', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const target = { framebuffer: null, width: 64, height: 64 };
    const s = setup([PIPE_MESH_ALPHA]);
    const slot = s.r.w.addBlock(0);
    for (let k = 0; k < 4; k++) s.r.w.addPart(slot, addChain(s.r, [addMesh(s.r, [PIPE_MESH_ALPHA])]), matrix(96, 0, 100 + 30 * k), 96, 0, 100 + 30 * k);
    (s.r.a as unknown as { particles: Particles | null }).particles = s.p;
    // two emitters, both ~60 m from the camera (z = 60), at the same split
    s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 0, 120) }, -1, zero, { inLandCell: false });
    s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(97, 0, 120) }, -1, zero, { inLandCell: false });
    s.r.a.beginFrame(frame([96, 3, 60]));
    const w = s.r.w;
    expect(w.alphaCount).toBe(4);
    const worldOffs: number[] = [];
    for (let i = 0; i < w.alphaCount; i++) worldOffs.push(w.alphaList[i * 6 + 4] * 4); // REC_FIRST = field 4 of a record (REC_INTS 6)
    expect(s.p.recordCount(1)).toBe(2);
    expect(s.p.alphaKeys[0]).toBeGreaterThan(55); expect(s.p.alphaKeys[0]).toBeLessThan(65);
    const run = (keys: number[]): { calls: number[]; instanced: number } => {
      w.alphaKey.set(keys);
      const from = s.r.fake.log.length;
      s.r.a.drawAlpha(target);
      const c = s.r.fake.since(from).filter((x) => x.name === 'drawElements' || x.name === 'drawElementsInstanced');
      return { calls: c.map((x) => x.args[3] as number), instanced: c.filter((x) => x.name === 'drawElementsInstanced').length };
    };
    const pOff = s.r.batches.first[s.r.meshes[s.mesh].batchStart] * 4;
    // keys [100, 30, 90, 80]: the particle (60) goes after all four (one inversion: the 30), not after the first
    const a = run([100, 30, 90, 80]);
    expect(a.calls.filter((x) => x !== pOff)).toEqual(worldOffs);
    expect(a.calls.slice(0, 4)).toEqual(worldOffs);
    expect(a.instanced).toBe(2); // 2 records; each is one batch row (one call each at 36 B offsets)
    // keys [100, 90, 30, 20]: after the second record; both particle records together
    const b = run([100, 90, 30, 20]);
    expect(b.calls).toEqual([worldOffs[0], worldOffs[1], pOff, pOff, worldOffs[2], worldOffs[3]]);
    // the first record drew with the lower instance offset: the two particle draws are in their own sort order, as before
    const sorted = s.p.alphaKeys[0] >= s.p.alphaKeys[1];
    expect(sorted).toBe(true);
  });

  it('R2: the alpha sort key is the emitter CYpt: a land-cell emitter beyond 50 m takes its land cell\'s 2-D distance, an env-cell emitter the 3-D distance', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const keyOf = (inLandCell: boolean): number => {
      const s = setup([PIPE_MESH_ALPHA]);
      s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 40, 150) }, -1, zero, { inLandCell });
      s.p.beginFrame(cam(96, 3, 60));
      expect(s.p.recordCount(1)).toBe(1);
      return s.p.alphaKeys[0];
    };
    // viewer (96, 3, 60), emitter (96, 40, 150): 3-D sqrt(37^2 + 90^2); its land cell (cells are 24 m: x 96..120, z 144..168, centre (108, 156)) sqrt(12^2 + 96^2)
    expect(keyOf(false)).toBeCloseTo(Math.sqrt(37 * 37 + 90 * 90), 3);
    expect(keyOf(true)).toBeCloseTo(Math.sqrt(12 * 12 + 96 * 96), 3);
  });

  it('R2: a dynamic-band row is not a static part (the band frees rows without a generation bump): start refuses it', () => {
    const s = setup();
    const dyn = s.r.w.dyn!;
    const o = dyn.addObject(makeRec(5, [s.chain]));
    const rows = { first: 0, count: 0 };
    expect(dyn.rowsOf(o, rows)).toBe(true);
    dyn.setObjectPose(o, matrix(1, 2, 3));
    expect(s.p.start(info(), { staticPart: rows.first }, -1, { x: 0, y: 0, z: 0 })).toBe(0);
    expect(s.p.stats.refused).toBe(1);
  });

  it('R3: ParticleSplitter answers exactly what particleSplit does (ties and `from` included) on random lists, and the degenerate frames take no scan', () => {
    let seed = 12345;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const sp = new ParticleSplitter();
    for (let trial = 0; trial < 200; trial++) {
      const n = Math.floor(rnd() * 40);
      const wk = new Float32Array(n);
      for (let i = 0; i < n; i++) wk[i] = Math.floor(rnd() * 12) * 10; // integer keys: plenty of ties
      const keys = new Float64Array(8);
      for (let i = 0; i < 8; i++) keys[i] = Math.floor(rnd() * 14) * 10 - 10 + (rnd() < 0.2 ? 0.5 : 0);
      sp.prepare(wk, n);
      for (let r = 0; r < 8; r++) {
        for (const from of [0, Math.floor(n / 2), n]) expect(sp.split(r, from, n, keys, wk)).toBe(particleSplit(r, from, n, keys, wk));
      }
    }
    // degenerate frames: 3000 world records, 600 particle records all above (or all below) every world key
    const wk = new Float32Array(3000);
    for (let i = 0; i < 3000; i++) wk[i] = 50 + ((i * 37) % 100);
    const far = new Float64Array(600).fill(500), near = new Float64Array(600).fill(1);
    sp.prepare(wk, 3000);
    for (let r = 0; r < 600; r++) expect(sp.split(r, 0, 3000, far, wk)).toBe(0);
    for (let r = 0; r < 600; r++) expect(sp.split(r, 0, 3000, near, wk)).toBe(3000);
    expect(sp.scans).toBe(0);
    expect(sp.split(0, 0, 3000, Float64Array.of(100), wk)).toBe(particleSplit(0, 0, 3000, Float64Array.of(100), wk));
    expect(sp.scans).toBe(1); // a key inside the range still scans
  });

  it('F3: the bounded scan answers what the unbounded one does on lists with ties and outliers, reads fewer elements than two full passes, and records of one key (and the run boundary) are answered from the memo', () => {
    let seed = 99;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const sp = new ParticleSplitter();
    for (let trial = 0; trial < 300; trial++) {
      const n = 1 + Math.floor(rnd() * 120);
      const wk = new Float32Array(n);
      // mostly far-to-near (descending, as the planner fills) with a few outliers and many equal keys
      for (let i = 0; i < n; i++) wk[i] = Math.round(200 - (i * 200) / n + (rnd() < 0.15 ? (rnd() - 0.5) * 120 : 0)) ;
      const keys = new Float64Array(10);
      for (let i = 0; i < 10; i++) keys[i] = Math.round(rnd() * 220 - 10);
      sp.prepare(wk, n);
      for (let r = 0; r < 10; r++) for (const from of [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n]) expect(sp.split(r, from, n, keys, wk)).toBe(particleSplit(r, from, n, keys, wk));
    }
    // reads: a mid-range key near the far end of a descending list scans only to the last world record at least as far as it
    const n = 1000, wk = new Float32Array(n);
    for (let i = 0; i < n; i++) wk[i] = 1000 - i;
    sp.prepare(wk, n);
    expect(sp.split(0, 0, n, Float64Array.of(900.5), wk)).toBe(particleSplit(0, 0, n, Float64Array.of(900.5), wk));
    expect(sp.scans).toBe(1);
    expect(sp.scanned).toBeLessThan(2 * 110); // the records past index 100 are all nearer: not read
    // memo: one emitter's records share a key, asked with the same `from`
    const keys = Float64Array.of(500.5, 500.5, 500.5, 300.25);
    sp.prepare(wk, n);
    const a = sp.split(0, 0, n, keys, wk), b = sp.split(1, 0, n, keys, wk), c = sp.split(2, 0, n, keys, wk);
    expect(b).toBe(a); expect(c).toBe(a);
    expect(sp.scans).toBe(1);
    expect(sp.memoHits).toBe(2);
    // the boundary record: asked in the run loop with the new `from`, then again as the first of the next run with the same `from`
    const d = sp.split(3, a, n, keys, wk), d2 = sp.split(3, a, n, keys, wk);
    expect(d2).toBe(d);
    expect(sp.memoHits).toBe(3);
    // a different `from` is not a hit
    sp.split(3, a + 1, n, keys, wk);
    expect(sp.memoHits).toBe(3);
  });

  it('R3: a land-cell alpha record already drawn before the depth clear takes no part in the split: no extra cut of the world list', () => {
    const zero = { x: 0, y: 0, z: 0 };
    const target = { framebuffer: null, width: 64, height: 64 };
    const s = setup([PIPE_MESH_ALPHA]);
    const slot = s.r.w.addBlock(0);
    for (let k = 0; k < 4; k++) s.r.w.addPart(slot, addChain(s.r, [addMesh(s.r, [PIPE_MESH_ALPHA])]), matrix(96, 0, 100 + 30 * k), 96, 0, 100 + 30 * k);
    (s.r.a as unknown as { particles: Particles | null }).particles = s.p;
    s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 0, 120) }, -1, zero, { inLandCell: true }); // key: its land cell's 2-D distance, about 73
    s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(96, 0, 75) }, -1, zero, { inLandCell: false }); // key about 15
    s.r.a.beginFrame(frame([96, 3, 60]));
    expect(s.p.recordCount(1)).toBe(2);
    expect(s.p.alphaLand[0]).toBe(1); expect(s.p.alphaLand[1]).toBe(0);
    s.r.w.alphaKey.set([100, 90, 30, 20]);
    const ex = s.r.a.executor;
    const orig = ex.execute.bind(ex);
    let cuts = 0;
    ex.execute = (...a: Parameters<typeof orig>) => { cuts++; return orig(...a); };
    try {
      (s.r.a as unknown as { landAlphaDrawn: boolean }).landAlphaDrawn = true; // as if drawOpaque had drawn the land-cell records before the clear
      const from = s.r.fake.log.length;
      s.r.a.drawAlpha(target);
      const inst = s.r.fake.since(from).filter((c) => c.name === 'drawElementsInstanced').length;
      expect(inst).toBe(1); // only the env-cell record
      expect(cuts).toBe(1); // the world list in one run: the skipped record's split (2) cuts nothing
    } finally { ex.execute = orig; }
  });

  it('more records than the initial record capacity (256): growing the record arrays keeps the indices already written', () => {
    const s = setup([PIPE_MESH_OPAQUE]);
    for (let k = 0; k < 300; k++) {
      expect(s.p.start(info({ maxParticles: 1, initialParticles: 1, startTrans: 0, finalTrans: 0 }), { matrix: matrix(k * 0.01, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false })).toBeGreaterThan(0);
    }
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.recordCount(0)).toBe(300);
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) seen.add(s.p.recordInfo(0, i).instFirst);
    expect(seen.size).toBe(300); // one instance run per emitter, each record pointing at its own
  });

  it('more ALPHA records than the initial record capacity (256): the alpha indices survive the growth and stay far to near', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    for (let k = 0; k < 300; k++) {
      expect(s.p.start(info({ maxParticles: 1, initialParticles: 1 }), { matrix: matrix(0, 0, k * 0.05) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false })).toBeGreaterThan(0);
    }
    s.p.beginFrame(cam(0, 0, 20));
    expect(s.p.recordCount(1)).toBe(300);
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) {
      seen.add(s.p.recordInfo(1, i).instFirst);
      if (i > 0) expect(s.p.alphaKeys[i]).toBeLessThanOrEqual(s.p.alphaKeys[i - 1]);
    }
    expect(seen.size).toBe(300);
  });

  it('capacity: past the maximum the staging buffer takes, an emitter is dropped WHOLE and counted, nothing throws; the world layer grows to the maximum first', () => {
    const grow = setup([PIPE_MESH_ALPHA], 2); // default maximum: it grows
    grow.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    grow.p.beginFrame(cam(0, 0, 5));
    expect(grow.p.instanceCount).toBe(3);
    expect(grow.p.stats.dropped).toBe(0);
    expect(grow.p.stats.grown).toBe(1);
    const s = setup([PIPE_MESH_ALPHA], 2, null, 2);
    s.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.instanceCount).toBe(0);
    expect(s.p.stats.dropped).toBe(3);
    expect(s.p.draw(1)).toBe(0);
  });

  it('context loss: the GL objects are re-created on the next draw', () => {
    const s = setup();
    s.p.start(info(), { matrix: matrix(0, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.draw(1)).toBe(1);
    const vaos = s.r.fake.count('createVertexArray');
    s.p.contextLost();
    s.p.beginFrame(cam(0, 0, 5));
    expect(s.p.draw(1)).toBe(1);
    expect(s.r.fake.count('createVertexArray')).toBe(vaos + 1);
  });
});

describe('acgl2 particles - texture LOD bias and the splitter over a list range (A4.4b)', () => {
  it('the particle program\'s colour sample takes the same sampler LOD bias as the mesh program\'s (RenderDeviceD3D::BeginScene sets it on every stage once per scene)', () => {
    const P = { partsPerRow: 256, surfacesPerRow: 512 };
    const sample = (src: string): string => src.split('\n').filter((l) => l.includes('texture(u_tex'))[0].trim();
    const mesh = sample(meshFragment(P)), particle = sample(particleFragment(P));
    expect(mesh).toContain('u_sunColor.w)'); // the reference: the mesh program passes the bias as the third argument
    expect(particle).toContain('texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w)');
    expect(particle.replace(/^.*texture\(/, 'texture(')).toBe(mesh.replace(/^.*texture\(/, 'texture('));
  });

  it('ParticleSplitter answers over a list range [from, count) exactly as particleSplit does (the landscape / cell halves of the split alpha list), for keys above, inside and below the range', () => {
    const wk = Float32Array.from([90, 10, 80, 20, 70, 30, 60, 40, 50, 55]); // not monotone, like the planner's order
    const keys = Float64Array.from([200, 85, 45, 35, 5]);
    for (const [lo, count] of [[0, 10], [4, 10], [3, 7]] as const) {
      const sp = new ParticleSplitter();
      sp.prepare(wk, count);
      for (let r = 0; r < keys.length; r++) expect(sp.split(r, lo, count, keys, wk), `lo ${lo} count ${count} key ${keys[r]}`).toBe(particleSplit(r, lo, count, keys, wk));
    }
  });
});

describe('acgl2 particles - the allocation-free inlined forms equal the calls they replaced (A4.4b)', () => {
  const info = {
    emitterType: 1, particleType: 4, birthrate: 1, maxParticles: 4, initialParticles: 0, totalParticles: 0, totalSeconds: 0, lifespan: 5, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 1 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
    startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 1, hwGfxObjId: 1, gfxObjId: 0,
  } as unknown as ParticleEmitterInfo;

  it('ParticleEmitter.readFrame leaves the sim\'s frame (origin, quaternion, cell, frameValid) exactly as the setFrame* setters do, for moving and turning parents', () => {
    const frames = [
      { pos: [1, 2, 3], quat: [0, 0, 0, 1], cell: [0, 0, 0] },
      { pos: [-250.5, 17.25, 9000.125], quat: [0.1, -0.2, 0.3, Math.sqrt(1 - 0.14)], cell: [576, 0, 960] },
      { pos: [0.001, -3, -77.5], quat: [-0.5, 0.5, 0.5, -0.5], cell: [-192, 0, 384] },
    ];
    for (const fr of frames) {
      const reader = (f: { pos: Float64Array; quat: Float64Array; cell: Float64Array }): typeof PARENT_POSED => { f.pos.set(fr.pos); f.quat.set(fr.quat); f.cell.set(fr.cell); return PARENT_POSED; };
      const offset = { x: 0.1, y: 0, z: 0.5 };
      const e = new ParticleEmitter(info, () => 0.5, offset, reader);
      e.prepare(0.016);
      const ref = new ParticleEmitterSim(info, () => 0.5, offset);
      ref.setFrameQuat(fr.quat[0], fr.quat[1], fr.quat[2], fr.quat[3]);
      ref.setFrameOrigin(fr.pos[0], fr.pos[1], fr.pos[2]);
      ref.setFrameCell(fr.cell[0], fr.cell[1], fr.cell[2]);
      expect(e.sim.frameOrigin).toEqual(ref.frameOrigin);
      expect(e.sim.frameQuat).toEqual(ref.frameQuat);
      expect(e.sim.frameCell).toEqual(ref.frameCell);
      expect(e.sim.frameValid).toBe(true);
      expect(e.sim.frameValid).toBe(ref.frameValid);
    }
  });

  it('Particles.landCell equals landCellCenterInto (+ the viewer height and the 2-D distance) for points in every quadrant and on cell edges', () => {
    const r = rig();
    const p = new Particles(particleHostOf(r.a, {} as ModelLib), { getFileData: () => null });
    const priv = p as unknown as { landCell(pos: unknown, viewer: unknown, out: { x: number; y: number; z: number }): void; cellDist: number };
    const viewer = { x: 13.5, y: 7.25, z: -40.75 };
    for (const [x, z] of [[0, 0], [23.999, 24], [-0.001, -24], [-23.5, 100.25], [191.9, -191.9], [-5000.5, 7777.125], [48, -48]]) {
      const out = { x: 0, y: 0, z: 0 };
      priv.landCell({ x, y: 3, z }, viewer, out);
      const ref = landCellCenterInto(x, z, { x: 0, y: 0, z: 0 });
      expect(out).toEqual({ x: ref.x, y: viewer.y, z: ref.z });
      expect(priv.cellDist).toBe(Math.sqrt((ref.x - viewer.x) ** 2 + (ref.z - viewer.z) ** 2));
    }
  });

  it('selectDegradeLevelIn equals selectDegradeLevel (no force, not disabled) over distances, biases and degrade distances, both bias signs', () => {
    const chain = [
      { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 25, maxDist: 25 }, { gfxObjId: 2, degradeMode: 1, minDist: 25, idealDist: 50, maxDist: 100 },
      { gfxObjId: 3, degradeMode: 2, minDist: 50, idealDist: 1e9, maxDist: 1e9 },
    ] as never;
    const p = new Float64Array(3);
    for (const bias of [-1, -0.5, 0, 0.25, 1]) for (const dd of [0, 50, 125]) for (const dist of [-30, 0, 10, 24.99, 25, 74.99, 75, 130, 400, 1e7]) {
      p[0] = dist; p[1] = dd; p[2] = bias;
      expect(selectDegradeLevelIn(chain, p), `dist ${dist} dd ${dd} bias ${bias}`).toBe(selectDegradeLevel(chain, dist, dd, bias));
    }
    expect(selectDegradeLevelIn([], p)).toBe(0);
  });
});
