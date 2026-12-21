/**
 * acgl2 world particles (A4.4c): the emitters three.js simulates for statics, scenery, server objects and the player are DRAWN by acgl2 (`WorldParticleAdopter`), and by nothing else.
 * What each stage RECEIVES, no dats:
 *  1. the layout: the particles acgl2 lays out for an adopted emitter are the simulation's own state (position, size, orientation, opacity, per particle);
 *  2. the hand-off is total in both directions: a frame acgl2 does not draw releases every system, nothing is adopted twice, nothing is lost;
 *  3. the lifecycle the system owns still holds under adoption: a hidden owner, a degraded-out emitter, a stopped emitter playing out, a disposed system, a swapped manager;
 *  4. what acgl2 cannot draw (no hardware GfxObj model, a bare emitter, a sky-pass emitter) is absent;
 *  5. acgl2's own step never touches an adopted simulation (one step owner).
 */
import { Quat, Vec3 } from './_harness/testNode.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Particles, particleHostOf, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { ParticleFrameSource, ParticleView } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter, type WorldParticleManager } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { addChain, addMesh, frame, makeRec, rig } from './_harness/acgl2WorldRig.ts';

const HW = 0x01000777;

function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 4, birthrate: 0.05, maxParticles: 12, initialParticles: 4, totalParticles: 0, totalSeconds: 0,
    lifespan: 3, lifespanRand: 0.5,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6,
    a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1, c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6,
    startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

/** The emitter's sprite as the host resolves it: the square with no degrade chain (`PLAIN`, a level-0 quad), or with the billboard level (the fallback's own chain, mode 2). */
const PLAIN = { gfx: { ...fallbackParticleGfx(1), degrades: [] } };
const BILLBOARD = { gfx: fallbackParticleGfx(1) };
const BIG = 3.4028234663852886e38;

function acgl2Side(pipelines: number[] = [PIPE_MESH_OPAQUE], billboard = false, capacity?: number, maxCapacity?: number): { p: Particles } {
  const r = rig();
  const mesh = addMesh(r, pipelines);
  const rec = makeRec(HW, [addChain(r, [mesh], billboard ? [{ gfxObjId: 1, degradeMode: 2, minDist: BIG, idealDist: BIG, maxDist: BIG }] as never : null)]);
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => (id === HW ? rec : null),
    retainObject: () => { /* none */ }, releaseObject: () => { /* none */ },
  } as unknown as ModelLib;
  return { p: new Particles(particleHostOf(r.a, lib), { getFileData: () => null }, capacity, null, undefined, 1, maxCapacity) };
}

/** A moving, turning parent: the frame source of an emitter on a creature's hand. */
function movingParent(): { src: ParticleFrameSource; tick(dt: number): void } {
  let t = 0;
  const src: ParticleFrameSource = {
    offset: { x: 0.1, y: 0, z: 0.5 },
    getFrame(pos, quat) { pos.x = 40 + 3 * t; pos.y = 2 + 0.2 * t; pos.z = 55 - 2 * t; quat.x = 0; quat.y = Math.sin(0.2 * t); quat.z = 0; quat.w = Math.cos(0.2 * t); return true; }, // a rotation about +Y by 0.4 t
    inLandCell: () => true,
  };
  return { src, tick: (dt) => { t += dt; } };
}

function view(x = 38, y = 3, z = 50): ParticleView { return { viewer: new Vec3(x, y, z) }; }

/** The emitters' systems as `SpellEffects` holds them, and the adopter over them. */
function world(manager: WorldParticleManager | null = acgl2Side().p) {
  const fx = new SpellEffects();
  fx.setParticleView(view());
  const adopter = new WorldParticleAdopter(fx);
  const step = (dt = 1 / 60): void => { fx.update(dt); adopter.frame(manager); };
  return { fx, adopter, step };
}

let seed = 12345;
const seeded = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

afterEach(() => { vi.restoreAllMocks(); });

