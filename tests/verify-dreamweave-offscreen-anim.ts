/**
 * Off-screen animation rate (dreamweave/perf/offscreenAnim.ts, `?offscreenanimhz=<n>`): a creature that offscreenObjects.ts suppressed steps its
 * animation and body at most n times a second, the skipped frames' time carried into the step that does run.
 *
 * Layers, each pinning what the runtime receives (no dats: a real ServerObjectManager, a real OffscreenObjects over a real THREE scene and
 * camera, and a real AnimatedEntity / MotionManager / AnimationPlayer on a synthetic animation that carries hooks and root-motion frames):
 *   1. the pure rules: the switch parser, throttleStep's time conservation and cadence, the eligibility test;
 *   2. the throttled creature against an every-frame twin: the dt the animation system and the body receive, hooks once each and never ahead,
 *      the pose / position / world matrix on the frame the creature wakes, root motion conserved;
 *   3. who is never throttled (on screen, acting, selected, a player, a non-creature, dead);
 *   4. a server motion for a throttled creature takes the owed step first;
 *   5. the page wiring: createOffscreenWiring hands `onWake` to the OffscreenObjects it builds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { createOffscreenWiring } from '../packages/renderer/src/dreamweave/perf/offscreenWiring.js';
import {
  OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ, OFFSCREEN_ANIM_MAX_HZ, OFFSCREEN_ANIM_MIN_HZ, offscreenAnimEligible, offscreenAnimStats,
  offscreenAnimHz, parseOffscreenAnimHzParam, readOffscreenAnimStats, setOffscreenAnimHzOverride, throttleStep, type ThrottleSignals,
} from '../packages/renderer/src/dreamweave/perf/offscreenAnim.js';
import { setAnimLodOverride } from '../packages/renderer/src/dreamweave/perf/animLod.js';
import { setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import { PhysicsState, ObjectDescriptionFlag } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { MotionTable, MotionData } from '@ac/dat-parser/file-types/MotionTable.js';

/** The perf-lab rate setter: reaches below the 10 Hz floor (the rig's 5 Hz cases), as the ablation rows do. */
const setHz = (hz: number | null): void => setOffscreenAnimHzOverride(hz, true);

const LB = 0xA9B40017;
const GUID = 0x50000099;
const PLAYER = 0x50000001;
const NC = 0x8000003d;
const READY = 0x41000003, WALK = 0x45000005, DEAD = 0x40000011;
const READY_ANIM = 0x03000b01, WALK_ANIM = 0x03000b02, DEAD_ANIM = 0x03000b03;
const FPS = 60;
const DT = 1 / FPS;
const ID = { w: 1, x: 0, y: 0, z: 0 };

// ---- 1. the pure rules ----------------------------------------------------------------------------------------------------------

describe('parseOffscreenAnimHzParam - the switch', () => {
  const base = { dreamWeave: true, urlOverrides: true };
  it('the DreamWeave default (retail\'s own 30 Hz cap), off upstream', () => {
    expect(OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ).toBe(30);
    expect(parseOffscreenAnimHzParam({ ...base, search: '' })).toBe(OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ);
    expect(parseOffscreenAnimHzParam({ ...base, dreamWeave: false, search: '' })).toBe(0);
  });
  it('0 / off / false / no turn it off on every build, URL overrides or not', () => {
    for (const v of ['0', 'off', 'false', 'no', 'OFF']) {
      expect(parseOffscreenAnimHzParam({ ...base, search: `?offscreenanimhz=${v}` }), v).toBe(0);
      expect(parseOffscreenAnimHzParam({ ...base, urlOverrides: false, search: `?offscreenanimhz=${v}` }), v).toBe(0);
    }
  });
  it('a number sets the rate only where URL overrides are honoured, clamped to the supported range', () => {
    expect(parseOffscreenAnimHzParam({ ...base, search: '?offscreenanimhz=10' })).toBe(10);
    expect(parseOffscreenAnimHzParam({ ...base, search: '?offscreenanimhz=12.5' })).toBe(12.5);
    expect(parseOffscreenAnimHzParam({ ...base, search: '?offscreenanimhz=500' })).toBe(OFFSCREEN_ANIM_MAX_HZ);
    expect(parseOffscreenAnimHzParam({ ...base, search: '?offscreenanimhz=0.2' })).toBe(OFFSCREEN_ANIM_MIN_HZ);
    expect(parseOffscreenAnimHzParam({ ...base, search: '?offscreenanimhz=5' })).toBe(OFFSCREEN_ANIM_MIN_HZ); // the floor is 10 Hz until live data says lower is safe
    expect(OFFSCREEN_ANIM_MIN_HZ).toBe(10);
    expect(parseOffscreenAnimHzParam({ ...base, urlOverrides: false, search: '?offscreenanimhz=10' })).toBe(OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ);
    expect(parseOffscreenAnimHzParam({ ...base, dreamWeave: false, search: '?offscreenanimhz=10' })).toBe(10);
  });
  it('junk falls back to the edition default', () => {
    for (const v of ['', 'abc', '-5', 'NaN', 'Infinity']) expect(parseOffscreenAnimHzParam({ ...base, search: `?offscreenanimhz=${v}` }), v).toBe(OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ);
  });
});

