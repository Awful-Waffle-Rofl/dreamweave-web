/**
 * Particle records on the card, in the game (`?gpuparticles=`, packages/renderer/src/dreamweave/perf/gpuParticles.ts; acgl2 `particleRecords`), on the fake context:
 *   - two worlds from one random stream, switch off and on, over a turning camera: the same emitters drawn in the same order with the same pipeline, mesh and sort key,
 *     and `evaluateRecord` on the words the fake context RECEIVED gives the other world's instance data;
 *   - the emitters changing path (the live switch, a full store, frames nothing draws, a lost context);
 *   - the lifecycle rows of the design (hidden, stopped, reaped, parent gone, off view and back, a camera jump, viewport and sky layers);
 *   - the wiring: one flush a frame before the frame's target is bound, and with the switch off not one GL call more.
 * What the programs compute on a real driver is tools/acgl2-gl-smoke.ts's parity scenario.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import type { ParticleSystem } from '../packages/renderer/src/effects/ParticleSystem.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { setOffCameraParticlesOverride } from '../packages/renderer/src/dreamweave/perf/offCameraParticles.js';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';
import { GPU_PARTICLES_DREAMWEAVE_DEFAULT, gpuParticlesInit, gpuParticlesOn, gpuParticlesPage, gpuParticlesReport, setGpuParticlesOverride } from '../packages/renderer/src/dreamweave/perf/gpuParticles.js';
import { pageSwitches } from '../packages/renderer/src/dreamweave/perf/frameRecorder.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { Particles, particleHostOf, INSTANCE_FLOATS, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import * as G from '../packages/acgl2/src/particles/GpuRecords.js';
import { GpuStore, BIRTH_WORDS } from '../packages/acgl2/src/particles/GpuStore.js';
import { addChain, addMesh, frame as frameInput, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const CX = 9600, CY = 10, CZ = 9600;
const seeded = (seed: number): (() => number) => { let s = seed; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };
let stream: () => number = () => 0.5;
const random = (rng: () => number): void => { stream = rng; vi.spyOn(Math, 'random').mockImplementation(() => stream()); };
afterEach(() => { vi.restoreAllMocks(); setGpuParticlesOverride(null); setOffCameraParticlesOverride(null); });

/**
 * The models: additive (two batches), alpha (order dependent: never on records), opaque, additive with a detail chain that ends invisible, and three more such chains for
 * the anchored run: cut at 14 m; billboards cut at 70 m (past the 50 m where an emitter takes its land cell's distance); and cut at 17 m, between the level a particle
 * at the emitter's distance takes and the one its own, farther, distance would (the cap decides it, around the 20 m particle distance).
 */
const HW = [0x01000701, 0x01000702, 0x01000703, 0x01000704, 0x01000705, 0x01000706, 0x01000707];
const lods = (cuts: number[][]) => [...cuts, [1e9, 1]].map(([to, degradeMode], k, all) => ({ gfxObjId: k + 1, degradeMode, minDist: k ? all[k - 1][0] : 0, idealDist: to, maxDist: to }));
const LODS = lods([[12, 1], [25, 1]]);
const NEAR_CUT = 14, FAR_CUT = 70, CAP_CUT = 17;

function models(r: Rig): ModelLib {
  const add = addMesh(r, [PIPE_MESH_ADD_ONE, PIPE_MESH_ADD_ONE]), alpha = addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 2 }), opaque = addMesh(r, [PIPE_MESH_OPAQUE], { slotBase: 3 });
  const chains = [addChain(r, [add], null), addChain(r, [alpha], null), addChain(r, [opaque], null), addChain(r, [add, add, -1], LODS),
    addChain(r, [add, add, -1], lods([[8, 1], [NEAR_CUT, 1]])), addChain(r, [add, add, -1], lods([[60, 2], [FAR_CUT, 2]])),
    addChain(r, [add, add, -1], lods([[8, 1], [CAP_CUT, 1]]))];
  const recs = new Map(HW.map((id, k) => [id, makeRec(id, [chains[k]])]));
  return { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: (id: number) => recs.get(id) ?? null, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
}

