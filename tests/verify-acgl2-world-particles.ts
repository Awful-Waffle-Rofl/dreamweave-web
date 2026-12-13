/**
 * acgl2 world particles (A4.4c): the emitters three.js simulates for statics, scenery, server objects and the player are DRAWN by acgl2 (`WorldParticleAdopter`).
 * What each stage RECEIVES, no dats:
 *  1. the twin: the particles acgl2 lays out for an adopted emitter are the ones three's own layout wrote for the same simulation state (position, size, orientation,
 *     opacity, per particle), and three draws none of them once acgl2 has them (its meshes are hidden and `update` writes no instances);
 *  2. the hand-off is total in both directions: a frame three draws alone gives every system back with its instances re-laid out, nothing is adopted twice, nothing is lost;
 *  3. the lifecycle three owns still holds under adoption: a hidden owner, a degraded-out emitter, a stopped emitter playing out, a disposed system, a swapped manager;
 *  4. what acgl2 cannot draw (no hardware GfxObj model, a bare emitter, a sky-pass emitter) stays three's;
 *  5. acgl2's own step never touches an adopted simulation (one step owner).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Particles, particleHostOf, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { ParticleFrameSource, ParticleView } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { HANDBACK_FRAMES, WorldParticleAdopter, type WorldParticleManager } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { acgl2ParticlesFromSearch, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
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

/** The emitter's sprite as three draws it: the square with no degrade chain (`PLAIN`, a level-0 quad), or with the billboard level (the fallback's own chain, mode 2). */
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
    getFrame(pos, quat) { pos.set(40 + 3 * t, 2 + 0.2 * t, 55 - 2 * t); quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.4 * t); return true; },
    inLandCell: () => true,
  };
  return { src, tick: (dt) => { t += dt; } };
}

function view(x = 38, y = 3, z = 50): ParticleView { return { viewer: new THREE.Vector3(x, y, z) }; }

/** The emitters' systems as `SpellEffects` holds them, and the adopter over them. */
function world(manager: WorldParticleManager | null = acgl2Side().p) {
  const fx = new SpellEffects(new THREE.Scene());
  fx.setParticleView(view());
  const adopter = new WorldParticleAdopter(fx);
  const step = (dt = 1 / 60): void => { fx.update(dt); adopter.frame(manager); };
  return { fx, adopter, step };
}

let seed = 12345;
const seeded = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

afterEach(() => { vi.restoreAllMocks(); });

