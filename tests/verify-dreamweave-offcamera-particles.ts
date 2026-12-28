/**
 * Off-camera particles (`?offcameraparticles=`, packages/renderer/src/dreamweave/perf/offCameraParticles.ts): an emitter that cannot be in view is not worked out, and nothing
 * drawn changes.
 *   - the picture: two worlds from one random stream, switch off and on, over a turning camera: the same draw records and the same instance data, frame by frame;
 *   - the bound: over every particle type it holds every particle's mesh, whatever the parent does;
 *   - the kill scan's early return kills the same particles on the same step as a scan every step;
 *   - who else reads a particle's place gets it fresh; a frame nothing draws leaves nothing behind; no allocation added to a frame.
 * NOT COVERED: the real frustum of a live frame (a live run recomputed 112,384 skipped emitters and found none with a particle in view, 2026-12-28).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { ParticleEmitterSim } from '@ac/world-geom/particleKinematics.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import type { ParticleSystem } from '../packages/renderer/src/effects/ParticleSystem.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { offCameraParticlesOn, setOffCameraParticlesOverride } from '../packages/renderer/src/dreamweave/perf/offCameraParticles.js';
import { pageSwitches } from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { Particles, particleHostOf, INSTANCE_FLOATS, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, type ModelLib } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, makeRec, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const HW = 0x01000777, CX = 9600, CY = 10, CZ = 9600;
const seeded = (seed: number): (() => number) => { let s = seed; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };
/** The stream Math.random draws from while a world runs: each world has its own, so two worlds make the same particles. */
let stream: () => number = () => 0.5;
const random = (rng: () => number): void => { stream = rng; vi.spyOn(Math, 'random').mockImplementation(() => stream()); };
afterEach(() => { vi.restoreAllMocks(); setOffCameraParticlesOverride(null); });

