/**
 * Effects frozen cost (dreamweave/perf/frozenEmitters.ts, `?effectsfrozen=`): a twin run of the switch off against the switch on (and against one that flips every few
 * frames) over scripted camera, character and owner motion must lay out the same instances in acgl2 every frame; a finished emitter that retail never calls done is
 * reaped without changing `isDone`, `numParticles` or a blocking create; and the frozen path allocates nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { ParticleNode, ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { pageSwitches } from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { setEffectsFrozenCheapOverride } from '../packages/renderer/src/dreamweave/perf/frozenEmitters.js';
import { setParticleViewFreezeOverride } from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { setUnreachedEmittersOverride, UnreachedEmitters } from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';
import { Particles, particleHostOf, INSTANCE_FLOATS, PIPE_MESH_ALPHA, type ModelLib } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, makeRec, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { SCENARIOS, syntheticEmitters } from './_harness/worldGeomParticleGrids.ts';
import { runRenderer } from './_harness/worldGeomParticleRenderer.ts';

const HW = 0x01000777;
const CX = 9600, CY = 10, CZ = 9600;
const DRAW_MAX_M = 80;

function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 4, birthrate: 0.23, maxParticles: 8, initialParticles: 3, totalParticles: 0, totalSeconds: 0, lifespan: 1.1, lifespanRand: 0.3,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6, a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1,
    c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6, startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0.1, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

/** Persistent (ambient) kinds, a per-metre trail, and bounded ones (by count and by time). */
const KINDS = [
  info(), info({ particleType: 1, lifespan: 2.3, birthrate: 0.71 }), info({ particleType: 2, isParentLocal: 0 }), info({ particleType: 3, maxParticles: 4, lifespan: 0.4, birthrate: 0.37 }),
  info({ emitterType: 2, birthrate: 0.4, isParentLocal: 0 }), info({ totalParticles: 9, birthrate: 0.11 }), info({ totalSeconds: 2.7, birthrate: 0.19, lifespan: 0.8 }),
];

const gfx = { ...fallbackParticleGfx(1), degrades: [
  { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: DRAW_MAX_M, maxDist: DRAW_MAX_M },
  { gfxObjId: 0, degradeMode: 1, minDist: DRAW_MAX_M, idealDist: DRAW_MAX_M, maxDist: DRAW_MAX_M },
] };

/** Camera at `eye` looking along +x turned by `yaw`: six inward planes, 45 degrees either side. */
function planesInto(out: Float64Array, ex: number, ey: number, ez: number, yaw: number): void {
  const s = Math.SQRT1_2, fx = Math.cos(yaw), fz = Math.sin(yaw);
  const put = (i: number, nx: number, ny: number, nz: number, d0: number): void => { out[i] = nx; out[i + 1] = ny; out[i + 2] = nz; out[i + 3] = -(nx * ex + ny * ey + nz * ez) + d0; };
  put(0, (fx - fz) * s, 0, (fz + fx) * s, 0); put(4, (fx + fz) * s, 0, (fz - fx) * s, 0);
  put(8, fx * s, s, fz * s, 0); put(12, fx * s, -s, fz * s, 0);
  put(16, -fx, 0, -fz, 2000); put(20, fx, 0, fz, -0.1);
}

/** Each world draws from its own seeded stream, whichever world ran last. */
let stream: () => number = () => 0.5;
const seeded = (seed: number): (() => number) => { let s = seed; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };

function makeWorld() {
  const rng = seeded(11);
  const place = seeded(23);
  const r = rig();
  const rec = makeRec(HW, [addChain(r, [addMesh(r, [PIPE_MESH_ALPHA])], null)]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const effects = new SpellEffects();
  const frustum = new Float64Array(24), anchor = new Float64Array([CX, CY, CZ]), range = { min: 0, max: 60 };
  const view = { viewer: { x: CX - 6, y: CY + 3, z: CZ }, anchor, frustum, blockZRange: () => range };
  planesInto(frustum, view.viewer.x, view.viewer.y, view.viewer.z, 0);
  effects.setParticleView(view);
  const adopter = new WorldParticleAdopter(effects);
  const unreached = new UnreachedEmitters({ emitters: () => effects, floodCells: () => null, cellDrawn: () => undefined, playerCell: () => 0 });
  const owners: Array<{ rec: ObjectRecord; x: number; z: number; moving: boolean }> = [];
  const systems: ParticleSystem[] = [];
  const movingSystem: boolean[] = [];
  const spawn = (i: number, kind: ParticleEmitterInfo): void => {
    let o = owners[Math.floor(i / 3)];
    if (!o) {
      const d = [8, 25, 55, 100, 170, -20, -60][i % 7] + place() * 9;
      const record = new ObjectRecord();
      record.pos[0] = CX + d; record.pos[1] = CY; record.pos[2] = CZ + (place() - 0.5) * 50; record.quat[3] = 1;
      record.setPartFrame(1, 0, 1.2, 0, 0, 0, 0, 1);
      o = owners[Math.floor(i / 3)] = { rec: record, x: record.pos[0], z: record.pos[2], moving: place() < 0.35 };
    }
    stream = rng;
    systems.push(effects.spawnParticleEffect(kind, { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(o.rec, { x: 0.2, y: 0.1, z: 0.5 }, i % 3 === 2 ? 1 : -1) }));
    movingSystem.push(o.moving);
  };
  for (let i = 0; i < 210; i++) spawn(i, KINDS[(i * 5 + Math.floor(i / 11)) % KINDS.length]);
  const cam = new Float64Array([view.viewer.x, view.viewer.y, view.viewer.z]);
  const frameInput = { cameraPos: cam, degMul: 0, particleDistance2dSq: 16, anchorChar: anchor };
  let t = 0;
  /** One frame of the script, with the switch at `cheap`. */
  const step = (f: number, dt: number, cheap: boolean): void => {
    setEffectsFrozenCheapOverride(cheap);
    stream = rng;
    t += dt;
    for (const o of owners) if (o.moving) {
      o.rec.pos[0] = o.x + Math.sin(t * 0.9 + o.z) * 9; o.rec.pos[2] = o.z + Math.cos(t * 0.7 + o.x) * 9;
      o.rec.setPartFrame(1, 0, 1.2 + Math.sin(t * 3) * 0.2, 0, 0, Math.sin(t / 2), 0, Math.cos(t / 2));
    }
    anchor[0] = CX + Math.sin(f * 0.017) * 45;
    planesInto(frustum, view.viewer.x, view.viewer.y, view.viewer.z, f % 400 < 200 ? Math.sin(f * 0.031) * Math.PI : 0.1 * Math.sin(f * 0.05));
    if (f === 180) for (let i = 0; i < systems.length; i += 4) systems[i].stop();
    if (f === 260) { owners[2].rec.reset(); owners[9].rec.reset(); owners[30].rec.reset(); }
    if (f === 300 || f === 330) for (let i = 1; i < systems.length; i += 9) systems[i].handle.visible = f === 330;
    if (f === 420) for (let i = 210; i < 250; i++) spawn(i, KINDS[i % KINDS.length]);
    if (f === 500) adopter.release(); // a frame acgl2 does not draw
    effects.update(dt);
    unreached.beforeDraw(null as never, false);
    adopter.frame(particles);
    particles.beginFrame(frameInput);
    unreached.afterDraw();
  };
  /** Emitter `i`'s instances of this frame's layout as acgl2 holds them (position, scale, rotation, opacity per particle, in draw order); null when acgl2 does not draw it. */
  const run = (i: number): Float32Array | null => {
    const entry = (adopter as unknown as { bySystem: Map<ParticleSystem, { h: number }> }).bySystem.get(systems[i]);
    if (entry === undefined) return null;
    const slot = (particles as unknown as { byHandle: Map<number, { emitter: { drawn: boolean }; base: Int32Array; count: Int32Array }> }).byHandle.get(entry.h)!;
    if (!slot.emitter.drawn || systems[i].activeCount === 0 || slot.base[0] < 0) return null;
    return (particles as unknown as { inst: Float32Array }).inst.subarray(slot.base[0] * INSTANCE_FLOATS, (slot.base[0] + slot.count[0]) * INSTANCE_FLOATS);
  };
  return { effects, particles, adopter, systems, movingSystem, step, run };
}

/** The acgl2 layer over one alpha mesh, the effects feeding it and their adopter. */
function makeAlphaRig() {
  const r = rig();
  const rec = makeRec(HW, [addChain(r, [addMesh(r, [PIPE_MESH_ALPHA])], null)]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const effects = new SpellEffects();
  effects.setParticleView({ viewer: { x: CX, y: CY, z: CZ } });
  return { particles, effects, adopter: new WorldParticleAdopter(effects) };
}

interface Seen { viewFrozen: number; farFrozen: number; thaws: number; movingThaws: number; drawn: number; instances: number; reaped: number }

/** Run the switch off against the arm `cheapAt` and compare what acgl2 lays out, every frame. */
function twin(cheapAt: (f: number) => boolean, frames = 800): Seen {
  setParticleViewFreezeOverride(true);
  vi.spyOn(Math, 'random').mockImplementation(() => stream());
  const a = makeWorld(), b = makeWorld();
  const seen: Seen = { viewFrozen: 0, farFrozen: 0, thaws: 0, movingThaws: 0, drawn: 0, instances: 0, reaped: 0 };
  const was: boolean[] = [];
  for (let f = 0; f < frames; f++) {
    const dt = 0.0163 + 0.0041 * Math.sin(f * 1.7);
    a.step(f, dt, false);
    b.step(f, dt, cheapAt(f));
    expect(b.particles.stats.instances, `instance count, frame ${f}`).toBe(a.particles.stats.instances);
    // The buffer as a whole, so draw order counts too (a reaped emitter has no run and acgl2 keeps its slot order), then per emitter to name the one that differs.
    const whole = a.particles.instanceData, other = b.particles.instanceData;
    for (let i = 0; i < a.particles.instanceCount * INSTANCE_FLOATS; i++) if (!(Math.abs(whole[i] - other[i]) < 1e-3)) expect.fail(`frame ${f} instance float ${i}: ${whole[i]} against ${other[i]}`);
    for (let i = 0; i < a.systems.length; i++) {
      const x = a.systems[i], y = b.systems[i], at = `frame ${f} emitter ${i}`;
      const ia = a.run(i), ib = b.run(i);
      if (ia === null || ib === null) { if (ia !== ib) expect.fail(`${at}: drawn by acgl2 ${ia !== null} against ${ib !== null}`); }
      else {
        if (ia.length !== ib.length) expect.fail(`${at}: ${ia.length} against ${ib.length} instance floats`);
        for (let k = 0; k < ia.length; k++) if (!(Math.abs(ia[k] - ib[k]) < 1e-3)) expect.fail(`${at} instance float ${k}: ${ia[k]} against ${ib[k]}`);
        seen.instances += ia.length / INSTANCE_FLOATS;
      }
      const drawnA = x.handle.visible && !x.isDegradedOut && x.activeCount > 0 && !x.isDisposed;
      const drawnB = y.handle.visible && !y.isDegradedOut && y.activeCount > 0 && !y.isDisposed;
      if (drawnA !== drawnB || x.activeCount !== y.activeCount || x.totalEmittedCount !== y.totalEmittedCount || x.numParticles !== y.numParticles || x.isDone !== y.isDone) {
        expect.fail(`${at}: drawn ${drawnA}/${drawnB}, live ${x.activeCount}/${y.activeCount}, emitted ${x.totalEmittedCount}/${y.totalEmittedCount}, num ${x.numParticles}/${y.numParticles}, done ${x.isDone}/${y.isDone}`);
      }
      if (!y.isReaped && !y.isDisposed && x.handle.userData.frozenBy !== y.handle.userData.frozenBy) expect.fail(`${at}: frozenBy ${x.handle.userData.frozenBy}/${y.handle.userData.frozenBy}`);
      if (drawnA) seen.drawn++;
      const frozen = x.isDegradedOut && !x.isDisposed;
      if (x.handle.userData.frozenBy === 'view') seen.viewFrozen++;
      if (x.handle.userData.frozenBy === 'distance') seen.farFrozen++;
      if (was[i] && !frozen && !x.isDisposed) { seen.thaws++; if (a.movingSystem[i]) seen.movingThaws++; }
      was[i] = frozen;
    }
  }
  seen.reaped = b.systems.filter((s) => s.isReaped).length;
  return seen;
}

afterEach(() => {
  vi.restoreAllMocks();
  setEffectsFrozenCheapOverride(null);
  setParticleViewFreezeOverride(null);
  setUnreachedEmittersOverride(null);
});

describe('frozen emitters draw what they drew (the switch off against on)', () => {
  it('lays out the same instances every frame through view and distance freezes, thaws, moving owners, stops, vanished owners and late spawns', () => {
    const seen = twin(() => true);
    expect(seen.viewFrozen).toBeGreaterThan(1000);
    expect(seen.farFrozen).toBeGreaterThan(1000);
    expect(seen.thaws).toBeGreaterThan(100);
    expect(seen.movingThaws).toBeGreaterThan(10);
    expect(seen.drawn).toBeGreaterThan(1000);
    expect(seen.instances).toBeGreaterThan(3000);
    expect(seen.reaped).toBeGreaterThan(3);
  }, 60_000);

  it('is the same with the switch flipped back and forth mid-session', () => {
    const seen = twin((f) => Math.floor(f / 13) % 2 === 0 || f % 7 === 0);
    expect(seen.thaws).toBeGreaterThan(100);
    expect(seen.reaped).toBeGreaterThan(3);
  }, 60_000);
});

describe('acgl2 draw order of emitters whose sort keys tie', () => {
  it('is the same when a reaped emitter leaves from in front of them', () => {
    const order = [false, true].map((on) => {
      setEffectsFrozenCheapOverride(on);
      const w = makeAlphaRig();
      const spawn = (kind: ParticleEmitterInfo, x: number): ParticleSystem => {
        const r = new ObjectRecord();
        r.pos[0] = x; r.pos[1] = CY; r.pos[2] = CZ; r.quat[3] = 1;
        return w.effects.spawnParticleEffect(kind, { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(r, { x: 0, y: 0, z: 0.5 }, -1) });
      };
      // B first (far away, so it records its emissions, stops and is never done), then A and C at one spot: 2 and 3 particles tell their records apart.
      const gone = spawn(info({ totalParticles: 4, birthrate: 0.05, lifespan: 0.3, lifespanRand: 0, initialParticles: 1 }), CX + 400);
      for (const n of [2, 3]) spawn(info({ initialParticles: n, maxParticles: n, lifespan: 100, lifespanRand: 0, startTrans: 0.5 }), CX + 10);
      for (let f = 0; f < 30; f++) {
        w.effects.update(0.1);
        w.adopter.frame(w.particles);
        w.particles.beginFrame({ cameraPos: new Float64Array([CX, CY, CZ]), degMul: 0, particleDistance2dSq: 16 });
      }
      expect([gone.isStopped, gone.activeCount, gone.isDone, gone.isReaped]).toEqual([true, 0, false, on]);
      expect(w.adopter.adoptedCount).toBe(on ? 2 : 3);
      return Array.from({ length: w.particles.recordCount(1) }, (_, i) => w.particles.recordInfo(1, i).instCount);
    });
    expect(order[0]).toEqual([2, 3]);
    expect(order[1]).toEqual(order[0]);
  });
});

describe('the unreached gate with the switch on', () => {
  it('still hides a live emitter in an undrawn cell and does not judge a frozen one', () => {
    setEffectsFrozenCheapOverride(true);
    setUnreachedEmittersOverride(true);
    const nodes = [new ParticleNode(), new ParticleNode()];
    const systems = [false, true].map((isDegradedOut) => ({ ownerCellId: 0x01230101, passCellId: 0x01230101, isDegradedOut }));
    const gate = new UnreachedEmitters({ emitters: () => ({ forEachSystem: (visit) => systems.forEach((s, i) => visit(s as never, nodes[i])) }), floodCells: () => null, cellDrawn: () => false, playerCell: () => 0 });
    gate.beforeDraw(null as never, false);
    expect(nodes.map((n) => n.visible)).toEqual([false, true]);
    gate.afterDraw();
    expect(nodes.map((n) => n.visible)).toEqual([true, true]);
  });
});

describe('the adopter and a frozen emitter', () => {
  it('says nothing to acgl2 while it stays frozen, and says the thaw on its frame', () => {
    for (const on of [false, true]) {
      setEffectsFrozenCheapOverride(on);
      const effects = new SpellEffects();
      const view = { viewer: { x: CX + 400, y: CY, z: CZ } };
      effects.setParticleView(view);
      const r = new ObjectRecord();
      r.pos[0] = CX; r.pos[1] = CY; r.pos[2] = CZ; r.quat[3] = 1;
      effects.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(r, { x: 0, y: 0, z: 0 }, -1) });
      const said = vi.fn((_h: number, _drawn: boolean) => true);
      const manager = { adopt: () => 1, setAdoptedDrawn: said, destroy: () => true };
      const adopter = new WorldParticleAdopter(effects);
      const frame = (): number => { said.mockClear(); effects.update(0.1); adopter.frame(manager); return said.mock.calls.length; };
      frame();
      expect(frame(), `second frozen frame, switch ${on}`).toBe(on ? 0 : 1);
      view.viewer.x = CX + 5;
      expect(frame()).toBe(1);
      expect(said.mock.calls[0][1]).toBe(true);
    }
  });
});