describe('throttleStep - the carried time', () => {
  it('cadence at 60 fps: 30 Hz steps every second frame, 15 every fourth, 10 every sixth, 5 every twelfth', () => {
    for (const [hz, every] of [[30, 2], [15, 4], [10, 6], [5, 12]] as const) {
      const rec = { acc: 0, mesh: null };
      const steps: number[] = [];
      for (let f = 1; f <= 120; f++) if (throttleStep(rec, DT, hz, true) > 0) steps.push(f);
      expect(steps.length, `${hz} Hz`).toBe(120 / every);
      for (let k = 0; k < steps.length; k++) expect(steps[k], `${hz} Hz step ${k}`).toBe((k + 1) * every);
    }
  });
  it('a rate at or above the frame rate, and the off value, step every frame', () => {
    for (const hz of [0, 60, 144]) {
      const rec = { acc: 0, mesh: null };
      for (let f = 0; f < 10; f++) expect(throttleStep(rec, DT, hz, true), `${hz}`).toBeCloseTo(DT, 12);
    }
  });
  it('not throttled: every frame steps, and carries whatever was owed', () => {
    const rec = { acc: 0, mesh: null };
    expect(throttleStep(rec, DT, 5, true)).toBe(0);
    expect(throttleStep(rec, DT, 5, true)).toBe(0);
    expect(throttleStep(rec, DT, 5, false)).toBeCloseTo(3 * DT, 12);
    expect(rec.acc).toBe(0);
    expect(throttleStep(rec, DT, 5, false)).toBeCloseTo(DT, 12);
  });
  it('conservation: the steps always sum to the frames\' time, whatever the frame times, rates and eligibility flips', () => {
    let seed = 20261210;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (const hz of [30, 15, 10, 5, 2]) {
      const rec = { acc: 0, mesh: null };
      let framesTotal = 0, stepsTotal = 0;
      for (let f = 0; f < 3000; f++) {
        const dt = 0.004 + rnd() * 0.05; // 4 - 54 ms frames: a jittery frame rate
        framesTotal += dt;
        stepsTotal += throttleStep(rec, dt, hz, rnd() < 0.9);
      }
      expect(stepsTotal + rec.acc, `${hz} Hz`).toBeCloseTo(framesTotal, 9);
    }
  });
  it('no step is longer than a rate\'s interval plus a frame, so it stays inside the 0.2 s max quantum at 5 Hz and above', () => {
    const rec = { acc: 0, mesh: null };
    let longest = 0;
    for (let f = 0; f < 2000; f++) longest = Math.max(longest, throttleStep(rec, DT, 5, true));
    expect(longest).toBeLessThanOrEqual(0.2 + DT);
  });
});

describe('offscreenAnimEligible', () => {
  const ok: ThrottleSignals = { suppressed: true, creature: true, self: false, player: false, exempt: false, animated: true, acting: false, checkEthereal: false };
  it('an off-screen, idle, animated creature is eligible', () => { expect(offscreenAnimEligible(ok)).toBe(true); });
  it('every other signal alone takes it off the throttle', () => {
    expect(offscreenAnimEligible({ ...ok, suppressed: false })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, creature: false })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, self: true })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, player: true })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, exempt: true })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, animated: false })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, acting: true })).toBe(false);
    expect(offscreenAnimEligible({ ...ok, checkEthereal: true })).toBe(false);
  });
});

// ---- the rig ----------------------------------------------------------------------------------------------------------------------

/** An animation of `n` frames at a rate: each frame carries a hook (every third frame) and a root pos-frame when `walk`. */
function anim(id: number, n: number, opts: { hooks?: boolean; walk?: boolean } = {}): Animation {
  const partFrames = Array.from({ length: n }, (_, f) => ({
    frames: [0, 1].map((p) => ({ origin: { x: f * 0.5 + p, y: p, z: f * 0.1 }, orientation: { w: Math.cos(f * 0.05), x: 0, y: 0, z: Math.sin(f * 0.05) } })),
    hooks: opts.hooks && f % 3 === 1 ? [{ hookType: 1, direction: 0, soundId: f }] : [],
  }));
  const posFrames = opts.walk ? Array.from({ length: n }, () => ({ origin: { x: 0, y: 0.04, z: 0 }, orientation: ID })) : [];
  return { id, flags: opts.walk ? 1 : 0, numParts: 2, numFrames: n, posFrames, partFrames } as unknown as Animation;
}