describe('acgl2 lays out the particles the simulation holds', () => {
  // Instances are matched as sets (sorted by position): a fading emitter's batches are blended, and acgl2 files those far to near (README "Particles" difference 6), where the simulation's
  // layout order is the particle index. Which particles are drawn and how each one looks is what must agree.
  for (const [name, over, billboard] of [['an opaque emitter', {}, false], ['a fading emitter (start / final translucency)', { startTrans: 0.1, finalTrans: 0.5 }, false], ['an emitter with no translucency at all', { startTrans: 0, finalTrans: 0 }, false], ['a billboarded emitter (degrade mode 2: re-oriented against the viewer)', {}, true]] as const) {
    it(`per particle: position, size, orientation and opacity of acgl2's instances equal the simulation's own state (${name})`, () => {
      seed = 12345;
      vi.spyOn(Math, 'random').mockImplementation(seeded);
      const { p } = acgl2Side([PIPE_MESH_OPAQUE], billboard);
      const { fx, adopter } = world(p);
      const parent = movingParent();
      const sys = fx.spawnParticleEffect(info(over), { x: 0, y: 0, z: 0 }, undefined, billboard ? BILLBOARD : PLAIN, { frameSource: parent.src });
      for (let i = 0; i < 40; i++) { parent.tick(1 / 60); fx.update(1 / 60); }
      expect(sys.activeCount).toBeGreaterThan(4); // a real stream: births, ageing, the parent moving and turning
      // The reference is the simulation's own per-particle state (`ParticleSystem.positionAt` etc., the arrays acgl2 reads): a particle with no opacity left is not drawn.
      const want: Array<{ pos: Vec3; scale: number; quat: Quat; alpha: number }> = [];
      for (let i = 0; i < sys.activeCount; i++) {
        if (sys.alphaAt(i) <= 0) continue;
        want.push({ pos: sys.positionAt(i) as Vec3, scale: sys.scaleAt(i), quat: sys.orientationAt(i) as Quat, alpha: sys.alphaAt(i) });
      }
      const n = want.length;
      expect(n).toBeGreaterThan(0);
      // acgl2 takes it: one frame.
      adopter.frame(p);
      expect(adopter.adoptedCount).toBe(1);
      const cam = new Float64Array([38, 3, 50]);
      p.beginFrame({ cameraPos: cam, degMul: 0, particleDistance2dSq: 16 }); // the host hands acgl2 the controller's value, which three reads too
      expect(p.instanceCount).toBe(n);
      const inst = p.instanceData;
      const acgl: Array<{ pos: number[]; scale: number; quat: number[]; alpha: number }> = [];
      for (let i = 0; i < n; i++) {
        const o = i * 9;
        acgl.push({ pos: [inst[o] + cam[0], inst[o + 1] + cam[1], inst[o + 2] + cam[2]], scale: inst[o + 3], quat: [inst[o + 4], inst[o + 5], inst[o + 6], inst[o + 7]], alpha: inst[o + 8] });
      }
      want.sort((a, b) => a.pos.x - b.pos.x || a.pos.y - b.pos.y);
      acgl.sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);
      for (let i = 0; i < n; i++) {
        expect(acgl[i].pos[0]).toBeCloseTo(want[i].pos.x, 3);
        expect(acgl[i].pos[1]).toBeCloseTo(want[i].pos.y, 3);
        expect(acgl[i].pos[2]).toBeCloseTo(want[i].pos.z, 3);
        expect(acgl[i].scale).toBeCloseTo(want[i].scale, 4);
        if (!billboard) { // a billboard level turns the part frame to face the viewer (verify-acgl2-billboard pins that); a plain chain passes it straight through
          const q = acgl[i].quat;
          const dot = Math.abs(q[0] * want[i].quat.x + q[1] * want[i].quat.y + q[2] * want[i].quat.z + q[3] * want[i].quat.w);
          expect(dot).toBeCloseTo(1, 4); // the same rotation (q and -q are one)
        }
        expect(acgl[i].alpha).toBeCloseTo(want[i].alpha, 4);
      }
      // The system draws nothing itself: a further update only steps the simulation.
      parent.tick(1 / 60); fx.update(1 / 60);
      expect(sys.activeCount).toBeGreaterThan(0); // the simulation went on
    });
  }

  it('the stream stays the one three simulates: acgl2\'s own step never advances an adopted emitter, and its particles follow three\'s steps', () => {
    seed = 7;
    vi.spyOn(Math, 'random').mockImplementation(seeded);
    const { p } = acgl2Side();
    const { fx, adopter } = world(p);
    const parent = movingParent();
    const sys = fx.spawnParticleEffect(info({ birthrate: 0.02 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: parent.src });
    adopter.frame(p);
    const before = sys.totalEmittedCount;
    p.update(0.5); // acgl2's step, a long one: nothing may happen to the adopted simulation
    expect(sys.totalEmittedCount).toBe(before);
    for (let i = 0; i < 10; i++) { parent.tick(1 / 60); fx.update(1 / 60); adopter.frame(p); }
    expect(sys.totalEmittedCount).toBeGreaterThan(before);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(sys.activeCount); // all of three's live particles, every frame
  });
});