describe('the held clock of a frozen persistent emitter', () => {
  it('every particle type, emitter type and freeze scenario of the kinematics golden gives the same numbers with the switch on', () => {
    const update = ParticleSystem.prototype.update;
    let log: number[] = [];
    let froze = 0;
    vi.spyOn(ParticleSystem.prototype, 'update').mockImplementation(function (this: ParticleSystem, dt: number) {
      update.call(this, dt);
      if (this.isDegradedOut) froze++;
      log.push(this.activeCount, this.totalEmittedCount, this.numParticles, Number(this.isStopped), Number(this.isDone));
      const q = { x: 0, y: 0, z: 0, w: 1 };
      for (let i = 0; i < this.activeCount; i++) { const p = this.positionAt(i); this.orientationAt(i, q); log.push(p.x, p.y, p.z, this.scaleAt(i), this.alphaAt(i), q.x, q.y, q.z, q.w); }
    });
    for (const c of syntheticEmitters()) {
      for (const sc of SCENARIOS) {
        // Off the golden's own step: at dt = 0.1 an age lands exactly on a lifespan and the last bit of the sum decides the kill, which is the one rounding difference allowed.
        const jittered = { ...sc, dt: sc.dt * 1.00371 };
        const runs = [false, true].map((on) => { setEffectsFrozenCheapOverride(on); log = []; runRenderer(c.name, c.info, jittered); return log; });
        const [off, on] = runs, at = `${c.name}/${sc.name}`;
        expect(on.length, at).toBe(off.length);
        for (let i = 0; i < off.length; i++) if (!(Math.abs(off[i] - on[i]) < 1e-3)) expect.fail(`${at}, value ${i}: ${off[i]} against ${on[i]}`);
      }
    }
    expect(froze).toBeGreaterThan(1000);
  }, 60_000);
});