function table(): MotionTable {
  const md = (animId: number, framerate: number): MotionData =>
    ({ numAnims: 1, bitfield: 0, flags: 0, anims: [{ animId, lowFrame: 0, highFrame: -1, framerate }] }) as unknown as MotionData;
  return {
    defaultStyle: NC,
    styleDefaults: new Map([[NC, READY]]),
    cycles: new Map([
      [MotionManager.compositeKey(NC, READY), md(READY_ANIM, 30)],
      [MotionManager.compositeKey(NC, WALK), md(WALK_ANIM, 30)],
      [MotionManager.compositeKey(NC, DEAD), md(DEAD_ANIM, 0)],
    ]),
    modifiers: new Map(),
    links: new Map(),
  } as unknown as MotionTable;
}

/** A creature root: two parts, each a box (real bounds for offscreenObjects' measure). */
function boxMesh(): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < 2; i++) {
    const p = new THREE.Group(); p.name = `part_${i}`;
    p.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    g.add(p);
  }
  return g;
}

function moveEvent(guid: number, forward: number): { guid: number; movementData: Uint8Array } {
  const buf = new Uint8Array(6 + 4 + 4 + 4);
  const v = new DataView(buf.buffer);
  v.setUint8(6, 0);
  v.setUint16(8, NC & 0xffff, true);
  v.setUint32(10, 0x1 | 0x2, true);
  v.setUint16(14, NC & 0xffff, true);
  v.setUint16(16, forward & 0xffff, true);
  return { guid, movementData: buf };
}

interface Rig {
  som: ServerObjectManager;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  off: OffscreenObjects;
  obj: ReturnType<ServerObjectManager['getObject']> & object;
  ent: AnimatedEntity;
  mm: MotionManager;
  /** Hook frames in firing order. */
  hooks: number[];
  /** Every dt the entity's update received. */
  updates: number[];
  bodyDts: number[];
  frame(dt?: number): void;
  look(at: 'it' | 'away'): void;
  time: { t: number };
}

function rig(opts: { itemType?: number; walk?: boolean; flags?: number; hooks?: boolean } = {}): Rig {
  setAnimLodOverride(0);
  setPoseBlend(false);
  setOffscreenObjectsOverride(true);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as never, {} as never, scene as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = boxMesh;
  som.setPlayerGuid(PLAYER);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  som.createObject({
    guid: GUID, name: 'Off Screen', weenieClassId: 1, itemType: opts.itemType ?? 0x10, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6, objectDescFlags: opts.flags ?? 0,
  } as unknown as CreateObjectData);
  const group = new THREE.Group();
  for (let i = 0; i < 2; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
  const ent = new AnimatedEntity(group, { getFileData: () => null } as never);
  const mm = ent.motionManager;
  mm.setMotionTable(table());
  const cache = (mm as unknown as { animationCache: Map<number, Animation> }).animationCache;
  cache.set(READY_ANIM, anim(READY_ANIM, 24, { hooks: opts.hooks ?? true }));
  cache.set(WALK_ANIM, anim(WALK_ANIM, 20, { hooks: opts.hooks ?? true, walk: opts.walk }));
  cache.set(DEAD_ANIM, anim(DEAD_ANIM, 4));
  expect(mm.setDefaultStance()).toBe(true);
  const hooks: number[] = [];
  mm.onHook((_h, frame) => { hooks.push(frame); });
  som.registerAnimatedEntity(GUID, ent as never);
  const obj = som.getObject(GUID)!;
  expect(obj.mesh!.parent).toBe(scene);
  som.localPlayerPosition = () => ({ x: obj.worldX + 20, z: obj.worldZ, y: obj.worldY, radius: 0.45, height: 1.8 });
  som.activityGate = false;
  const updates: number[] = [];
  const bodyDts: number[] = [];
  const realUpdate = ent.update.bind(ent);
  ent.update = (dt: number, motion?: Parameters<AnimatedEntity['update']>[1]) => { updates.push(dt); realUpdate(dt, motion); };
  const realBody = obj.physics!.update.bind(obj.physics!);
  obj.physics!.update = ((dt: number, ...rest: unknown[]) => { bodyDts.push(dt); return (realBody as (...a: unknown[]) => void)(dt, ...rest); }) as never;
  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 500);
  const off = new OffscreenObjects({ scene, objects: () => som.getAllObjects(), onWake: (root) => som.flushThrottledAnimation(root) });
  const time = { t: 0 };
  const r: Rig = {
    som, scene, camera, off, obj: obj as never, ent, mm, hooks, updates, bodyDts, time,
    // main.ts's order: the animation step, then (camera final) decide
    frame(dt = DT) { som.updateAnimations(dt); time.t += dt; off.decide(camera); },
    look(at) {
      const c = obj.mesh!.position;
      camera.position.set(c.x - 12, c.y + 1, c.z);
      camera.lookAt(at === 'it' ? c : new THREE.Vector3(c.x - 40, c.y + 1, c.z));
      camera.updateMatrixWorld(true);
    },
  };
  return r;
}