describe('the hand-off: total in both directions', () => {
  it('a frame acgl2 does not draw releases the system; the next acgl2 frame adopts it again', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const parent = movingParent();
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: parent.src });
    for (let i = 0; i < 12; i++) { parent.tick(1 / 60); step(); }
    expect(adopter.adoptedCount).toBe(1);
    const live = sys.activeCount;
    expect(live).toBeGreaterThan(0);
    // a frame acgl2 does not draw: acgl2's copies are dropped (nothing is handed to three)
    adopter.release();
    expect(adopter.adoptedCount).toBe(0);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(0); // nothing is drawn twice: acgl2's copy is gone
    // back to acgl2
    parent.tick(1 / 60); step();
    expect(adopter.adoptedCount).toBe(1);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(sys.activeCount);
  });

  it('every system is adopted exactly once, however many frames pass', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const systems = [0, 1, 2].map(() => fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src }));
    for (let i = 0; i < 5; i++) step();
    expect(adopter.adoptedCount).toBe(3);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.stats.emitters).toBe(3);
    expect(p.instanceCount).toBe(systems.reduce((n, s) => n + s.activeCount, 0));
  });

  it('a manager swap (a second attachDats): the new manager adopts the systems', () => {
    const a = acgl2Side().p, b = acgl2Side().p;
    const { fx, adopter } = world(a);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    fx.update(1 / 60); adopter.frame(a);
    expect(adopter.adoptedCount).toBe(1);
    fx.update(1 / 60); adopter.frame(b);
    expect(adopter.adoptedCount).toBe(1);
    a.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    b.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(a.stats.emitters).toBe(0);
    expect(b.stats.emitters).toBe(1);
  });

  it('no manager (acgl2 has no particles, or the knob is off) is a release', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    step(); expect(adopter.adoptedCount).toBe(1);
    adopter.frame(null);
    expect(adopter.adoptedCount).toBe(0);
  });
});