describe('a finished emitter retail never calls done is reaped', () => {
  const BOUNDED = info({ totalParticles: 6, birthrate: 0.05, lifespan: 0.3, lifespanRand: 0, initialParticles: 1, maxParticles: 8 });
  const far = { viewer: { x: CX + 400, y: CY, z: CZ } };

  function record(): ObjectRecord {
    const r = new ObjectRecord();
    r.pos[0] = CX; r.pos[1] = CY; r.pos[2] = CZ; r.quat[3] = 1; r.geometry = true;
    return r;
  }

  function player() {
    const effects = new SpellEffects();
    effects.setParticleView(far);
    const spawn = vi.spyOn(effects, 'spawnParticleEffect');
    const p = new PhysicsScriptPlayer({
      spellEffects: effects,
      soundPlayer: { playPositionalSound: vi.fn(async () => { /* none */ }) } as never,
      loadEmitterInfo: () => BOUNDED,
      resolveEmitterSprite: () => ({ gfx }),
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    });
    const sets = (p as unknown as { objectSystems: Map<ObjectRecord, Set<ParticleSystem>> }).objectSystems;
    return { p, effects, spawn, sets };
  }

  const hook = (type: number, emitterId: number) => ({ hookType: type, direction: 0, emitterInfoId: 0x32000001, partIndex: 0xFFFFFFFF, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId }) as never;
  const run = (effects: SpellEffects, n = 20): void => { for (let i = 0; i < n; i++) effects.update(0.1); };

  it('leaves every pass and releases its copy, while isDone, numParticles and a blocking create answer as before', () => {
    for (const on of [false, true]) {
      setEffectsFrozenCheapOverride(on);
      const { p, effects, spawn } = player();
      const owner = record();
      p.executeHook(hook(AnimationHookType.CreateBlockingParticle, 7), owner as never);
      const sys = p.emittersFor(owner).get(7)!;
      const destroyed = vi.fn(() => true);
      const manager = { adopt: () => 1, setAdoptedDrawn: () => true, destroy: destroyed };
      const adopter = new WorldParticleAdopter(effects);
      adopter.frame(manager);
      run(effects);
      adopter.frame(manager);
      expect([sys.isStopped, sys.activeCount, sys.numParticles > 0, sys.isDone]).toEqual([true, 0, true, false]);
      expect(sys.isReaped).toBe(on);
      expect(effects.activeCount).toBe(on ? 0 : 1);
      expect(adopter.adoptedCount).toBe(on ? 0 : 1);
      expect(destroyed).toHaveBeenCalledTimes(on ? 1 : 0);
      expect((sys as unknown as { sim: { positions: Float32Array } }).sim.positions.length).toBe(on ? 0 : BOUNDED.maxParticles * 3);
      p.executeHook(hook(AnimationHookType.CreateBlockingParticle, 7), owner as never);
      expect(spawn).toHaveBeenCalledTimes(1); // blocked, reaped or not
      // The owner's record goes back to the pool: the emitter is done, as one still walked would have found on its next update.
      owner.reset();
      owner.geometry = true; owner.quat[3] = 1;
      effects.update(0.1);
      expect(sys.isDone).toBe(true);
      p.executeHook(hook(AnimationHookType.CreateBlockingParticle, 7), owner as never);
      expect(spawn).toHaveBeenCalledTimes(2);
    }
  });

  it('a long-lived owner receiving thousands of effects keeps a bounded set, and stopForAnchor still ends them all', () => {
    setEffectsFrozenCheapOverride(true);
    const { p, effects, spawn, sets } = player();
    const owner = record();
    let most = 0;
    for (let i = 0; i < 3000; i++) {
      p.executeHook(hook(AnimationHookType.CreateParticle, i % 50 === 0 ? 1 + ((i / 50) % 5) : 0), owner as never);
      effects.update(0.4);
      most = Math.max(most, sets.get(owner)!.size, effects.activeCount);
    }
    expect(spawn).toHaveBeenCalledTimes(3000);
    expect(most).toBeLessThan(20);
    expect(p.emittersFor(owner).size).toBeLessThanOrEqual(5);
    p.stopForAnchor(owner);
    expect(sets.has(owner)).toBe(false);
    expect(p.emittersFor(owner).size).toBe(0);
  }, 60_000);

  it('a part emitter gives its part-frame claim back when it is reaped, once', () => {
    setEffectsFrozenCheapOverride(true);
    const effects = new SpellEffects();
    effects.setParticleView(far);
    const owner = record();
    const sys = effects.spawnParticleEffect(BOUNDED, { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(owner, { x: 0, y: 0, z: 0 }, 1) });
    expect(owner.wantPartFrames).toBe(1);
    run(effects);
    expect(sys.isReaped).toBe(true);
    expect(owner.wantPartFrames).toBe(0);
    owner.wantPartFrames = 1; // another emitter's claim
    expect(sys.isDisposed).toBe(false);
    effects.removeParticleSystem(sys);
    expect(sys.isDisposed).toBe(true);
    expect(owner.wantPartFrames).toBe(1);
  });

  it('a finished emitter that rides a node frame stays walked: its parent can only be asked by walking it', () => {
    setEffectsFrozenCheapOverride(true);
    const effects = new SpellEffects();
    effects.setParticleView(far);
    const node: ParticleFrameSource = { offset: { x: 0, y: 0, z: 0 }, getFrame(p, q) { p.x = CX; p.y = CY; p.z = CZ; q.x = q.y = q.z = 0; q.w = 1; return true; } };
    const sys = effects.spawnParticleEffect(BOUNDED, { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: node });
    run(effects);
    expect([sys.parentKind, sys.isStopped, sys.activeCount, sys.isDone]).toEqual(['node', true, 0, false]);
    expect(sys.isReaped).toBe(false);
    expect(effects.activeCount).toBe(1);
  });

  it('keeps the list order when some leave from the middle (acgl2 adopts in list order)', () => {
    setEffectsFrozenCheapOverride(true);
    const effects = new SpellEffects();
    effects.setParticleView(far);
    const owner = record();
    const made = [0, 1, 2, 3, 4, 5].map((i) => effects.spawnParticleEffect(i % 2 === 0 ? info() : BOUNDED, { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(owner, { x: 0, y: 0, z: 0 }, -1) }));
    run(effects);
    const left: ParticleSystem[] = [];
    effects.forEachSystem((s) => left.push(s));
    expect(left.length).toBe(3);
    expect(left.every((s, i) => s === made[i * 2])).toBe(true);
  });
});