/** Runs the first frames (measuring needs one decide) with the creature in view, so the rig starts from a measured, drawn creature. */
function start(r: Rig, at: 'it' | 'away'): void {
  r.look('it');
  r.frame();
  r.frame();
  r.look(at);
  r.frame(); // decide suppresses it here (when away)
  r.updates.length = 0; r.bodyDts.length = 0; r.hooks.length = 0;
}

beforeEach(() => { setHz(null); });
afterEach(() => {
  setHz(null); setOffscreenObjectsOverride(null); setAnimLodOverride(null); setPoseBlend(true);
});

const sum = (a: number[]): number => a.reduce((x, y) => x + y, 0);

// ---- 2. the throttled creature against an every-frame twin ------------------------------------------------------------------------

describe('an off-screen creature steps at the capped rate, with the skipped time carried', () => {
  it('the control: the creature really is suppressed when the camera looks away, and drawn when it looks at it', () => {
    const r = rig();
    r.look('it'); r.frame(); r.frame();
    expect(isOffscreenSuppressed(r.obj.mesh!)).toBe(false);
    r.look('away'); r.frame();
    expect(isOffscreenSuppressed(r.obj.mesh!)).toBe(true);
  });

  it('on screen it is stepped every frame at any rate (the throttle is for the suppressed only)', () => {
    setHz(5);
    const r = rig();
    start(r, 'it');
    for (let i = 0; i < 60; i++) r.frame();
    expect(r.updates.length).toBe(60);
    for (const u of r.updates) expect(u).toBeCloseTo(DT, 12);
  });

  it('what the animation system and the body receive: one step per interval carrying the whole interval, equal to the frames\' time', () => {
    for (const [hz, every] of [[30, 2], [15, 4], [10, 6], [5, 12]] as const) {
      setHz(hz);
      const r = rig();
      start(r, 'away');
      for (let i = 0; i < 120; i++) r.frame();
      expect(r.updates.length, `${hz} Hz updates`).toBe(120 / every);
      for (const u of r.updates) expect(u, `${hz} Hz dt`).toBeCloseTo(every * DT, 9);
      // the body takes the same step (the retail quantum is the whole elapsed time), so its time is conserved too
      expect(r.bodyDts.length, `${hz} Hz body`).toBe(120 / every);
      expect(sum(r.bodyDts), `${hz} Hz body time`).toBeCloseTo(120 * DT, 9);
      expect(sum(r.updates), `${hz} Hz anim time`).toBeCloseTo(120 * DT, 9);
    }
  });

  it('hooks: fire exactly once each, in order, never ahead of an every-frame creature and equal to it at every step edge', () => {
    // the reference: every frame, 2 s
    setHz(0);
    const ref = rig();
    start(ref, 'away');
    const refAt: number[][] = [];
    for (let i = 0; i < 120; i++) { ref.frame(); refAt.push(ref.hooks.slice()); }
    expect(ref.hooks.length).toBeGreaterThan(12); // the control: the animation really fires hooks over the run
    for (const [hz, every] of [[30, 2], [10, 6], [5, 12]] as const) {
      setHz(hz);
      const r = rig();
      start(r, 'away');
      for (let i = 0; i < 120; i++) {
        r.frame();
        const reference = refAt[i];
        // a prefix of the reference at all times (never ahead, never doubled, never out of order)
        expect(r.hooks, `${hz} Hz frame ${i}`).toEqual(reference.slice(0, r.hooks.length));
        // and exactly the reference on the frame a step ran
        if ((i + 1) % every === 0) expect(r.hooks, `${hz} Hz edge ${i}`).toEqual(reference);
      }
      expect(r.hooks).toEqual(ref.hooks);
    }
  });

  it('the pose on the frame it wakes: the part transforms, the world matrices and the body are the every-frame creature\'s, before anything draws', () => {
    // 16 frames then the wake frame = 17: on no step edge at any rate here (and not on a whole 0.1 s the animation could flip a frame on by float
    // rounding), so the wake frame owes a partial interval
    setHz(0);
    const ref = rig({ walk: true });
    start(ref, 'away');
    ref.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    ref.mm.update(0); // (the event applied; nothing stepped)
    for (let i = 0; i < 16; i++) ref.frame();
    ref.look('it'); ref.frame();
    ref.obj.mesh!.updateMatrixWorld(true);
    for (const hz of [30, 10, 5]) {
      setHz(hz);
      const r = rig({ walk: true });
      start(r, 'away');
      r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
      r.mm.update(0);
      for (let i = 0; i < 16; i++) r.frame();
      const before = r.ent.group.children.map((c) => c.position.clone());
      r.look('it'); r.frame(); // decide wakes it; onWake takes the owed step, then the subtree refresh
      expect(isOffscreenSuppressed(r.obj.mesh!)).toBe(false);
      r.obj.mesh!.updateMatrixWorld(true);
      // the pose
      r.ent.group.children.forEach((c, i) => {
        const w = ref.ent.group.children[i];
        expect(c.position.x, `${hz} Hz part ${i} x`).toBeCloseTo(w.position.x, 6);
        expect(c.position.y, `${hz} Hz part ${i} y`).toBeCloseTo(w.position.y, 6);
        expect(c.position.z, `${hz} Hz part ${i} z`).toBeCloseTo(w.position.z, 6);
        expect(c.quaternion.angleTo(w.quaternion), `${hz} Hz part ${i} q`).toBeLessThan(1e-6);
        expect(c.matrixWorld.equals(w.matrixWorld) || c.matrixWorld.elements.every((e, k) => Math.abs(e - w.matrixWorld.elements[k]) < 1e-5), `${hz} Hz part ${i} world`).toBe(true);
      });
      // the body: where the every-frame creature is, and drawn exactly there (a long step puts the drawn position on the simulated one: the
      // every-frame creature's own draw lags its body by up to a quantum of travel, which is why the mesh is compared with the BODY here)
      expect(r.obj.physics!.pos.x, `${hz} Hz body x`).toBeCloseTo(ref.obj.physics!.pos.x, 6);
      expect(r.obj.physics!.pos.y, `${hz} Hz body y`).toBeCloseTo(ref.obj.physics!.pos.y, 6);
      expect(r.obj.mesh!.position.x, `${hz} Hz mesh x`).toBeCloseTo(ref.obj.physics!.pos.x, 4);
      expect(r.obj.mesh!.position.z, `${hz} Hz mesh z`).toBeCloseTo(ref.obj.physics!.pos.y, 4);
      // the control: the wake frame really took an owed step (the pose had not moved while it was skipped)
      expect(before.some((p, i) => p.distanceTo(r.ent.group.children[i].position) > 1e-6) || hz === 30, `${hz} Hz moved at wake`).toBe(true);
      expect(readOffscreenAnimStats().flushes, `${hz} Hz flush`).toBeGreaterThanOrEqual(hz === 30 ? 0 : 1);
    }
  });

  it('root motion is conserved: a walking creature ends where the every-frame walker ends, after a wake and after a long capped run', () => {
    setHz(0);
    const ref = rig({ walk: true });
    start(ref, 'away');
    ref.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    for (let i = 0; i < 120; i++) ref.frame();
    const moved = Math.hypot(ref.obj.physics!.pos.x - 100, ref.obj.physics!.pos.y - 100);
    expect(moved).toBeGreaterThan(1); // the control: it did walk
    for (const hz of [30, 10, 5]) {
      setHz(hz);
      const r = rig({ walk: true });
      start(r, 'away');
      r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
      for (let i = 0; i < 120; i++) r.frame();
      r.look('it'); r.frame(); ref.look('it');
      // 121 frames against the reference's 120: compare at the same elapsed time by stepping the reference one more frame
      if (hz === 30) ref.frame();
      expect(r.obj.physics!.pos.x, `${hz} Hz x`).toBeCloseTo(ref.obj.physics!.pos.x, 1);
      expect(Math.hypot(r.obj.physics!.pos.x - 100, r.obj.physics!.pos.y - 100), `${hz} Hz moved`).toBeGreaterThan(moved * 0.9);
    }
  });

  it('a creature moved only by the sequence stands still on the skipped frames and catches up in one step (position lumps are the cost of the cap)', () => {
    setHz(10);
    const r = rig({ walk: true });
    start(r, 'away');
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    const xs: number[] = [];
    for (let i = 0; i < 12; i++) { r.frame(); xs.push(r.obj.physics!.pos.y); }
    // 10 Hz at 60 fps: a step on every sixth frame; the body holds in between
    expect(xs[0]).toBe(xs[1]); expect(xs[1]).toBe(xs[2]); expect(xs[2]).toBe(xs[3]); expect(xs[3]).toBe(xs[4]);
    expect(xs[5]).not.toBe(xs[4]);
  });

  it('the shared stats: throttled gauge, skipped frames and steps', () => {
    setHz(10);
    const r = rig();
    start(r, 'away');
    readOffscreenAnimStats();
    for (let i = 0; i < 12; i++) r.frame();
    const s = readOffscreenAnimStats();
    expect(s.throttled).toBe(1);
    expect(s.steps).toBe(2);
    expect(s.skipped).toBe(10);
    expect(s.hz).toBe(10);
    expect(readOffscreenAnimStats().steps).toBe(0); // the running counters reset on read
    expect(offscreenAnimStats.throttled).toBe(1);
  });

  it('the off value (0) steps every frame whatever is suppressed, and switching it on mid-run throttles from then on', () => {
    setHz(0);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 30; i++) r.frame();
    expect(r.updates.length).toBe(30);
    r.updates.length = 0;
    setHz(10);
    for (let i = 0; i < 12; i++) r.frame();
    expect(r.updates.length).toBe(2);
  });
});