describe('the twin: acgl2 lays out the particles three would have drawn, and three draws none of them', () => {
  // Instances are matched as sets (sorted by position): a fading emitter's batches are blended, and acgl2 files those far to near (README "Particles" difference 6), where three's
  // layout order is the particle index. Which particles are drawn and how each one looks is what must agree.
  for (const [name, over, billboard] of [['an opaque emitter', {}, false], ['a fading emitter (start / final translucency)', { startTrans: 0.1, finalTrans: 0.5 }, false], ['an emitter with no translucency at all', { startTrans: 0, finalTrans: 0 }, false], ['a billboarded emitter (degrade mode 2: re-oriented against the viewer)', {}, true]] as const) {
    it(`per particle: position, size, orientation and opacity of acgl2's instances equal three's own layout of the same simulation state (${name}), and three draws none of them`, () => {
      seed = 12345;
      vi.spyOn(Math, 'random').mockImplementation(seeded);
      const { p } = acgl2Side([PIPE_MESH_OPAQUE], billboard);
      const { fx, adopter } = world(p);
      const parent = movingParent();
      const sys = fx.spawnParticleEffect(info(over), { x: 0, y: 0, z: 0 }, undefined, billboard ? BILLBOARD : PLAIN, undefined, { frameSource: parent.src });
      for (let i = 0; i < 40; i++) { parent.tick(1 / 60); fx.update(1 / 60); }
      expect(sys.activeCount).toBeGreaterThan(4); // a real stream: births, ageing, the parent moving and turning
      // What three's own layout wrote for this state (before acgl2 takes the draw).
      const mesh = sys.meshes[0];
      const n = mesh.count;
      expect(n).toBe(sys.activeCount);
      const anchor = sys.drawNode.position.clone();
      const alphaAttr = (sys as unknown as { draws: Array<{ alpha: THREE.InstancedBufferAttribute }> }).draws[0].alpha;
      const m4 = new THREE.Matrix4(), tp = new THREE.Vector3(), tq = new THREE.Quaternion(), ts = new THREE.Vector3();
      const three: Array<{ pos: THREE.Vector3; scale: number; quat: THREE.Quaternion; alpha: number }> = [];
      for (let i = 0; i < n; i++) {
        m4.fromArray(mesh.instanceMatrix.array as Float32Array, i * 16).decompose(tp, tq, ts);
        three.push({ pos: tp.clone().add(anchor), scale: ts.x, quat: tq.clone(), alpha: alphaAttr.getX(i) });
      }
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
      three.sort((a, b) => a.pos.x - b.pos.x || a.pos.y - b.pos.y);
      acgl.sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);
      for (let i = 0; i < n; i++) {
        expect(acgl[i].pos[0]).toBeCloseTo(three[i].pos.x, 3);
        expect(acgl[i].pos[1]).toBeCloseTo(three[i].pos.y, 3);
        expect(acgl[i].pos[2]).toBeCloseTo(three[i].pos.z, 3);
        expect(acgl[i].scale).toBeCloseTo(three[i].scale, 4);
        const q = acgl[i].quat;
        const dot = Math.abs(q[0] * three[i].quat.x + q[1] * three[i].quat.y + q[2] * three[i].quat.z + q[3] * three[i].quat.w);
        expect(dot).toBeCloseTo(1, 4); // the same rotation (q and -q are one)
        expect(acgl[i].alpha).toBeCloseTo(three[i].alpha, 4);
      }
      // ...and three draws none of it: its meshes are hidden, and a further update lays nothing out.
      expect(sys.isExternalDraw).toBe(true);
      expect(sys.meshes.every((m) => m.visible === false)).toBe(true);
      const version = mesh.instanceMatrix.version;
      parent.tick(1 / 60); fx.update(1 / 60);
      expect(mesh.instanceMatrix.version).toBe(version);
      expect(sys.activeCount).toBeGreaterThan(0); // the simulation went on
    });
  }

  it('the stream stays the one three simulates: acgl2\'s own step never advances an adopted emitter, and its particles follow three\'s steps', () => {
    seed = 7;
    vi.spyOn(Math, 'random').mockImplementation(seeded);
    const { p } = acgl2Side();
    const { fx, adopter } = world(p);
    const parent = movingParent();
    const sys = fx.spawnParticleEffect(info({ birthrate: 0.02 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: parent.src });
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
  it('a frame three draws alone gives the system back with its instances re-laid out; the next acgl2 frame adopts it again', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const parent = movingParent();
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: parent.src });
    for (let i = 0; i < 12; i++) { parent.tick(1 / 60); step(); }
    expect(sys.isExternalDraw).toBe(true);
    const live = sys.activeCount;
    expect(live).toBeGreaterThan(0);
    // the plain frame: acgl2 releases, and what three would draw is current at once (no stale buffer)
    adopter.release();
    expect(sys.isExternalDraw).toBe(false);
    expect(sys.meshes.every((m) => m.visible === true)).toBe(true);
    expect(sys.meshes.reduce((n, m) => n + m.count, 0)).toBe(live);
    expect(adopter.adoptedCount).toBe(0);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(0); // nothing is drawn twice: acgl2's copy is gone
    // back to acgl2
    parent.tick(1 / 60); step();
    expect(sys.isExternalDraw).toBe(true);
    expect(adopter.adoptedCount).toBe(1);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.instanceCount).toBe(sys.activeCount);
  });

  it('every system is adopted exactly once, however many frames pass', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const systems = [0, 1, 2].map(() => fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src }));
    for (let i = 0; i < 5; i++) step();
    expect(adopter.adoptedCount).toBe(3);
    p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(p.stats.emitters).toBe(3);
    expect(p.instanceCount).toBe(systems.reduce((n, s) => n + s.activeCount, 0));
  });

  it('a manager swap (a second attachDats): the systems go back to three for the swap frame and the new manager adopts them', () => {
    const a = acgl2Side().p, b = acgl2Side().p;
    const { fx, adopter } = world(a);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    fx.update(1 / 60); adopter.frame(a);
    expect(sys.isExternalDraw).toBe(true);
    fx.update(1 / 60); adopter.frame(b);
    expect(sys.isExternalDraw).toBe(true);
    a.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    b.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 });
    expect(a.stats.emitters).toBe(0);
    expect(b.stats.emitters).toBe(1);
  });

  it('no manager (acgl2 has no particles, or the knob is off) is a release', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    step(); expect(sys.isExternalDraw).toBe(true);
    adopter.frame(null);
    expect(sys.isExternalDraw).toBe(false);
    expect(adopter.adoptedCount).toBe(0);
  });
});