describe('the frozen path allocates nothing', () => {
  it('SpellEffects.update, the unreached gate and the adopter over frozen emitters', () => {
    setEffectsFrozenCheapOverride(true);
    setParticleViewFreezeOverride(true);
    setUnreachedEmittersOverride(true);
    const effects = new SpellEffects();
    const frustum = new Float64Array(24), range = { min: 0, max: 60 };
    planesInto(frustum, CX, CY + 3, CZ, 0);
    effects.setParticleView({ viewer: { x: CX, y: CY + 3, z: CZ }, anchor: new Float64Array([CX, CY, CZ]), frustum, blockZRange: () => range });
    for (let i = 0; i < 64; i++) {
      const r = new ObjectRecord();
      r.pos[0] = CX + (i % 2 === 0 ? -40 - i : 200 + i); r.pos[1] = CY; r.pos[2] = CZ; r.quat[3] = 1;
      r.setPartFrame(1, 0, 1.2, 0, 0, 0, 0, 1);
      effects.spawnParticleEffect(info(), { x: 0, y: 0, z: 0 }, undefined, { gfx }, { frameSource: makeRecordEmitterFrameSource(r, { x: 0, y: 0, z: 0.5 }, i % 3 === 0 ? 1 : -1) });
    }
    const manager = { adopt: () => 1, setAdoptedDrawn: () => true, destroy: () => true };
    const adopter = new WorldParticleAdopter(effects);
    const unreached = new UnreachedEmitters({ emitters: () => effects, floodCells: () => null, cellDrawn: () => undefined, playerCell: () => 0 });
    const frame = (): void => { effects.update(0.016); unreached.beforeDraw(null as never, false); adopter.frame(manager); unreached.afterDraw(); };
    frame();
    let frozen = 0;
    effects.forEachSystem((s) => { if (s.isDegradedOut) frozen++; });
    expect(frozen).toBe(64);
    const control = positiveControl({ frames: 500 });
    expect(control.bytesPerFrame).toBeGreaterThan(100);
    const got = allocPerFrame(frame, { frames: 500 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
  }, 60_000);
});

describe('/perfview record', () => {
  it('says whether the switch was on: reaped emitters leave its counts', () => {
    for (const on of [true, false]) {
      setEffectsFrozenCheapOverride(on);
      expect(pageSwitches().effectsfrozen).toBe(on);
    }
  });
});