// ---- 3. who is never throttled ----------------------------------------------------------------------------------------------------

describe('what is never throttled', () => {
  const never = (name: string, setup: (r: Rig) => void, o: Parameters<typeof rig>[0] = {}): void => {
    it(name, () => {
      setHz(5);
      const r = rig(o);
      start(r, 'away');
      expect(isOffscreenSuppressed(r.obj.mesh!), 'suppressed').toBe(true);
      setup(r);
      r.updates.length = 0;
      for (let i = 0; i < 24; i++) r.frame();
      expect(r.updates.length, name).toBe(24);
      expect(readOffscreenAnimStats().throttled).toBe(0);
    });
  };
  never('another player', () => {}, { flags: ObjectDescriptionFlag.Player });
  never('a non-creature with a motion table (a door)', () => {}, { itemType: 0x0100 });
  never('the player\'s selected or current target', (r) => { r.som.animLodExempt = (g) => g === GUID; });
  never('motions pending (an attack or a cast: its cues must land on time)', (r) => { vi.spyOn(r.mm, 'motionsPending', 'get').mockReturnValue(true); });
  never('holding for a streamed animation', (r) => { vi.spyOn(r.mm, 'isHoldingForAnimation', 'get').mockReturnValue(true); });
  never('awaiting a streamed animation\'s retry', (r) => { vi.spyOn(r.mm, 'animationMissed', 'get').mockReturnValue(true); });
  never('driven by a server MoveTo (its arrival is checked each step)', (r) => {
    r.obj.moveTo = { isMovingTo: () => true, useTime: () => {}, cancelMoveTo: () => {} } as never;
  });
  never('dead', (r) => { r.mm.playDeath(DEAD & 0xffff); });
  never('holding an ethereal check (something still overlaps it)', (r) => { (r.som as unknown as { etherealCheckForCollisions: () => boolean }).etherealCheckForCollisions = () => true; r.obj.checkEthereal = true; });

  it('the local player\'s guid is never throttled (it is not a suppressed candidate, and the gate says so too)', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    r.som.registerAnimatedEntity(GUID, r.ent as never, true);
    r.updates.length = 0;
    for (let i = 0; i < 24; i++) r.frame();
    expect(r.updates.length).toBe(24);
  });

  it('time owed when a creature stops being eligible is stepped with the next frame, nothing dropped', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 5; i++) r.frame(); // 5 frames owed
    expect(r.updates.length).toBe(0);
    r.som.animLodExempt = (g) => g === GUID; // the player targets it
    r.frame();
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(6 * DT, 9);
    expect(r.bodyDts[0]).toBeCloseTo(6 * DT, 9);
  });

  it('beyond the 96 m activity gate nothing steps and nothing is owed (a wake does not step an inactive creature)', () => {
    setHz(5);
    const r = rig();
    r.som.activityGate = true;
    r.som.localPlayerPosition = () => ({ x: r.obj.worldX + 200, z: r.obj.worldZ, y: r.obj.worldY, radius: 0.45, height: 1.8 });
    start(r, 'away');
    for (let i = 0; i < 30; i++) r.frame();
    expect(r.updates.length).toBe(0);
    r.look('it'); r.frame();
    expect(r.updates.length).toBe(0);
  });

  it('time owed when the creature drops out of the 96 m gate is not stepped by a server-motion flush (it would run an inactive creature)', () => {
    setHz(5);
    const r = rig({ walk: true });
    r.som.activityGate = true;
    let away = 0;
    r.som.localPlayerPosition = () => ({ x: r.obj.worldX + away, z: r.obj.worldZ, y: r.obj.worldY, radius: 0.45, height: 1.8 });
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame(); // owes 7 frames: 12 are needed for a step
    expect(r.obj.animThrottle!.acc).toBeGreaterThan(0);
    away = 200; // the player moved far away between frames: the creature is gated now, with time still owed
    const flushes = readOffscreenAnimStats().flushes;
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never); // flushes the owed step first, unless the creature is gated
    expect(r.updates.length).toBe(0);
    expect(readOffscreenAnimStats().flushes).toBe(flushes);
  });

  it('a creature that crosses the gate owing time drops it (a gated creature is not stepped), and steps only the new frames after it crosses back', () => {
    setHz(5);
    const r = rig();
    r.som.activityGate = true;
    let away = 0;
    r.som.localPlayerPosition = () => ({ x: r.obj.worldX + away, z: r.obj.worldZ, y: r.obj.worldY, radius: 0.45, height: 1.8 });
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame();
    expect(r.obj.animThrottle!.acc).toBeCloseTo(7 * DT, 9);
    away = 200;
    r.frame();
    expect(r.obj.animThrottle!.acc).toBe(0);
    away = 0;
    for (let i = 0; i < 12; i++) r.frame();
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(12 * DT, 9); // not 19 frames: nothing was owed from before the gap
  });
});