function randomInfo(r: () => number, i: number, over: Partial<Record<string, unknown>> = {}): ParticleEmitterInfo {
  const v = (k: number) => ({ x: (r() * 2 - 1) * k, y: (r() * 2 - 1) * k, z: (r() * 2 - 1) * k });
  const kind = i % 5; // persistent, by count, by time, per metre, persistent
  return {
    id: 0x32000000 + i, emitterType: kind === 3 ? 2 : 1, particleType: i % 14, birthrate: kind === 3 ? 0.3 : 0.03 + r() * 0.3, maxParticles: 3 + Math.floor(r() * 20),
    initialParticles: Math.floor(r() * 6), totalParticles: kind === 1 ? 12 : 0, totalSeconds: kind === 2 ? 2.5 : 0, lifespan: 0.2 + r() * 2.5, lifespanRand: r() * 0.4,
    offsetDir: v(1), minOffset: 0, maxOffset: r() * 1.5, a: v(3), minA: 0.2, maxA: 1.8, b: v(3), minB: 0.2, maxB: 1.8, c: v(2), minC: 0.2, maxC: 1.6,
    startScale: 0.3 + r() * 2, finalScale: 0.3 + r() * 3, scaleRand: 0.3, startTrans: r() * 0.4, finalTrans: r(), transRand: 0.1, isParentLocal: i % 3 === 0 ? 1 : 0,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

const EMITTERS = 280, OWNERS = 60;
/** A detail chain: two meshes and nothing past 30 m, one billboard mode of each kind on the way, a sort centre off the origin. */
const LODS = [[8, 1], [14, 2], [30, 3], [1e9, 1]].map(([to, degradeMode], k, all) => ({ gfxObjId: k + 1, degradeMode, minDist: k ? all[k - 1][0] : 0, idealDist: to, maxDist: to }));
interface WorldOptions { emitters?: number; owners?: number; levels?: boolean; info?: Partial<Record<string, unknown>> }
function world(pipe: number, { emitters = EMITTERS, owners: ownerCount = OWNERS, levels = false, info = {} }: WorldOptions = {}) {
  const r = rig();
  const near = addMesh(r, [pipe]);
  const chain = levels ? addChain(r, [near, addMesh(r, [pipe]), near, -1], LODS) : addChain(r, [near], null);
  if (levels) r.chains[chain].sortZ = 0.5;
  const rec = makeRec(HW, [chain]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const effects = new SpellEffects();
  const adopter = new WorldParticleAdopter(effects);
  const rng = seeded(7), kinds = seeded(99);
  const owners = Array.from({ length: ownerCount }, (_, k) => {
    const o = new ObjectRecord(), a = k * 2.4, d = 2 + (k % 20) * 2;
    o.pos[0] = CX + Math.cos(a) * d; o.pos[1] = CY; o.pos[2] = CZ + Math.sin(a) * d; o.quat[3] = 1;
    return o;
  });
  random(rng);
  const systems: ParticleSystem[] = [];
  for (let i = 0; i < emitters; i++) systems.push(effects.spawnParticleEffect(randomInfo(kinds, i, info), { x: 0, y: 0, z: 0 }, undefined, { gfx: fallbackParticleGfx(1) }, { frameSource: makeRecordEmitterFrameSource(owners[i % ownerCount], { x: 0.2, y: 0.1, z: 0.5 }, -1) }));
  // 60 degrees by 45 from (CX, CY + 2, CZ), looking along (sin yaw, 0, cos yaw).
  const cam = new Float64Array([CX, CY + 2, CZ]), f = 1 / Math.tan(Math.PI / 8), n = 0.1, far = 500;
  const proj = new Float64Array([f / 1.4, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + n) / (n - far), -1, 0, 0, 2 * far * n / (n - far), 0]);
  const view = new Float64Array(16);
  const blind = { cameraPos: cam, degMul: 0, particleDistance2dSq: levels ? 400 : 16, degradeDistance: 0 }, input = { ...blind, view, proj };
  const step = (k: number, draw = true, seen = true): void => {
    stream = rng;
    for (let j = 0; j < ownerCount; j += 2) {
      const o = owners[j], h = k * 0.02 + j;
      o.pos[0] += Math.sin(k * 0.05 + j) * 0.2; o.pos[2] += Math.cos(k * 0.07 + j) * 0.2; o.quat[1] = Math.sin(h); o.quat[3] = Math.cos(h);
    }
    effects.update(1 / 60);
    if (!draw) return;
    adopter.frame(particles);
    const yaw = k * 0.045, fx = Math.sin(yaw), fz = Math.cos(yaw), rx = -fz, rz = fx; // right = forward x up; the third row is -forward
    view[0] = rx; view[2] = -fx; view[5] = 1; view[8] = rz; view[10] = -fz; view[15] = 1;
    view[12] = -(rx * cam[0] + rz * cam[2]); view[13] = -cam[1]; view[14] = fx * cam[0] + fz * cam[2];
    particles.beginFrame(seen ? input : blind);
  };
  const picture = (): { records: unknown[]; data: number[] } => {
    const records: unknown[] = [];
    let used = 0;
    for (const p of [0, 1] as const) for (let q = 0; q < particles.recordCount(p); q++) { const x = particles.recordInfo(p, q); records.push(x); used += x.instCount; }
    return { records, data: Array.from(particles.instanceData.subarray(0, used * INSTANCE_FLOATS)) };
  };
  return { step, picture, particles, systems, effects, owners };
}

describe('the picture does not change', () => {
  it.each([
    ['order dependent blend', PIPE_MESH_ALPHA, false], ['additive blend', PIPE_MESH_ADD_ONE, false], ['detail levels, billboards and a sort centre', PIPE_MESH_ALPHA, true],
  ])('%s: the same records and instances over a turning camera, with the switch flipped on the way', (_name, pipe, levels) => {
    const main = world(pipe, { levels }), lazy = world(pipe, { levels });
    const flips = seeded(5);
    let equal = 0, fewer = 0, on = true, big = 0;
    for (let k = 0; k < 420; k++) {
      setOffCameraParticlesOverride(false);
      const drawn = !(k >= 200 && k < 215); // a stretch acgl2 does not draw
      main.step(k, drawn);
      if (flips() < 0.05) on = !on;
      setOffCameraParticlesOverride(on);
      lazy.step(k, drawn);
      if (!drawn) continue;
      const a = main.picture(), b = lazy.picture();
      if (a.records.length > 20) big++;
      if (b.records.length === a.records.length) { equal++; expect(b.records, `frame ${k}`).toEqual(a.records); expect(b.data, `frame ${k}`).toEqual(a.data); } else {
        // The old sphere (round the particles' box) can touch the view while no particle does; the new one may then leave the emitter out. Never the other way round.
        expect(b.records.length, `frame ${k}`).toBeLessThan(a.records.length);
        fewer += a.records.length - b.records.length;
      }
    }
    expect(big).toBeGreaterThan(300);
    expect(equal).toBeGreaterThanOrEqual(400);
    expect(fewer).toBeLessThanOrEqual(5);
  });

  it('an emitter just outside the view whose mesh reaches in is drawn, from the first frame of its model', () => {
    // One still particle on its owner, 10 m out, every quarter degree across the right edge of the view (30 degrees). A fresh world each time: nothing has measured the mesh yet.
    let edge = 0, out = 0;
    for (let deg = 26; deg < 46; deg += 0.25) {
      const drawn = [false, true].map((on) => {
        setOffCameraParticlesOverride(on);
        const w = world(PIPE_MESH_ALPHA, { emitters: 1, owners: 1, info: { particleType: 1, isParentLocal: 1, initialParticles: 1, maxParticles: 1, maxOffset: 0, lifespan: 9, startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0 } });
        const o = w.owners[0], a = deg * Math.PI / 180;
        o.pos[0] = CX - Math.sin(a) * 10; o.pos[1] = CY + 1.5; o.pos[2] = CZ + Math.cos(a) * 10;
        w.step(0);
        return w.picture();
      });
      expect(drawn[1], `${deg} degrees`).toEqual(drawn[0]);
      if (drawn[0].records.length === 0) out++; else if (deg > 31.5) edge++;
    }
    expect(edge).toBeGreaterThan(3);
    expect(out).toBeGreaterThan(3);
  });

  it('a frame with no known view draws every emitter, up to date', () => {
    const main = world(PIPE_MESH_ALPHA), lazy = world(PIPE_MESH_ALPHA);
    for (let k = 0; k < 40; k++) {
      setOffCameraParticlesOverride(false); main.step(k, true, k % 4 !== 3);
      setOffCameraParticlesOverride(true); lazy.step(k, true, k % 4 !== 3);
      if (k % 4 === 3) { const a = main.picture(); expect(a.records.length).toBeGreaterThan(100); expect(lazy.picture(), `frame ${k}`).toEqual(a); }
    }
  });

  it('most emitters off camera are not worked out, and each one worked out is worked out once a frame', () => {
    const w = world(PIPE_MESH_ALPHA);
    const spy = vi.spyOn(ParticleEmitterSim.prototype, 'updateOutputs');
    const per = (on: boolean): number => { setOffCameraParticlesOverride(on); spy.mockClear(); for (let k = 0; k < 140; k++) w.step(k); return spy.mock.calls.length / 140; };
    const off = per(false), lazy = per(true);
    expect(off).toBeGreaterThan(150);
    expect(lazy).toBeLessThan(off * 0.45);
    expect(lazy).toBeGreaterThan(5);
  });
});

describe('the bound', () => {
  it('holds every particle of every type, whatever the parent does', () => {
    const r = seeded(3), out = new Float64Array(4), reach = Float64Array.of(0.7);
    let checked = 0;
    const loosest: number[] = [];
    for (let type = 0; type < 14; type++) for (let v = 0; v < 24; v++) {
      const sim = new ParticleEmitterSim(randomInfo(r, v, { particleType: type, isParentLocal: v % 2 }), r, { x: 0.3, y: -0.2, z: 1.1 });
      let x = CX, z = CZ, tight = Infinity;
      for (let k = 0; k < 260; k++) {
        x += Math.sin(k * 0.05 + v) * 0.25; z += Math.cos(k * 0.09) * 0.25;
        sim.setFrameOrigin(x % 192, CY, z % 192); sim.setFrameCell(Math.floor(x / 192) * 192, 0, Math.floor(z / 192) * 192);
        const h = k * 0.03 * (v % 3); sim.setFrameQuat(Math.sin(h) * 0.6, Math.sin(h) * 0.8, 0, Math.cos(h));
        if (k === 0) sim.burst();
        sim.advance(1 / 30);
        if (k % 50 < 40) { sim.stepActive(); sim.updateOutputs(); } else { sim.stepDegradedOut(1 / 30); continue; }
        if (sim.particles.length === 0) continue;
        sim.boundInto(out, reach);
        let far = 0;
        for (let i = 0; i < sim.particles.length; i++) {
          const d = Math.hypot(sim.positions[i * 3] - out[0], sim.positions[i * 3 + 1] - out[1], sim.positions[i * 3 + 2] - out[2]) + sim.scales[i] * reach[0];
          if (d > far) far = d;
          checked++;
        }
        if (far > out[3]) throw new Error(`type ${type} variant ${v} step ${k}: a particle reaches ${far}, the bound is ${out[3]}`);
        tight = Math.min(tight, out[3] / far);
      }
      loosest.push(tight);
    }
    expect(checked).toBeGreaterThan(100_000);
    // Not vacuous: at its tightest the bound is close to what the particles really fill, for the typical emitter.
    loosest.sort((a, b) => a - b);
    expect(loosest[Math.floor(loosest.length / 2)]).toBeLessThan(2);
  });
});

describe('the bound of a trail', () => {
  it('lets go of the places its dead particles were born at', () => {
    const r = seeded(12), out = new Float64Array(4);
    const sim = new ParticleEmitterSim(randomInfo(r, 0, { particleType: 1, isParentLocal: 0, lifespan: 1, lifespanRand: 0, maxOffset: 0, birthrate: 0.05, maxParticles: 20 }), r, { x: 0, y: 0, z: 0 });
    sim.setFrameOrigin(0, 0, 0); sim.burst();
    for (let k = 0; k < 1800; k++) { sim.setFrameOrigin(k * 0.2, 0, 0); sim.advance(1 / 30); sim.stepActive(); } // a minute at 6 m/s: 360 m, a live trail of 6 m
    sim.boundInto(out, [1]);
    expect(sim.particles.length).toBeGreaterThan(10);
    expect(out[3]).toBeGreaterThan(3);
    expect(out[3]).toBeLessThan(16);
  });
});

describe('the kill scan', () => {
  it('returns early only when nothing can die: the same particles as a scan every step, through frozen stretches', () => {
    let skipped = 0, kills = 0;
    for (let v = 0; v < 60; v++) {
      const make = (): ParticleEmitterSim => new ParticleEmitterSim(randomInfo(seeded(v + 1), v), seeded(v + 77), { x: 0, y: 0, z: 0 });
      const quick = make(), full = make();
      for (const s of [quick, full]) { s.setFrameOrigin(5, 5, 5); s.burst(); }
      for (let k = 0; k < 400; k++) {
        const dt = [1 / 60, 0.1, 0.2, 0.004][k % 4], mode = Math.floor(k / 40) % 3;
        if (k === 330) { quick.stop(); full.stop(); }
        (full as unknown as { nextExpiry: number }).nextExpiry = -Infinity;
        const before = quick.particles.length;
        for (const s of [quick, full]) {
          s.setFrameOrigin(5 + k * 0.1, 5, 5);
          if (mode === 2 && s.isPersistent) { s.holdFrozen(dt); continue; }
          s.advance(dt);
          if (mode === 1) s.stepDegradedOut(dt); else s.stepActive();
        }
        if (quick.elapsedTime < (quick as unknown as { nextExpiry: number }).nextExpiry) skipped++;
        kills += Math.max(0, before - quick.particles.length);
        expect(quick.particles.map((p) => [p.birth, p.lifespan])).toEqual(full.particles.map((p) => [p.birth, p.lifespan]));
        expect(quick.isDone).toBe(full.isDone);
      }
    }
    expect(kills).toBeGreaterThan(200);
    expect(skipped).toBeGreaterThan(1000);
  });
});

describe('everything else that reads a particle', () => {
  it('positionAt and its siblings are fresh for an emitter nobody laid out', () => {
    const main = world(PIPE_MESH_ALPHA), lazy = world(PIPE_MESH_ALPHA);
    for (let k = 0; k < 30; k++) { setOffCameraParticlesOverride(false); main.step(k, false); setOffCameraParticlesOverride(true); lazy.step(k, false); }
    let read = 0;
    for (let i = 0; i < EMITTERS; i++) {
      const a = main.systems[i], b = lazy.systems[i];
      expect(b.activeCount).toBe(a.activeCount);
      for (let j = 0; j < a.activeCount; j++) { read++; expect([b.alphaAt(j), b.scaleAt(j), b.positionAt(j), b.orientationAt(j)]).toEqual([a.alphaAt(j), a.scaleAt(j), a.positionAt(j), a.orientationAt(j)]); }
    }
    expect(read).toBeGreaterThan(300);
  });

  it('an emitter acgl2 does not adopt is worked out at once', () => {
    setOffCameraParticlesOverride(true);
    const effects = new SpellEffects();
    random(seeded(2));
    effects.spawnParticleEffect(randomInfo(seeded(4), 0), { x: 0, y: 0, z: 0 });
    const spy = vi.spyOn(ParticleEmitterSim.prototype, 'updateOutputs');
    effects.update(0.05);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('the recorder says how the switch stood', () => {
    for (const on of [true, false]) { setOffCameraParticlesOverride(on); expect(pageSwitches().offcameraparticles).toBe(on); expect(offCameraParticlesOn()).toBe(on); }
  });
});

describe('cost', () => {
  it('the switch adds no allocation to a frame', () => {
    const w = world(PIPE_MESH_ADD_ONE, { emitters: 42, owners: 14 });
    vi.restoreAllMocks(); // the spy would allocate
    setOffCameraParticlesOverride(true);
    let k = 0;
    expect(positiveControl({ frames: 300 }).bytesPerFrame).toBeGreaterThan(100);
    const frame = (): void => { w.step(k++); }, probe = { frames: 300, warmup: 5000, warmupCap: 20_000 };
    const on = allocPerFrame(frame, probe);
    setOffCameraParticlesOverride(false);
    const off = allocPerFrame(frame, probe);
    expect(on.bytesPerFrame, `${describeAlloc(on)} against off: ${describeAlloc(off)}`).toBeLessThan(off.bytesPerFrame + 8);
  }, 60_000);
});