describe('the lifecycle the system owns still holds', () => {
  const draws = (p: Particles): number => { p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 }); return p.instanceCount; };

  it('a hidden owner (the script player\'s hide, the unreached-cell gate) draws nothing in acgl2 and the simulation goes on; shown again it draws', () => {
    const { p } = acgl2Side();
    const { fx, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    for (let i = 0; i < 6; i++) step();
    expect(draws(p)).toBeGreaterThan(0);
    sys.handle.visible = false;
    const emitted = sys.totalEmittedCount;
    for (let i = 0; i < 6; i++) step();
    expect(draws(p)).toBe(0);
    expect(sys.totalEmittedCount).toBeGreaterThan(emitted);
    sys.handle.visible = true;
    step();
    expect(draws(p)).toBeGreaterThan(0);
  });

  it('an emitter degraded out by three\'s own rule (past its degrade distance) draws nothing in acgl2', () => {
    const { p } = acgl2Side();
    const { fx, step } = world(p);
    const far = view(4000, 3, 4000); // no degrade chain: 100 m
    fx.setParticleView(far);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    for (let i = 0; i < 4; i++) step();
    expect(sys.isDegradedOut).toBe(true);
    expect(draws(p)).toBe(0);
    fx.setParticleView(view());
    step(); step();
    expect(sys.isDegradedOut).toBe(false);
    expect(draws(p)).toBeGreaterThan(0);
  });

  it('a stopped emitter plays out in acgl2, and when it is done (three removes it) acgl2\'s copy goes with it', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const sys = fx.spawnParticleEffect(info({ lifespan: 0.2, lifespanRand: 0 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    for (let i = 0; i < 4; i++) step();
    sys.stop();
    step();
    expect(draws(p)).toBeGreaterThan(0); // the live ones play out
    for (let i = 0; i < 60; i++) step();
    expect(fx.activeCount).toBe(0);
    expect(adopter.adoptedCount).toBe(0);
    expect(draws(p)).toBe(0);
    expect(p.stats.emitters).toBe(0);
  });

  it('a removed system (the owner went away: removeParticleSystem) is released from acgl2 on the next frame', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    step(); step();
    expect(adopter.adoptedCount).toBe(1);
    fx.removeParticleSystem(sys);
    step();
    expect(adopter.adoptedCount).toBe(0);
    expect(draws(p)).toBe(0);
  });

  it('the land-cell flag follows the system each frame (an owner that walks indoors): its alpha record files in the landscape pass, then in the cells\'', () => {
    const { p } = acgl2Side([PIPE_MESH_ALPHA]);
    const { fx, step } = world(p);
    let land = true;
    const parent = movingParent();
    parent.src.inLandCell = () => land;
    fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: parent.src });
    step();
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.recordCount(1)).toBe(1);
    expect(p.alphaLand[0]).toBe(1);
    land = false;
    step();
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.recordCount(1)).toBe(1);
    expect(p.alphaLand[0]).toBe(0);
  });
});

describe('what acgl2 cannot draw is absent', () => {
  it('an emitter with no hardware GfxObj model, a bare emitter and a sky-pass emitter are never adopted: none of them reaches acgl2', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    fx.spawnParticleEffect(info({ hwGfxObjId: 0x01000888 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 });
    const sky = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    sky.setSkyPass({ renderOrder: 1, afterWorld: false, viewScale: 0.25 });
    expect(sky.skyPassState).toEqual({ renderOrder: 1, afterWorld: false, viewScale: 0.25 });
    expect(sky.adoptionSource).toBeNull();
    for (let i = 0; i < 4; i++) step();
    expect(adopter.adoptedCount).toBe(0);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(0);
    expect(p.stats.refused).toBeGreaterThan(0);
  });
});

describe('the instance buffer: it grows, and what still does not fit is dropped', () => {
  const CAM = new Float64Array([38, 3, 50]);
  const spawn = (fx: SpellEffects, n: number) => Array.from({ length: n }, () => fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src }));

  it('F1: the staging buffer doubles past its first size: every live particle of 40 emitters is laid out, none dropped, and the GPU copy is re-sized to match', () => {
    const { p } = acgl2Side([PIPE_MESH_OPAQUE], false, 64);
    const { fx, adopter, step } = world(p);
    const systems = spawn(fx, 40);
    for (let i = 0; i < 40; i++) step();
    const live = systems.reduce((n, s) => n + s.activeCount, 0);
    expect(live).toBeGreaterThan(64 * 3); // well past the first size
    p.beginFrame({ cameraPos: CAM, degMul: 0 });
    expect(adopter.adoptedCount).toBe(40);
    expect(p.stats.dropped).toBe(0);
    expect(p.stats.grown).toBeGreaterThan(0);
    expect(p.instanceCount).toBe(live);
    // instances written before a growth step survive it: the last emitter's block and the first's are both whole (opacity is never 0 for a laid-out particle)
    const inst = p.instanceData;
    for (let i = 0; i < live; i++) expect(inst[i * 9 + 8]).toBeGreaterThan(0);
  });

  it('F1: past the maximum, what does not fit is dropped by acgl2 and counted, and the adopter keeps every handle (nothing is handed to three: there is none)', () => {
    const { p } = acgl2Side([PIPE_MESH_OPAQUE], false, 64, 64); // fixed at 64: a hard limit
    const { fx, adopter, step } = world(p);
    const systems = spawn(fx, 40);
    for (let i = 0; i < 80; i++) { step(); p.beginFrame({ cameraPos: CAM, degMul: 0 }); }
    expect(p.stats.dropped).toBeGreaterThan(0); // the limit was really hit
    expect(adopter.adoptedCount).toBe(40);
    expect(p.instanceCount).toBeLessThanOrEqual(64);
  });
});