function randomInfo(r: () => number, i: number, over: Partial<Record<string, unknown>> = {}): ParticleEmitterInfo {
  const v = (k: number) => ({ x: (r() * 2 - 1) * k, y: (r() * 2 - 1) * k, z: (r() * 2 - 1) * k });
  const kind = i % 5; // persistent, by count, by time, per metre, persistent
  return {
    id: 0x32000000 + i, emitterType: kind === 3 ? 2 : 1, particleType: i % 14, birthrate: kind === 3 ? 0.3 : 0.03 + r() * 0.3, maxParticles: 3 + Math.floor(r() * 20),
    initialParticles: Math.floor(r() * 6), totalParticles: kind === 1 ? 12 : 0, totalSeconds: kind === 2 ? 2.5 : 0, lifespan: 0.2 + r() * 2.5, lifespanRand: r() * 0.4,
    offsetDir: v(1), minOffset: 0, maxOffset: r() * 1.5, a: v(3), minA: 0.2, maxA: 1.8, b: v(3), minB: 0.2, maxB: 1.8, c: v(2), minC: 0.2, maxC: 1.6,
    startScale: 0.3 + r() * 2, finalScale: 0.3 + r() * 3, scaleRand: 0.3, startTrans: r() * 0.4, finalTrans: r(), transRand: 0.1, isParentLocal: i % 3 === 0 ? 1 : 0,
    hwGfxObjId: HW[(i >> 1) % 4], gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

/** The record and header textures as the fake context received them: each scatter draw's records, each header upload. */
class Card {
  records = new Uint32Array(131072 * G.RECORD_WORDS);
  head = new Uint32Array(0);
  births = 0;
  read(calls: Array<{ name: string; args: unknown[] }>): void {
    let pending: Uint32Array | null = null;
    for (const c of calls) {
      if (c.name === 'bufferSubData' && c.args[2] instanceof Uint32Array) pending = c.args[2];
      else if (c.name === 'drawArraysInstanced' && pending !== null) {
        const n = c.args[3] as number;
        for (let i = 0; i < n; i++) this.records.set(pending.subarray(i * BIRTH_WORDS + 1, (i + 1) * BIRTH_WORDS), pending[i * BIRTH_WORDS] * G.RECORD_WORDS);
        this.births += n;
        pending = null;
      } else if (c.name === 'texSubImage2D' && c.args[8] instanceof Uint32Array) this.head = c.args[8].slice();
    }
  }
  /** The instances a record draw of `n` under header `h` puts on screen, as rows of the attribute path's instance layout. */
  rows(h: number, n: number): number[][] {
    const rf = new Float32Array(this.records.buffer), hf = new Float32Array(this.head.buffer), out = new Float64Array(G.EV_WORDS), at = h * G.HEADER_WORDS;
    const base = this.head[at + G.HDR_BASE], rows: number[][] = [];
    for (let i = 0; i < n; i++) if (G.evaluateRecord(rf, this.records, (base + i) * G.RECORD_WORDS, hf, this.head, at, out)) rows.push(Array.from(out));
    return rows;
  }
}

interface Drawn { pipeline: number; bucket: number; slot: number; first: number; count: number; key: number; head: number; rows: number[][] }

const EMITTERS = 160, OWNERS = 40;
interface WorldOptions {
  emitters?: number; owners?: number; info?: Partial<Record<string, unknown>>;
  /** How far owner `k` starts from the camera (m). */
  out?: (k: number) => number;
  /** Fields of emitter `i`'s info, over `info`. */
  of?: (i: number) => Partial<Record<string, unknown>>;
}
function world({ records = false, emitters = EMITTERS, owners: ownerCount = OWNERS, info = {}, out = (k: number) => 2 + (k % 20) * 2, of = () => ({}) }: WorldOptions & { records?: boolean } = {}) {
  const r = rig(records ? { particleRecords: true } : {});
  const lib = models(r);
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const effects = new SpellEffects();
  const adopter = new WorldParticleAdopter(effects);
  const rng = seeded(7), kinds = seeded(99);
  const owners = Array.from({ length: ownerCount }, (_, k) => {
    const o = new ObjectRecord(), a = k * 2.4, d = out(k);
    o.pos[0] = CX + Math.cos(a) * d; o.pos[1] = CY; o.pos[2] = CZ + Math.sin(a) * d; o.quat[3] = 1;
    return o;
  });
  random(rng);
  const systems: ParticleSystem[] = [];
  for (let i = 0; i < emitters; i++) systems.push(effects.spawnParticleEffect(randomInfo(kinds, i, { ...info, ...of(i) }), { x: 0, y: 0, z: 0 }, undefined, { gfx: fallbackParticleGfx(1) }, { frameSource: makeRecordEmitterFrameSource(owners[i % ownerCount], { x: 0.2, y: 0.1, z: 0.5 }, -1) }));
  const cam = new Float64Array([CX, CY + 2, CZ]), f = 1 / Math.tan(Math.PI / 8), n = 0.1, far = 500;
  const proj = new Float64Array([f / 1.4, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + n) / (n - far), -1, 0, 0, 2 * far * n / (n - far), 0]);
  const view = new Float64Array(16);
  const input: { cameraPos: Float64Array; degMul: number; particleDistance2dSq: number; degradeDistance: number; view: Float64Array; proj: Float64Array; particleRecords: boolean; anchorChar?: Float64Array } = { cameraPos: cam, degMul: 0, particleDistance2dSq: 400, degradeDistance: 50, view, proj, particleRecords: true };
  const card = new Card();
  let mark = r.fake.log.length;
  let yaw = 0;
  const look = (to: number): void => {
    yaw = to;
    const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = -fz, rz = fx;
    view[0] = rx; view[2] = -fx; view[5] = 1; view[8] = rz; view[10] = -fz; view[15] = 1;
    view[12] = -(rx * cam[0] + rz * cam[2]); view[13] = -cam[1]; view[14] = fx * cam[0] + fz * cam[2];
  };
  const step = (k: number, draw = true): void => {
    stream = rng;
    for (let j = 0; j < ownerCount; j += 2) {
      const o = owners[j], h = k * 0.02 + j;
      o.pos[0] += Math.sin(k * 0.05 + j) * 0.2; o.pos[2] += Math.cos(k * 0.07 + j) * 0.2; o.quat[1] = Math.sin(h); o.quat[3] = Math.cos(h);
    }
    effects.update(1 / 60);
    if (!draw) return;
    adopter.frame(particles);
    look(k * 0.045);
    mark = r.fake.log.length;
    particles.beginFrame(input);
    particles.flushRecords();
    card.read(r.fake.since(mark));
    r.fake.log.length = 0; // the card has read it; the log would otherwise hold every frame's arrays
  };
  /** What this frame draws, in draw order: opaque records, then alpha records. */
  const picture = (): Drawn[][] => ([0, 1] as const).map((p) => {
    const list: Drawn[] = [];
    let used = 0;
    for (let q = 0; q < particles.recordCount(p); q++) {
      const x = particles.recordInfo(p, q), head = particles.recordHead(p, q);
      let rows: number[][];
      if (head === 0) rows = Array.from({ length: x.instCount }, (_, i) => Array.from(particles.instanceData.subarray((x.instFirst + i) * INSTANCE_FLOATS, (x.instFirst + i + 1) * INSTANCE_FLOATS)));
      else rows = card.rows(head - 1, x.instCount);
      used += rows.length;
      list.push({ pipeline: x.pipeline, bucket: x.bucket, slot: x.slot, first: x.first, count: x.count, key: p === 1 ? particles.alphaKeys[q] : 0, head, rows: rows.filter((row) => row[G.EV_ALPHA] > 0) });
    }
    return list;
  });
  /** Whether a camera-relative point is outside the view. */
  const outside = (row: number[]): boolean => {
    const x = row[0] + cam[0], y = row[1] + cam[1], z = row[2] + cam[2];
    const vx = view[0] * x + view[4] * y + view[8] * z + view[12], vy = view[1] * x + view[5] * y + view[9] * z + view[13], vz = view[2] * x + view[6] * y + view[10] * z + view[14];
    return -vz < 0.1 || Math.abs(vx * proj[0]) > -vz || Math.abs(vy * proj[5]) > -vz;
  };
  return { r, lib, particles, effects, adopter, systems, owners, step, picture, outside, card, input, cam, look };
}
type W = ReturnType<typeof world>;

const same = (a: number[], b: number[]): boolean => {
  if (Math.abs(a[0] - b[0]) > 0.003 || Math.abs(a[1] - b[1]) > 0.003 || Math.abs(a[2] - b[2]) > 0.003) return false;
  if (Math.abs(a[G.EV_SCALE] - b[G.EV_SCALE]) > 1e-4 || Math.abs(a[G.EV_ALPHA] - b[G.EV_ALPHA]) > 1e-4) return false;
  let dot = 0;
  for (let i = 0; i < 4; i++) dot += a[G.EV_QUAT + i] * b[G.EV_QUAT + i];
  return Math.abs(dot) > 1 - 1e-5;
};

interface Tally { records: number; cardRecords: number; rows: number; edge: number; extra: number }
/** `off` draws nothing `on` does not, in the same order; what `on` draws beyond it cannot be seen. */
function compare(off: W, on: W, k: number, t: Tally): void {
  const a = off.picture(), b = on.picture();
  for (let p = 0; p < 2; p++) {
    let j = 0;
    const unseen = (d: Drawn): void => {
      expect(d.head, `frame ${k} pass ${p}: an attribute record the other world has not`).not.toBe(0);
      for (const row of d.rows) if (!on.outside(row)) throw new Error(`frame ${k} pass ${p}: an extra record draws a particle in view`);
      t.extra++;
    };
    for (const d of a[p]) {
      const match = (e: Drawn): boolean => e.pipeline === d.pipeline && e.bucket === d.bucket && e.slot === d.slot && e.first === d.first && e.count === d.count && e.key === d.key
        && Math.abs(e.rows.length - d.rows.length) <= 1 && (d.rows.length === 0 || e.rows.some((row) => same(row, d.rows[0])));
      while (j < b[p].length && !match(b[p][j])) unseen(b[p][j++]);
      expect(j, `frame ${k} pass ${p}: a record is missing or out of order (key ${d.key})`).toBeLessThan(b[p].length);
      const e = b[p][j++];
      t.records++; t.rows += d.rows.length;
      if (e.head === 0) { expect(e.rows, `frame ${k} pass ${p}`).toEqual(d.rows); continue; }
      t.cardRecords++;
      const left = e.rows.slice();
      for (const row of d.rows) { const at = left.findIndex((x) => same(x, row)); if (at < 0) t.edge++; else left.splice(at, 1); }
      t.edge += left.length;
    }
    while (j < b[p].length) unseen(b[p][j++]);
  }
}
const tally = (): Tally => ({ records: 0, cardRecords: 0, rows: 0, edge: 0, extra: 0 });
function passes(t: Tally, said: string): void {
  expect(t.records, said).toBeGreaterThan(5000);
  expect(t.cardRecords, said).toBeGreaterThan(t.records * 0.1);
  expect(t.rows, said).toBeGreaterThan(20_000);
  expect(t.edge, `${said}: particles on one side only (at their last instant)`).toBeLessThan(t.rows * 0.001 + 1);
}

describe('the switch', () => {
  it('is on by default in DreamWeave alone, and `?gpuparticles=0` turns it off on a player build', () => {
    expect(GPU_PARTICLES_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave = true, urlOverrides = false): boolean =>
      perfSwitchOn('gpuparticles', { search, dreamWeave, urlOverrides, dreamWeaveDefault: GPU_PARTICLES_DREAMWEAVE_DEFAULT });
    expect([on(''), on('?gpuparticles=0'), on('?gpuparticles=off'), on('', false), on('?gpuparticles=1', false), on('?gpuparticles=1', false, true)]).toEqual([true, false, false, false, false, true]);
  });

  it('a DreamWeave page asks acgl2 for the store with nothing in its URL, and not with `?gpuparticles=0`', async () => {
    for (const [search, want] of [['', true], ['?gpuparticles=0', false]] as const) {
      vi.resetModules();
      vi.stubGlobal('location', { search });
      try {
        const ed = await import('../packages/renderer/src/dreamweave/edition.js');
        ed.setEdition({ edition: 'dreamweave', features: { automation: false } });
        const m = await import('../packages/renderer/src/dreamweave/perf/gpuParticles.js');
        expect([m.gpuParticlesPage(), m.gpuParticlesOn(), m.gpuParticlesInit()], search).toEqual([want, want, want ? { particleRecords: true } : {}]);
      } finally { vi.unstubAllGlobals(); vi.resetModules(); }
    }
  });

  it('the live override cannot build what the page did not', () => {
    for (const on of [true, false, null]) {
      setGpuParticlesOverride(on);
      expect([gpuParticlesPage(), gpuParticlesOn(), pageSwitches().gpuparticles]).toEqual([false, false, false]);
    }
    expect(gpuParticlesReport(null)).toMatchObject({ on: false, usable: false, reason: 'the page was opened with particle records off (?gpuparticles=0)', store: null, frame: null });
    const w = world({ records: true, emitters: 20 });
    for (let k = 0; k < 5; k++) w.step(k);
    expect(gpuParticlesReport(w.r.a)).toMatchObject({ usable: true, reason: '', store: { refused: 0 } });
  });

  it('a page opened with the switch asks acgl2 for the store, and the live override stands the frames down and back', async () => {
    vi.resetModules();
    vi.stubGlobal('location', { search: '?gpuparticles=1' });
    try {
      const m = await import('../packages/renderer/src/dreamweave/perf/gpuParticles.js');
      expect([m.gpuParticlesPage(), m.gpuParticlesInit(), m.gpuParticlesOn()]).toEqual([true, { particleRecords: true }, true]);
      m.setGpuParticlesOverride(false);
      expect([m.gpuParticlesOn(), m.gpuParticlesOverride(), m.gpuParticlesInit()]).toEqual([false, false, { particleRecords: true }]);
      m.setGpuParticlesOverride(null);
      expect(m.gpuParticlesOn()).toBe(true);
      expect(m.gpuParticlesReport({}).reason).toBe('no acgl2 instance');
    } finally { vi.unstubAllGlobals(); vi.resetModules(); }
    expect(gpuParticlesInit()).toEqual({});
  });

  it('without the option there is no store and no record program', () => {
    const r = rig();
    expect(r.a.particleStore).toBeNull();
    expect(r.fake.log.filter((c) => c.name === 'shaderSource' && String(c.args[1]).includes('u_particleRec'))).toEqual([]);
    const lookups = (x: Rig): unknown[] => x.fake.log.filter((c) => c.name === 'getUniformLocation' && String(c.args[1]).startsWith('u_particle'));
    expect(lookups(r)).toEqual([]);
    const built = rig({ particleRecords: true });
    expect(built.fake.log.some((c) => c.name === 'shaderSource' && String(c.args[1]).includes('u_particleRec'))).toBe(true);
    expect(lookups(built).length).toBeGreaterThan(0);
  });

  it('a context that fails the store gate keeps the attribute path', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => { /* the one line it prints */ });
    const r = rig({ particleRecords: true }, { maxCombinedUnits: 17 });
    expect([r.a.particleStore!.usable, gpuParticlesReport(r.a).usable]).toEqual([false, false]);
    expect(r.fake.log.filter((c) => c.name === 'shaderSource' && String(c.args[1]).includes('u_particleRec'))).toEqual([]);
    const p = new Particles(particleHostOf(r.a, models(r)), { getFileData: () => null });
    p.start(randomInfo(seeded(1), 0, { initialParticles: 3, hwGfxObjId: HW[0] }), { matrix: matrix(0, 0, -5) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    p.beginFrame({ cameraPos: new Float64Array(3), degMul: 0 });
    expect([p.recordHead(1, 0), p.instanceCount, p.stats.gpuEmitters]).toEqual([0, 3, 0]);
  });
});

describe('the picture does not change', () => {
  it.each([['outputs worked out by the owner', false], ['outputs left to the layout (`?offcameraparticles=`, on in DreamWeave)', true]])('%s: the same emitters in the same order with the same pipeline, mesh and sort key, and the same particles, over a turning camera', (_name, lazy) => {
    setOffCameraParticlesOverride(lazy);
    const off = world(), on = world({ records: true }), t = tally();
    for (let k = 0; k < 420; k++) { off.step(k); on.step(k); compare(off, on, k, t); }
    passes(t, 'plain');
    // The record path culls by the bound, the attribute path by the box round the particles: what only the record path draws is out of view (`compare` checks each one).
    if (!lazy) expect(t.extra).toBeGreaterThan(0);
    // who else reads a record emitter's particles gets them fresh (`ensureOutputs`)
    let read = 0;
    for (let i = 0; i < EMITTERS; i++) {
      const a = off.systems[i], b = on.systems[i];
      expect(b.activeCount).toBe(a.activeCount);
      for (let j = 0; j < a.activeCount; j++) { read++; expect([b.alphaAt(j), b.scaleAt(j), b.positionAt(j), b.orientationAt(j)]).toEqual([a.alphaAt(j), a.scaleAt(j), a.positionAt(j), a.orientationAt(j)]); }
    }
    expect(read).toBeGreaterThan(100);
    expect(on.particles.stats.gpuEmitters).toBeGreaterThan(5);
    expect(on.particles.stats.particles).toBe(off.particles.stats.particles);
    expect(on.particles.stats.emitters).toBe(off.particles.stats.emitters);
  });

  it.each([
    ['the live switch flipped, and frames nothing draws', (on: W, k: number, flips: () => number): boolean => {
      if (flips() < 0.08) on.input.particleRecords = !on.input.particleRecords;
      return !((k >= 100 && k < 108) || (k >= 300 && k < 303));
    }],
    ['a store too small for every emitter', (on: W, k: number): boolean => {
      if (k === 0) (on.r.a as unknown as { particleStore: GpuStore }).particleStore = new GpuStore(on.r.a.gl, on.r.a.cache, { slots: 64, maxSlots: 256 });
      return true;
    }],
    ['a store that grows', (on: W, k: number): boolean => {
      if (k === 0) (on.r.a as unknown as { particleStore: GpuStore }).particleStore = new GpuStore(on.r.a.gl, on.r.a.cache, { slots: 32 });
      return true;
    }],
    ['a lost context', (on: W, k: number): boolean => {
      if (k % 90 === 45) { on.particles.contextLost(); on.card.records.fill(0); on.card.head = new Uint32Array(0); }
      return true;
    }],
    ['the adopter releasing everything (a frame acgl2 does not draw)', (on: W, k: number): boolean => {
      if (k % 70 === 33) { on.adopter.release(); expect(on.r.a.particleStore!.stats.slotsInUse, 'every block freed').toBe(0); return false; }
      return true;
    }],
  ] as Array<[string, (on: W, k: number, flips: () => number) => boolean]>)('%s: no particle twice, none missing, none stale', (name, happen) => {
    setOffCameraParticlesOverride(true); // an emitter that falls back must work its outputs out
    const off = world(), on = world({ records: true }), t = tally(), flips = seeded(5);
    for (let k = 0; k < 420; k++) {
      const drawn = happen(on, k, flips);
      // the attribute world skips the same frames; after `release` both adopt again on the next drawn frame
      if (name.startsWith('the adopter') && !drawn) off.adopter.release();
      off.step(k, drawn); on.step(k, drawn);
      if (drawn && !on.input.particleRecords) expect(on.particles.stats.gpuEmitters, `frame ${k}: the switch is off`).toBe(0);
      if (drawn) compare(off, on, k, t);
    }
    passes(t, name);
    const store = on.r.a.particleStore!;
    if (name === 'a store too small for every emitter') { expect(store.stats.refused).toBeGreaterThan(100); expect(store.stats.capacity).toBe(256); }
    if (name === 'a store that grows') { expect(store.stats.grown).toBeGreaterThan(2); expect(store.stats.refused).toBe(0); }
    on.particles.dispose();
    expect(store.stats.slotsInUse).toBe(0);
  });
});

/** What the test reads of a `Particles`' own measurement: independent of what the record path writes into the header. */
interface Measured {
  slots: Array<{ gpu: { base: number } | null; model: { chain: number } }>;
  measure(s: unknown, e: unknown): void; emitterPositionOf(s: unknown, out: { x: number; y: number; z: number }): { x: number; y: number; z: number };
  mShared: number; mSharedDist: number; mCap: number; anchored: boolean; dview: { x: number; y: number; z: number };
}

describe('with a character anchor, as the game has one after login', () => {
  it.each([['outputs worked out by the owner', false], ['outputs left to the layout', true]])('%s: no particle missing, and every one more than today\'s path draws lies within FX_GAP_M past the plain cut', (_name, lazy) => {
    setOffCameraParticlesOverride(lazy);
    // thirty owners 6 to 30 m out (crossing the 14 m cut, and the 20 m particle distance with its band), ten from 56 to 82 m (land cell distance); billboards cut at 70 m
    // among both, so a shared point shows in what a particle faces
    const options: WorldOptions = { emitters: 160, owners: 40, out: (k) => (k < 30 ? 6 + (k % 15) * 1.7 : 56 + (k - 30) * 2.9), of: (i) => ({ hwGfxObjId: i % 8 === 7 ? HW[1] : i % 40 < 30 && i % 3 !== 0 ? HW[i % 3 === 1 ? 4 : 6] : HW[5] }) };
    const off = world(options), on = world({ ...options, records: true });
    for (const w of [off, on]) { w.input.anchorChar = new Float64Array([CX, CY, CZ + 4]); w.input.degradeDistance = 0; }
    const seen = { cellShared: 0, emitterShared: 0, heldCap: 0, cardRows: 0, cardRecords: 0, extra: 0, farthest: 0, missing: 0 };
    const at = { x: 0, y: 0, z: 0 };
    const cutOf = (s: Measured['slots'][number]): number => {
      const cut = [undefined, undefined, undefined, undefined, NEAR_CUT, FAR_CUT, CAP_CUT][s.model.chain];
      expect(cut, `chain ${s.model.chain}`).toBeDefined();
      return cut!;
    };
    for (let k = 0; k < 420; k++) {
      off.step(k); on.step(k);
      const m = on.particles as unknown as Measured;
      expect(m.anchored).toBe(true);
      const byBase = new Map(m.slots.filter((s) => s.gpu !== null && s.gpu.base >= 0).map((s) => [s.gpu!.base, s]));
      /** A record's rows today's path does not draw: how far past the plain cut each one lies, from the CPU's own distances. */
      const more = (d: Drawn, rows: number[][]): void => {
        if (rows.length === 0) return;
        expect(d.head, `frame ${k}: today's path draws less than itself`).not.toBe(0);
        const s = byBase.get(on.card.head[(d.head - 1) * G.HEADER_WORDS + G.HDR_BASE])!;
        m.measure(s, m.emitterPositionOf(s, at));
        const cut = cutOf(s);
        for (const row of rows) {
          const own = Math.hypot(row[0] + on.cam[0] - m.dview.x, row[1] + on.cam[1] - m.dview.y, row[2] + on.cam[2] - m.dview.z);
          const past = Math.min(m.mShared !== 0 ? m.mSharedDist : own, m.mCap) - cut * row[G.EV_SCALE];
          expect(past, `frame ${k}: metres past the plain cut`).toBeLessThanOrEqual(FX_GAP_M + 0.002);
          if (on.outside(row)) continue; // the bound is looser than the box: out of view it is no difference
          expect(past, `frame ${k}: today's path leaves out a particle inside the cut`).toBeGreaterThan(-0.002);
          seen.extra++;
          if (past > seen.farthest) seen.farthest = past;
        }
      };
      for (const s of m.slots) {
        if (s.gpu === null || s.gpu.base < 0) continue;
        m.measure(s, m.emitterPositionOf(s, at));
        if (m.mShared === 2) seen.cellShared++; else if (m.mShared === 1) seen.emitterShared++; else if (m.mCap < 1e9) seen.heldCap++;
      }
      const a = off.picture(), b = on.picture();
      for (let p = 0; p < 2; p++) {
        let j = 0;
        for (const d of a[p]) {
          const meta = (e: Drawn): boolean => e.pipeline === d.pipeline && e.bucket === d.bucket && e.slot === d.slot && e.first === d.first && e.count === d.count && e.key === d.key;
          /** The rows of `e` that are left over after `d`'s are taken from it, or null when one of `d`'s is not there. */
          const rest = (e: Drawn): number[][] | null => {
            const left = e.rows.slice();
            for (const row of d.rows) { const i = left.findIndex((x) => same(x, row)); if (i < 0) return null; left.splice(i, 1); }
            return left;
          };
          let found = j;
          while (found < b[p].length && !(meta(b[p][found]) && rest(b[p][found]) !== null)) found++;
          if (found === b[p].length) { seen.missing += d.rows.length; continue; }
          while (j < found) { more(b[p][j], b[p][j].rows); j++; }
          const e = b[p][j++];
          if (e.head !== 0) { seen.cardRecords++; seen.cardRows += d.rows.length; more(e, rest(e)!); }
        }
        while (j < b[p].length) { more(b[p][j], b[p][j].rows); j++; }
      }
      expect(seen.missing, `frame ${k}: particles today's path draws and the records do not`).toBe(0);
    }
    const said = JSON.stringify(seen);
    expect(seen.cardRows, said).toBeGreaterThan(10_000);
    expect(seen.cellShared, said).toBeGreaterThan(500);
    expect(seen.emitterShared, said).toBeGreaterThan(100);
    expect(seen.heldCap, `${said}: a cap on particles that take their own distance`).toBeGreaterThan(0);
    expect(seen.extra, `${said}: the cut is crossed`).toBeGreaterThan(100);
    expect(seen.farthest, said).toBeGreaterThan(1);
  });
});

/** A small world on a fixed camera looking down -z, for one lifecycle row at a time. */
function small(over: Record<string, unknown> = {}) {
  const r = rig({ particleRecords: true });
  const lib = models(r);
  const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const info = { ...(randomInfo(seeded(3), 0) as unknown as Record<string, unknown>), emitterType: 1, particleType: 1, birthrate: 0.1, maxParticles: 4, initialParticles: 4, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0, maxOffset: 0, scaleRand: 0, transRand: 0, startTrans: 0, finalTrans: 0, hwGfxObjId: HW[0], ...over } as unknown as ParticleEmitterInfo;
  const cam = new Float64Array(3), proj = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0]), view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const input = { cameraPos: cam, degMul: 0, view, proj, degradeDistance: 50 };
  const card = new Card();
  const stats = r.a.particleStore!.stats;
  const tick = (): { births: number; headers: number; calls: number } => {
    const from = r.fake.log.length, before = card.births;
    p.beginFrame(input);
    p.flushRecords();
    const calls = r.fake.since(from);
    card.read(calls);
    return { births: card.births - before, headers: calls.filter((c) => c.name === 'texSubImage2D').length, calls: calls.length };
  };
  const start = (z = -5): number => p.start(info, { matrix: matrix(0, 0, z) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(11), inLandCell: true });
  return { r, lib, p, info, input, cam, view, card, stats, tick, start };
}