describe('the lifecycle three owns still holds', () => {
  const draws = (p: Particles): number => { p.beginFrame({ cameraPos: new Float64Array([38, 3, 50]), degMul: 0 }); return p.instanceCount; };

  it('a hidden owner (the script player\'s hide, the unreached-cell gate) draws nothing in acgl2 and the simulation goes on; shown again it draws', () => {
    const { p } = acgl2Side();
    const { fx, step } = world(p);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    for (let i = 0; i < 6; i++) step();
    expect(draws(p)).toBeGreaterThan(0);
    sys.object3D.visible = false;
    const emitted = sys.totalEmittedCount;
    for (let i = 0; i < 6; i++) step();
    expect(draws(p)).toBe(0);
    expect(sys.totalEmittedCount).toBeGreaterThan(emitted);
    sys.object3D.visible = true;
    step();
    expect(draws(p)).toBeGreaterThan(0);
  });

  it('an emitter degraded out by three\'s own rule (past its degrade distance) draws nothing in acgl2', () => {
    const { p } = acgl2Side();
    const { fx, step } = world(p);
    const far = view(4000, 3, 4000); // no degrade chain: 100 m
    fx.setParticleView(far);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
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
    const sys = fx.spawnParticleEffect(info({ lifespan: 0.2, lifespanRand: 0 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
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
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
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
    fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: parent.src });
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

describe('what acgl2 cannot draw stays three\'s', () => {
  it('an emitter with no hardware GfxObj model, a bare emitter and a sky-pass emitter are never adopted, and three keeps drawing them', () => {
    const { p } = acgl2Side();
    const { fx, adopter, step } = world(p);
    const noModel = fx.spawnParticleEffect(info({ hwGfxObjId: 0x01000888 }), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    const bare = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 });
    const sky = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    sky.setSkyPass({ renderOrder: 1, afterWorld: false, viewScale: 0.25 });
    for (let i = 0; i < 4; i++) step();
    expect(adopter.adoptedCount).toBe(0);
    for (const s of [noModel, bare, sky]) {
      expect(s.isExternalDraw).toBe(false);
      expect(s.meshes.every((m) => m.visible === true)).toBe(true);
    }
    expect(p.stats.refused).toBeGreaterThan(0);
    expect(noModel.meshes.reduce((n, m) => n + m.count, 0)).toBe(noModel.activeCount);
  });
});

describe('the switch', () => {
  it('?acgl2particles=0 (also off, false, no) is the knob; anything else is on', () => {
    expect(acgl2ParticlesFromSearch('')).toBe(true);
    expect(acgl2ParticlesFromSearch('?acgl2=1')).toBe(true);
    expect(acgl2ParticlesFromSearch('?acgl2particles=1')).toBe(true);
    for (const v of ['0', 'off', 'false', 'no', 'OFF']) expect(acgl2ParticlesFromSearch(`?acgl2particles=${v}`)).toBe(false);
    expect(createAcgl2Handle('?acgl2particles=0').knobs.particles).toBe(false);
    expect(createAcgl2Handle('').knobs.particles).toBe(true);
  });
});

describe('the instance buffer: it grows, and what still does not fit goes back to three', () => {
  const CAM = new Float64Array([38, 3, 50]);
  const spawn = (fx: SpellEffects, n: number) => Array.from({ length: n }, () => fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src }));
  const sumThree = (systems: Array<ReturnType<SpellEffects['spawnParticleEffect']>>): number => systems.reduce((n, s) => n + (s.isExternalDraw ? 0 : s.meshes.reduce((m, x) => m + x.count, 0)), 0);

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
    expect(sumThree(systems)).toBe(0);
    // instances written before a growth step survive it: the last emitter's block and the first's are both whole (opacity is never 0 for a laid-out particle)
    const inst = p.instanceData;
    for (let i = 0; i < live; i++) expect(inst[i * 9 + 8]).toBeGreaterThan(0);
  });

  it('F1: past the maximum, an emitter that does not fit goes back to three whole: acgl2 instances + three instances = live particles, and it does not flap', () => {
    const { p } = acgl2Side([PIPE_MESH_OPAQUE], false, 64, 64); // fixed at 64: a hard limit
    const { fx, adopter, step } = world(p);
    const systems = spawn(fx, 40);
    let live = 0;
    const toggles = new Map(systems.map((s) => [s, 0]));
    const was = new Map(systems.map((s) => [s, false]));
    for (let i = 0; i < 40 + HANDBACK_FRAMES; i++) {
      step();
      p.beginFrame({ cameraPos: CAM, degMul: 0 });
      live = systems.reduce((n, s) => n + s.activeCount, 0);
      for (const s of systems) { if (was.get(s) !== s.isExternalDraw) toggles.set(s, toggles.get(s)! + 1); was.set(s, s.isExternalDraw); }
      if (i >= 70) { // settled: every frame accounts for every particle exactly once
        expect(p.instanceCount + sumThree(systems)).toBe(live);
      }
    }
    expect(p.stats.dropped).toBeGreaterThan(0); // the limit was really hit
    expect(systems.some((s) => !s.isExternalDraw)).toBe(true); // and some went back to three
    expect(systems.some((s) => s.isExternalDraw)).toBe(true);
    expect(adopter.adoptedCount).toBe(40); // handed back, not released: the retry needs the handle
    // no flap: adoption on, then at most one hand-back and (after the back-off) one retry inside the window
    for (const t of toggles.values()) expect(t).toBeLessThanOrEqual(3);
  });

  it('F1: a handed-back emitter is retried after the back-off, and drawn by acgl2 again once there is room', () => {
    const { p } = acgl2Side([PIPE_MESH_OPAQUE], false, 64, 64);
    const { fx, adopter, step } = world(p);
    const systems = spawn(fx, 8);
    for (let i = 0; i < 50; i++) { step(); p.beginFrame({ cameraPos: CAM, degMul: 0 }); }
    const back = systems.filter((s) => !s.isExternalDraw);
    const kept = systems.filter((s) => s.isExternalDraw);
    expect(back.length).toBeGreaterThan(0);
    expect(kept.length).toBeGreaterThan(0);
    for (const s of kept) fx.removeParticleSystem(s); // room again
    for (let i = 0; i < HANDBACK_FRAMES + 5; i++) { step(); p.beginFrame({ cameraPos: CAM, degMul: 0 }); }
    expect(adopter.adoptedCount).toBe(back.length);
    expect(back.every((s) => s.isExternalDraw)).toBe(true);
    expect(p.instanceCount).toBe(back.reduce((n, s) => n + s.activeCount, 0));
  });
});