// ---- 4. a server motion takes the owed step first ---------------------------------------------------------------------------------

describe('a server motion for a throttled creature', () => {
  it('takes the owed step on the node it is playing, then applies the motion: the new node starts at its own time zero', () => {
    setHz(5);
    const r = rig({ walk: true });
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame(); // owes 7 frames (no step has run yet: 12 are needed)
    expect(r.updates.length).toBe(0);
    const order: string[] = [];
    const set = r.mm.setForwardMotion.bind(r.mm);
    r.mm.setForwardMotion = ((...a: Parameters<MotionManager['setForwardMotion']>) => { order.push('motion'); return set(...a); }) as never;
    const realUpdate = r.ent.update;
    r.ent.update = ((dt: number, m?: never) => { order.push(`step ${dt.toFixed(4)}`); realUpdate(dt, m); }) as never;
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    expect(order[0]).toBe(`step ${(7 * DT).toFixed(4)}`);
    expect(order).toContain('motion');
    expect(order.indexOf('motion')).toBeGreaterThan(0);
    // the walk cycle starts at its first frame: nothing of the old node's seven frames is on it
    expect(r.mm.animationPlayer.currentAnimation?.id).toBe(WALK_ANIM);
    expect(r.mm.animationPlayer.currentFrameIndex).toBe(0);
    // and nothing is owed any more
    r.updates.length = 0;
    r.frame();
    expect(r.obj.animThrottle?.acc ?? 0).toBeLessThan(2 * DT);
  });
});