describe('the adopter hands acgl2 each emitter\'s pass cell (the indoor view draws another building\'s emitters with the landscape)', () => {
  it('setAdoptedDrawn gets the frame source\'s passCell as its fourth argument, and 0 for a source with none', () => {
    const seen: Array<number | undefined> = [];
    const spy: WorldParticleManager = {
      adopt: () => 7, destroy: () => true,
      setAdoptedDrawn: (_h, _d, _l, ownerCell) => { seen.push(ownerCell); return true; },
    };
    const { fx, adopter } = world(spy);
    const withCell: ParticleFrameSource = { ...movingParent().src, passCell: () => 0xa9b40103 };
    fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: withCell });
    fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    fx.update(1 / 60); adopter.frame(spy);
    expect(seen.sort()).toEqual([0, 0xa9b40103]);
  });
});

describe('F2: what acgl2 refused is asked again by a new manager', () => {
  const refusing: WorldParticleManager = { adopt: () => 0, setAdoptedDrawn: () => false, destroy: () => false };
  it('adopt fails on manager 1 and succeeds after a swap (and after a release)', () => {
    const real = acgl2Side().p;
    const { fx, adopter } = world(refusing);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    fx.update(1 / 60); adopter.frame(refusing);
    expect(adopter.adoptedCount).toBe(0);
    fx.update(1 / 60); adopter.frame(refusing); // still declined, not asked again
    expect(adopter.adoptedCount).toBe(0);
    fx.update(1 / 60); adopter.frame(real); // manager swap
    expect(adopter.adoptedCount).toBe(1);
    // a release clears the memory too: knob off, then on, against a manager that now refuses and one that accepts
    adopter.frame(null);
    expect(adopter.adoptedCount).toBe(0);
    adopter.frame(refusing);
    expect(adopter.adoptedCount).toBe(0);
    adopter.frame(null);
    adopter.frame(real);
    expect(adopter.adoptedCount).toBe(1);
  });
});

describe('F3: an emitter wholly outside the frustum takes no instance slots', () => {
  it('behind the camera: culled, no instances, no records; in front: drawn; and the live count still reads the particles', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, { frameSource: movingParent().src });
    for (let i = 0; i < 30; i++) step();
    expect(adopter.adoptedCount).toBe(1);
    expect(sys.activeCount).toBeGreaterThan(0);
    const ahead = frame([38, 3, 30]); // the emitter near (40, 2, 55) is in front of a camera at z = 30 looking down +z
    p.beginFrame({ cameraPos: ahead.cameraPos, view: ahead.view, proj: ahead.proj, degMul: 0, particleDistance2dSq: 16 });
    expect(p.stats.culled).toBe(0);
    expect(p.instanceCount).toBe(sys.activeCount);
    const behind = frame([38, 3, 90]); // the same emitter is 35 m behind this one
    p.beginFrame({ cameraPos: behind.cameraPos, view: behind.view, proj: behind.proj, degMul: 0, particleDistance2dSq: 16 });
    expect(p.stats.culled).toBe(1);
    expect(p.instanceCount).toBe(0);
    expect(p.recordCount(0) + p.recordCount(1)).toBe(0);
    expect(p.stats.particles).toBe(sys.activeCount);
    // no view in the frame input (a test, a host that has none): no cull
    p.beginFrame({ cameraPos: behind.cameraPos, degMul: 0, particleDistance2dSq: 16 });
    expect(p.stats.culled).toBe(0);
    expect(p.instanceCount).toBe(sys.activeCount);
  });
});