describe('F1: the hand-back back-off doubles while the drops keep coming', () => {
  it('an emitter acgl2 keeps dropping is retried after 120 frames, then about 240, then about 480 (a full buffer does not flap it every frame)', () => {
    let next = 1;
    const dropping: WorldParticleManager = { adopt: () => next++, setAdoptedDrawn: () => true, destroy: () => true, wasDropped: () => true, roomFor: () => true };
    const { fx, adopter } = world(dropping);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    const rises: number[] = [];
    let was = false;
    for (let i = 0; i < 1200; i++) {
      fx.update(1 / 60); adopter.frame(dropping);
      if (sys.isExternalDraw && !was) rises.push(i);
      was = sys.isExternalDraw;
    }
    // Frame 0 adopts and the first drop report comes in the same visit, so acgl2 never holds it past that frame: the first retry is HANDBACK_FRAMES later.
    expect(rises.length).toBeGreaterThanOrEqual(3);
    expect(rises[0]).toBeGreaterThanOrEqual(HANDBACK_FRAMES - 2);
    expect(rises[0]).toBeLessThanOrEqual(HANDBACK_FRAMES + 2);
    const gaps = rises.slice(1).map((r, k) => r - rises[k]);
    expect(gaps[0]).toBeGreaterThan(HANDBACK_FRAMES * 1.9); // doubled: ~241
    expect(gaps[1]).toBeGreaterThan(gaps[0] * 1.9); // and again: ~481
  });
});

describe('F2: what acgl2 refused is asked again by a new manager', () => {
  const refusing: WorldParticleManager = { adopt: () => 0, setAdoptedDrawn: () => false, destroy: () => false };
  it('adopt fails on manager 1 and succeeds after a swap (and after a release)', () => {
    const real = acgl2Side().p;
    const { fx, adopter } = world(refusing);
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
    fx.update(1 / 60); adopter.frame(refusing);
    expect(adopter.adoptedCount).toBe(0);
    expect(sys.isExternalDraw).toBe(false);
    fx.update(1 / 60); adopter.frame(refusing); // still declined, not asked again
    expect(adopter.adoptedCount).toBe(0);
    fx.update(1 / 60); adopter.frame(real); // manager swap
    expect(adopter.adoptedCount).toBe(1);
    expect(sys.isExternalDraw).toBe(true);
    // a release clears the memory too: knob off, then on, against a manager that now refuses and one that accepts
    adopter.frame(null);
    expect(sys.isExternalDraw).toBe(false);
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
    const sys = fx.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, PLAIN, undefined, { frameSource: movingParent().src });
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