describe('the lifecycle of a record emitter', () => {
  it('one record a surface batch, liveSlots instances, its own header; births once', () => {
    const s = small();
    s.start();
    const first = s.tick();
    expect(first).toMatchObject({ births: 4, headers: 1 });
    expect([s.p.recordCount(1), s.p.recordHead(1, 0), s.p.recordHead(1, 1), s.p.recordInfo(1, 0).instCount, s.p.recordInfo(1, 0).instFirst]).toEqual([2, 1, 1, 4, 0]);
    expect(s.p.stats).toMatchObject({ gpuEmitters: 1, gpuBirths: 4, gpuHoles: 0, instances: 4, particles: 4, records: 2 });
    expect(s.p.instanceCount).toBe(0);
    expect(s.tick()).toMatchObject({ births: 0, headers: 1 });
    expect(s.stats.slotsInUse).toBe(8);
  });

  it('a hidden emitter has no header and draws nothing, and keeps its block and records', () => {
    const s = small(), h = s.start();
    s.tick();
    // an adopted emitter's owner word
    (s.p as unknown as { byHandle: Map<number, { emitter: { drawn: boolean } }> }).byHandle.get(h)!.emitter.drawn = false;
    expect(s.tick()).toEqual({ births: 0, headers: 0, calls: 0 });
    expect([s.p.recordCount(1), s.stats.slotsInUse]).toEqual([0, 8]);
    (s.p as unknown as { byHandle: Map<number, { emitter: { drawn: boolean } }> }).byHandle.get(h)!.emitter.drawn = true;
    expect(s.tick()).toMatchObject({ births: 0, headers: 1 });
    expect(s.card.rows(0, 4)).toHaveLength(4);
  });

  it('a stopped emitter plays its particles out; destroyed, its block is free and the next one reads none of its records', () => {
    const s = small({ lifespan: 0.5 }), h = s.start();
    s.tick();
    s.p.stop(h);
    for (let i = 0; i < 3; i++) { s.p.step(0.1); expect(s.tick()).toMatchObject({ births: 0, headers: 1 }); }
    expect(s.card.rows(0, 4)).toHaveLength(4);
    s.p.step(0.3);
    s.p.step(0.3);
    expect([s.stats.slotsInUse, s.p.stats.emitters]).toEqual([0, 1]); // reaped by `step`
    expect(s.tick()).toEqual({ births: 0, headers: 0, calls: 0 });
  });

  it('destroy frees the block; the same slots go to the next emitter under a new generation', () => {
    const s = small(), h = s.start();
    s.tick();
    const gen = s.card.head[G.HDR_GEN];
    s.p.destroy(h);
    expect(s.stats.slotsInUse).toBe(0);
    s.start();
    expect(s.tick()).toMatchObject({ births: 4, headers: 1 });
    expect(s.card.head[G.HDR_GEN]).not.toBe(gen);
    expect(s.stats.slotsInUse).toBe(8);
  });

  it('a parent gone leaves no particle and no draw', () => {
    const s = small();
    const h = s.p.start(s.info, { matrix: matrix(0, 0, -5) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(2), inLandCell: true });
    s.tick();
    const sim = (s.p as unknown as { byHandle: Map<number, { emitter: { sim: { loseParent(): void; stepDegradedOut(dt: number): void } } }> }).byHandle.get(h)!.emitter.sim;
    sim.loseParent();
    sim.stepDegradedOut(0.1);
    expect(s.tick()).toEqual({ births: 0, headers: 0, calls: 0 });
    expect(s.p.recordCount(1)).toBe(0);
  });

  it('off view nothing is written; back in view only what is new goes to the card; a camera jump sends no particle again', () => {
    const s = small();
    s.start();
    s.tick();
    s.view[0] = -1; s.view[10] = -1; // turned round
    expect(s.tick()).toEqual({ births: 0, headers: 0, calls: 0 });
    expect([s.p.stats.culled, s.p.recordCount(1)]).toEqual([1, 0]);
    s.view[0] = 1; s.view[10] = 1;
    expect(s.tick()).toMatchObject({ births: 0, headers: 1 });
    s.cam[0] = 3; s.view[12] = -3;
    expect(s.tick()).toMatchObject({ births: 0, headers: 1 });
    expect(s.card.rows(0, 4)[0][0]).toBeCloseTo(-3, 4);
  });

  it('an emitter with no live particle draws nothing and is not written', () => {
    const s = small({ initialParticles: 0 });
    s.start();
    expect(s.tick()).toEqual({ births: 0, headers: 0, calls: 0 });
    expect([s.p.recordCount(1), s.stats.slotsInUse]).toEqual([0, 0]);
  });

  it('the holes a draw covers, and draws merging could save, are counted', () => {
    const s = small();
    s.start(-5); s.start(-6);
    s.tick();
    s.p.draw(1);
    expect(s.p.stats.gpuHoles).toBe(0);
    expect(s.p.stats.mergeableRuns).toBe(0); // two batches alternate: batch 0, batch 1, batch 0, batch 1
    const one = small({ hwGfxObjId: HW[2] });
    one.start(-5); one.start(-6);
    one.tick();
    one.p.draw(0);
    expect(one.p.stats.mergeableRuns).toBe(1);
  });

  it('viewport and sky layers never write the store and draw with u_draw.x = 0', () => {
    const s = small();
    const sky = s.p.createSkyLayer(2, 64);
    sky.start(s.info, { matrix: matrix(0, 0, -5) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false });
    const from = s.r.fake.log.length;
    sky.beginFrame(s.input);
    sky.flushRecords();
    expect([sky.stats.gpuEmitters, sky.stats.emitters, sky.recordHead(1, 0), sky.instanceCount, s.stats.slotsInUse]).toEqual([0, 1, 0, 4, 0]);
    expect(s.r.fake.since(from)).toEqual([]);
    const flat = s.p.createSkyLayer(1, 64); // a layer all the same, whatever its scale
    flat.start(s.info, { matrix: matrix(0, 0, -5) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false });
    flat.beginFrame(s.input);
    expect([flat.stats.gpuEmitters, flat.recordHead(1, 0), s.stats.slotsInUse]).toEqual([0, 0, 0]);
  });

  it('a refused emitter draws from the staging buffer with u_draw.x back to 0, the same surface slot or not', () => {
    const s = small({ hwGfxObjId: HW[2], maxParticles: 8, initialParticles: 8 });
    (s.r.a as unknown as { particleStore: GpuStore }).particleStore = new GpuStore(s.r.a.gl, s.r.a.cache, { slots: 8, maxSlots: 8 });
    s.start(-5); s.start(-6);
    s.tick();
    expect([s.p.recordHead(0, 0), s.p.recordHead(0, 1), s.p.instanceCount]).toEqual([1, 0, 8]);
    const from = s.r.fake.log.length;
    expect(s.p.draw(0)).toBe(2);
    let x: unknown = null;
    const atDraw: unknown[] = [];
    for (const c of s.r.fake.since(from)) { if (c.name === 'uniform2i') x = c.args[1]; else if (c.name === 'drawElementsInstanced') atDraw.push(x); }
    expect(atDraw).toEqual([1, 0]);
  });

  it('a frame of record emitters only: the instance buffer holds liveSlots instances', () => {
    const s = small();
    const p = new Particles(particleHostOf(s.r.a, s.lib), { getFileData: () => null }, 2);
    p.start(s.info, { matrix: matrix(0, 0, -5) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(11), inLandCell: true });
    p.beginFrame(s.input);
    const from = s.r.fake.log.length;
    expect([p.instanceCount, p.draw(1)]).toEqual([0, 2]);
    const calls = s.r.fake.since(from);
    const sizes = calls.filter((c) => c.name === 'bufferData' && c.args[0] === 0x8892 /* ARRAY_BUFFER */ && typeof c.args[1] === 'number').map((c) => c.args[1] as number);
    expect(sizes[sizes.length - 1]).toBeGreaterThanOrEqual(4 * INSTANCE_FLOATS * 4);
    expect(calls.filter((c) => c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && c.args[0] === 0x8892 && c.args[4] === 0)).toEqual([]);
  });

  it('a scatter program that cannot be linked again after a lost context is tried once, and the store is off', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => { /* none expected */ });
    const s = small();
    s.start(-5); s.start(-6);
    s.tick();
    s.p.contextLost();
    const store = s.r.a.particleStore!;
    s.r.fake.setOptions({ failLinkContaining: 'i_slot' });
    const from = s.r.fake.log.length;
    s.tick(); s.tick();
    expect(s.r.fake.since(from).filter((c) => c.name === 'createProgram')).toHaveLength(1);
    expect([store.usable, s.p.recordHead(1, 0), s.p.instanceCount]).toEqual([false, 0, 8]);
  });

  it('while the context is still lost the store is tried once a frame, not once an emitter, and keeps its verdict open', () => {
    const s = small();
    s.start(-5); s.start(-6);
    s.tick();
    s.p.contextLost();
    s.r.fake.setOptions({ failLinkContaining: 'i_slot', contextLost: true });
    const from = s.r.fake.log.length;
    s.tick(); s.tick();
    expect(s.r.fake.since(from).filter((c) => c.name === 'createProgram')).toHaveLength(2);
    expect([s.r.a.particleStore!.usable, s.p.instanceCount]).toEqual([true, 8]);
    s.r.fake.setOptions({ failLinkContaining: undefined, contextLost: false });
    expect(s.tick()).toMatchObject({ births: 8, headers: 1 });
    expect(s.p.stats.gpuEmitters).toBe(2);
  });
});