// ---- 5. the page wiring -----------------------------------------------------------------------------------------------------------

describe('createOffscreenWiring hands onWake to the OffscreenObjects it builds', () => {
  it('a suppressed root that comes into view reaches the callback before it is refreshed', () => {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 500);
    const woke: THREE.Object3D[] = [];
    const wiring = createOffscreenWiring({
      scene, objects: () => ({ forEach: (v) => v({ mesh: root, itemType: 0x10 }) }),
      onWake: (r) => { woke.push(r); },
      sunShadowsLive: { on: false }, shadowPassGate: { on: false },
      nearCasterRecord: { valid: false, cx: 0, cy: 0, cz: 0, sx: 0, sy: 1, sz: 0, radius: 0, centerDepth: 0, pullback: 0, texel: 0 },
      nearCasterHook: { fn: null },
    });
    root.position.set(0, 0, -20);
    camera.position.set(0, 0, 0); camera.lookAt(0, 0, 40); camera.updateMatrixWorld(true);
    wiring.decide(camera); wiring.decide(camera); // measured, then suppressed (looking away)
    expect(isOffscreenSuppressed(root)).toBe(true);
    expect(woke.length).toBe(0);
    camera.lookAt(0, 0, -40); camera.updateMatrixWorld(true);
    wiring.decide(camera);
    expect(isOffscreenSuppressed(root)).toBe(false);
    expect(woke).toEqual([root]);
  });
});

// ---- 5. review round: a hitch, the floor, the anim LOD, and the wake paths --------------------------------------------------------

describe('a step never passes HUGE_QUANTUM (SOUND.hook-stall-burst)', () => {
  it('owed time plus a 1.9 s hitch frame is dropped, not stepped: no animation step over 2 s, no hook burst', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 10; i++) r.frame(); // owes 10 frames (0.167 s): 12 are needed for a step at 5 Hz
    expect(r.obj.animThrottle!.acc).toBeCloseTo(10 * DT, 9);
    expect(r.updates.length).toBe(0);
    r.frame(1.9); // under the 2 s frame guard, but 1.9 + 0.167 is over it
    expect(r.updates.length).toBe(0);
    expect(r.bodyDts.length).toBe(0);
    expect(r.hooks.length).toBe(0);
    expect(r.obj.animThrottle!.acc).toBe(0);
    for (const u of r.updates) expect(u).toBeLessThanOrEqual(2);
    // it carries on at the capped rate afterwards, with nothing left over from the dropped step
    for (let i = 0; i < 12; i++) r.frame();
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(12 * DT, 9);
  });

  it('a hitch under the limit is stepped whole (the guard drops only what an every-frame creature would drop too)', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 10; i++) r.frame();
    r.frame(1.5);
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(10 * DT + 1.5, 9);
  });

  it('a flush that finds more than HUGE_QUANTUM owed drops it', () => {
    setHz(5);
    const r = rig({ walk: true });
    start(r, 'away');
    r.frame();
    r.obj.animThrottle!.acc = 2.5; // (only reachable by hand: the loop drops such a step first)
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    expect(r.updates.length).toBe(0);
    expect(r.obj.animThrottle!.acc).toBe(0);
  });
});