describe('the cap, where it alone keeps a particle', () => {
  it('a particle held past the cut only because the emitter is nearer than it is: drawn on both paths', () => {
    // Particles flying away down -z from an emitter at z = -21, chain cut at 17 m. First seen from 10 m (they take their level), then from 21 m: past the 20 m particle
    // distance but inside its band, so each particle measures its own distance, capped at the emitter's; 2 s later they are about 27 m out, more than FX_GAP_M past the cut.
    const make = (records: boolean) => {
      const s = small({ hwGfxObjId: HW[6], particleType: 2, a: { x: 0, y: -1, z: 0 }, minA: 3, maxA: 3, startScale: 1, finalScale: 1 });
      const input = s.input as typeof s.input & { particleRecords?: boolean; anchorChar?: Float64Array; particleDistance2dSq?: number };
      input.particleRecords = records;
      input.particleDistance2dSq = 400;
      input.degradeDistance = 0;
      input.anchorChar = new Float64Array([0, 0, -11]);
      s.start(-21);
      s.tick();
      input.anchorChar = new Float64Array([0, 0, 0]);
      s.p.step(2);
      s.tick();
      return s;
    };
    const off = make(false), on = make(true);
    const m = on.p as unknown as Measured;
    const slot = m.slots[0];
    m.measure(slot, m.emitterPositionOf(slot, { x: 0, y: 0, z: 0 }));
    expect([m.mShared, on.p.stats.gpuEmitters]).toEqual([0, 1]);
    const a = off.p.instanceData, far = (row: ArrayLike<number>): number => Math.hypot(row[0] - m.dview.x, row[1] - m.dview.y, row[2] - m.dview.z);
    expect(off.p.instanceCount).toBe(4);
    expect(far(a)).toBeGreaterThan(CAP_CUT + FX_GAP_M + 1);
    expect(m.mCap).toBeLessThan(CAP_CUT + FX_GAP_M);
    const rows = on.card.rows(on.p.recordHead(1, 0) - 1, on.p.recordInfo(1, 0).instCount);
    expect(rows).toHaveLength(4);
    expect(same(rows[0], Array.from(a.subarray(0, INSTANCE_FLOATS)))).toBe(true);
  });
});

describe('the wiring', () => {
  const target = { framebuffer: null, width: 640, height: 360, outputSrgb: true } as never;
  const run = (records: boolean): { log: Array<{ name: string; args: unknown[] }>; r: Rig; p: Particles } => {
    const r = rig(records ? { particleRecords: true } : {});
    const lib = models(r);
    const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles }).particles = p;
    p.start(randomInfo(seeded(3), 0, { initialParticles: 3, hwGfxObjId: HW[0], lifespan: 50 }), { matrix: matrix(96, 0, 70) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(1), inLandCell: true });
    p.start(randomInfo(seeded(4), 1, { initialParticles: 3, hwGfxObjId: HW[2], lifespan: 50, startTrans: 0, finalTrans: 0, transRand: 0 }), { matrix: matrix(96, 0, 70) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(2), inLandCell: true });
    r.fake.log.length = 0;
    r.a.beginFrame(frameInput([96, 3, 60]));
    r.a.drawOpaque(target);
    r.a.drawAlpha(target);
    return { log: r.fake.log.slice(), r, p };
  };

  it('one flush a frame, before the target is bound, and the target viewport is set after it', () => {
    const { log, p } = run(true);
    const scatter = log.map((c, i) => (c.name === 'drawArraysInstanced' ? i : -1)).filter((i) => i >= 0);
    expect(scatter).toHaveLength(1);
    const targets = log.map((c, i) => (c.name === 'viewport' && c.args[2] === 640 && c.args[3] === 360 ? i : -1)).filter((i) => i >= 0);
    const draws = log.map((c, i) => (c.name === 'drawElementsInstanced' ? i : -1)).filter((i) => i >= 0);
    expect(draws.length).toBeGreaterThanOrEqual(3); // the opaque emitter, two batches of the additive one
    expect(Math.min(...targets)).toBeGreaterThan(scatter[0]);
    expect(Math.min(...draws)).toBeGreaterThan(Math.min(...targets));
    expect(log.filter((c) => c.name === 'getParameter' && c.args[0] === 0x0ba2 /* VIEWPORT */)).toEqual([]);
    // each record draw names its header: u_draw.x = head + 1
    expect(log.filter((c) => c.name === 'uniform2i').map((c) => c.args[1]).filter((x) => x !== 0).sort()).toEqual([1, 1, 2]); // the additive emitter's two surfaces, the opaque one's
    expect(p.stats.gpuEmitters).toBe(2);
  });

  it.each([['a driver that cannot link the record `particle` program', true], ['control: one that can', false]])('%s', (_name, refuses) => {
    vi.spyOn(console, 'warn').mockImplementation(() => { /* the one line it prints */ });
    // only the particle program's own vertex text has this line: the store's self-check programs link
    const r = rig({ particleRecords: true }, refuses ? { failLinkContaining: 'u_draw.x > 0 && !particleRecord(' } : {});
    expect([r.a.health.ok, r.a.particleStore!.usable]).toEqual([true, !refuses]);
    expect(r.a.particleStore!.reason).toMatch(refuses ? /program particle failed to link/ : /^$/);
    const p = new Particles(particleHostOf(r.a, models(r)), { getFileData: () => null });
    (r.a as unknown as { particles: Particles }).particles = p;
    p.start(randomInfo(seeded(3), 0, { initialParticles: 3, hwGfxObjId: HW[0], lifespan: 50 }), { matrix: matrix(96, 0, 70) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(1), inLandCell: true });
    r.a.beginFrame(frameInput([96, 3, 60]));
    const from = r.fake.log.length;
    r.a.drawOpaque(target);
    r.a.drawAlpha(target);
    expect([p.recordHead(1, 0) > 0, p.instanceCount, p.stats.gpuEmitters]).toEqual(refuses ? [false, 3, 0] : [true, 0, 1]);
    // the program the particles were drawn with, and its vertex text
    const calls = r.fake.log.slice(from);
    const draw = calls.findIndex((c) => c.name === 'drawElementsInstanced');
    const used = calls.slice(0, draw).filter((c) => c.name === 'useProgram').pop()!.args[0];
    const attached = new Set(r.fake.log.filter((c) => c.name === 'attachShader' && c.args[0] === used).map((c) => c.args[1]));
    const texts = r.fake.log.filter((c) => c.name === 'shaderSource' && attached.has(c.args[0])).map((c) => String(c.args[1]));
    expect(texts).toHaveLength(2);
    expect(texts.some((t) => t.includes('u_particleRec'))).toBe(!refuses);
    // the refused program set was thrown away: as many live programs as an acgl2 never asked for records has
    const live = (x: Rig): number => x.fake.created('program').length - x.fake.deleted('program').length;
    if (refuses) expect(live(rig({}))).toBe(live(rig({ particleRecords: true }, { failLinkContaining: 'u_draw.x > 0 && !particleRecord(' })));
    // and what is built later (a restored context, then soft glow's variants on the first frame that asks) stays as the start decided
    const restored = r.fake.log.length;
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    for (let k = 0; k < 3; k++) { r.a.beginFrame({ ...frameInput([96, 3, 60]), softGlow: 2 }); r.a.drawOpaque(target); r.a.drawAlpha(target); }
    const later = r.fake.log.slice(restored).filter((c) => c.name === 'shaderSource').map((c) => String(c.args[1]));
    expect(later.some((t) => t.includes('u_softMode')), 'a soft variant was compiled').toBe(true);
    expect(later.some((t) => t.includes('u_particleRec'))).toBe(!refuses);
    expect(r.a.health.ok).toBe(true);
  });

  it('the recorder\'s particle time takes in the record flush, which runs where the target is bound', () => {
    const r = rig({ particleRecords: true });
    const p = new Particles(particleHostOf(r.a, models(r)), { getFileData: () => null });
    (r.a as unknown as { particles: Particles }).particles = p;
    p.start(randomInfo(seeded(3), 0, { initialParticles: 3, hwGfxObjId: HW[0], lifespan: 50 }), { matrix: matrix(96, 0, 70) }, -1, { x: 0, y: 0, z: 0 }, { rng: seeded(1), inLandCell: true });
    // a clock that moves only when the scatter draw runs: the layout takes no time on it
    r.a.particleClock = () => 7 * r.fake.log.filter((c) => c.name === 'drawArraysInstanced').length;
    r.a.gpuTimer.setCpuClock(r.a.particleClock); // as `/perfview record` sets both: the flush runs inside a pass's bracket
    r.a.gpuTimer.cpuExclude(1000); // no pass open: nothing
    r.a.beginFrame(frameInput([96, 3, 60]));
    expect(r.a.particlePrepMs).toBe(0);
    r.a.drawOpaque(target);
    r.a.drawAlpha(target);
    const passes = Array.from(r.a.gpuTimer.cpuMs);
    expect(r.a.particlePrepMs).toBe(7);
    expect(passes, 'no pass holds the flush a second time').toEqual(passes.map(() => 0));
  });

  it('a caller of `draw` with no flush before it keeps its viewport', () => {
    const s = small();
    s.start();
    s.p.beginFrame(s.input);
    const from = s.r.fake.log.length;
    expect(s.p.draw(1)).toBe(2);
    const calls = s.r.fake.since(from);
    const scatter = calls.findIndex((c) => c.name === 'drawArraysInstanced'), draw = calls.findIndex((c) => c.name === 'drawElementsInstanced');
    expect(scatter).toBeGreaterThanOrEqual(0);
    expect(draw).toBeGreaterThan(scatter);
    const last = calls.slice(scatter, draw).filter((c) => c.name === 'viewport').pop()!;
    expect(last.args).toEqual([0, 0, 300, 150]); // what the fake context answers for the caller's viewport
  });

  it('with the switch off the frame is today\'s: no store, no extra buffer, texture or framebuffer', () => {
    const off = run(false);
    expect(off.r.a.particleStore).toBeNull();
    expect(off.log.filter((c) => c.name === 'drawArraysInstanced' || (c.name === 'uniform2i' && c.args[1] !== 0))).toEqual([]);
    expect(off.p.stats.gpuEmitters).toBe(0);
  });

  it('a restored context reaches the store, and dispose frees it', () => {
    const { r, p } = run(true);
    const store = r.a.particleStore!;
    const spy = vi.spyOn(store, 'contextLost'), dispose = vi.spyOn(store, 'dispose');
    r.a.restoreContext();
    expect(spy).toHaveBeenCalled();
    r.fake.log.length = 0;
    r.a.beginFrame(frameInput([96, 3, 60]));
    r.a.drawOpaque(target);
    const births = r.fake.log.filter((c) => c.name === 'drawArraysInstanced').reduce((n, c) => n + (c.args[3] as number), 0);
    expect(births).toBe(p.stats.particles); // all of them again
    r.a.dispose();
    expect(dispose).toHaveBeenCalled();
    expect(store.stats.slotsInUse).toBe(0);
  });
});