describe('the rate floor', () => {
  it('the lever and the override stop at 10 Hz; only the perf-lab flag goes lower', () => {
    setOffscreenAnimHzOverride(5);
    expect(offscreenAnimHz()).toBe(OFFSCREEN_ANIM_MIN_HZ);
    setOffscreenAnimHzOverride(5, true);
    expect(offscreenAnimHz()).toBe(5);
    setOffscreenAnimHzOverride(0.2, true);
    expect(offscreenAnimHz()).toBe(1);
    setOffscreenAnimHzOverride(0, true);
    expect(offscreenAnimHz()).toBe(0);
  });
});

describe('a throttled creature that the distant animation LOD (#376) also freezes', () => {
  it('takes the body-only step with the summed dt at the capped rate: the sequence is never stepped, the body time is conserved', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    setAnimLodOverride(10); // the creature stands 20 m from the player: past the lever, so it freezes
    for (let i = 0; i < 24; i++) r.frame();
    expect(r.obj.animLod?.frozen).toBe(true);
    expect(r.updates.length).toBe(0); // frozen: no sequence step, at any rate
    // the body: a step per interval, each with the interval's time (the first frames may be the unthrottled freeze frame)
    expect(sum(r.bodyDts)).toBeCloseTo(24 * DT - (r.obj.animThrottle?.acc ?? 0), 9);
    expect(r.bodyDts.length).toBeLessThanOrEqual(3);
    expect(Math.max(...r.bodyDts)).toBeGreaterThan(DT * 6);
  });

  it('a wake flushes the owed time into the body only (frozen: no sequence step) and the creature is stepped every frame after it', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    setAnimLodOverride(10);
    for (let i = 0; i < 8; i++) r.frame();
    r.updates.length = 0; r.bodyDts.length = 0;
    const owed = r.obj.animThrottle!.acc;
    expect(owed).toBeGreaterThan(0);
    const flushes = readOffscreenAnimStats().flushes;
    r.look('it'); r.frame();
    expect(readOffscreenAnimStats().flushes).toBe(flushes + 1);
    expect(r.updates.length).toBe(0);
    expect(sum(r.bodyDts)).toBeCloseTo(owed + DT, 9);
    r.bodyDts.length = 0;
    r.frame(); r.frame();
    expect(r.bodyDts.length).toBe(2);
  });
});

describe('the other ways a suppressed creature wakes', () => {
  it('the indoor view: wakeAll takes the owed step, and the creature is stepped every frame while it is up', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame();
    expect(r.updates.length).toBe(0);
    r.off.beforeDraw(r.camera, true); // the indoor view is up: nothing stays suppressed
    expect(isOffscreenSuppressed(r.obj.mesh!)).toBe(false);
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(7 * DT, 9);
    r.frame(); r.frame(); r.frame();
    expect(r.updates.length).toBe(4);
  });

  it('the shadow pass: the wake does not step inside the shadow render, and the next frame\'s step takes the owed time with its own', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame();
    const flushes = readOffscreenAnimStats().flushes;
    const c = r.obj.mesh!.position;
    const volume = { center: c.clone(), sun: new THREE.Vector3(0, 1, 0), radius: 60, pullback: 60, centerDepth: 0 };
    expect(r.off.wakeInCasterVolume(volume, 0.5)).toBe(1); // what recordNear does inside the shadow pass
    expect(isOffscreenSuppressed(r.obj.mesh!)).toBe(false);
    expect(r.updates.length).toBe(0); // no hooks, no body step mid-render
    expect(readOffscreenAnimStats().flushes).toBe(flushes);
    r.frame(); // its next ordinary step (no longer suppressed)
    expect(r.updates.length).toBe(1);
    expect(r.updates[0]).toBeCloseTo(8 * DT, 9); // the 7 owed frames plus this one: nothing dropped
  });

  it('a creature that stays in the caster volume stays at full rate: it is woken once, not once per frame', () => {
    setHz(5);
    const r = rig();
    start(r, 'away');
    for (let i = 0; i < 7; i++) r.frame();
    const c = r.obj.mesh!.position;
    const volume = { center: c.clone(), sun: new THREE.Vector3(0, 1, 0), radius: 60, pullback: 60, centerDepth: 0 };
    r.off.wakeInCasterVolume(volume, 0.5);
    r.updates.length = 0;
    r.frame(); r.frame(); r.frame();
    expect(r.updates.length).toBe(3);
  });
});