describe('cost', () => {
  it('records add no allocation to a warm frame with births', () => {
    // The layout with its store writes and header packing. `flush` is not called (the fake context's own log dwarfs it; the store's test measures it): the queue is emptied by hand.
    const make = (records: boolean): { frame: () => void; w: W; queued: () => number } => {
      const w = world({ records, emitters: 42, owners: 14 });
      const births = records ? (w.r.a.particleStore as unknown as { births: { count: number } }).births : { count: 0 };
      let queued = 0, k = 0;
      return {
        w, queued: () => queued,
        frame: () => {
          k++;
          w.effects.update(1 / 60);
          w.adopter.frame(w.particles);
          w.particles.beginFrame(w.input);
          queued += births.count;
          births.count = 0;
        },
      };
    };
    const off = make(false), on = make(true);
    vi.restoreAllMocks(); // the spy would allocate
    expect(positiveControl({ frames: 300 }).bytesPerFrame).toBeGreaterThan(100);
    off.w.look(0); on.w.look(0);
    const probe = { frames: 300, warmup: 5000, warmupCap: 20_000 };
    const a = allocPerFrame(off.frame, probe), b = allocPerFrame(on.frame, probe);
    expect(on.w.particles.stats.gpuEmitters).toBeGreaterThan(5);
    expect(on.queued()).toBeGreaterThan(1000);
    expect(b.bytesPerFrame, `${describeAlloc(b)} against off: ${describeAlloc(a)}`).toBeLessThan(a.bytesPerFrame + 8);
  }, 120_000);
});
