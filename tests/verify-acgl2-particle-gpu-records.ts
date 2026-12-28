/**
 * Particle motion on the graphics card, the data model (packages/acgl2/src/particles/GpuRecords.ts): `evaluateRecord`, the reference the shader
 * copies, against what the simulation and `Particles.layoutEmitter` give today. The reference numbers are the instance data of a real `Particles`
 * on the fake GL, fed by the real simulation; far from the world origin its output arrays are swapped for f64 ones, so the comparison is against
 * the f64 formula and not against its 4 mm 32 bit outputs.
 *   - every particle type value, parent-local and world-frame, and every packed word: zeroing it breaks the case unless the type does not use it;
 *   - billboard modes, sort centre, shared and own distance, cap, the INVALID cut and its band;
 *   - the store protocol (slots, serials, generation, anchor, epoch) over a long run, and the 32 bit error there;
 *   - eligibility, one emitter per reason;
 *   - packing records and headers allocates nothing once warm.
 * NOT COVERED: any GLSL (the shader does not exist yet) and a card's sin / cos precision.
 */
import { describe, expect, it } from 'vitest';
import { ParticleEmitterSim, type ParticleState } from '@ac/world-geom/particleKinematics.js';
import { selectDegradeLevelIn } from '@ac/world-geom/degrade.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { Particles, particleHostOf, INSTANCE_FLOATS, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import * as G from '../packages/acgl2/src/particles/GpuRecords.js';
import * as S from '../packages/acgl2/src/particles/GpuStore.js';
import { addChain, addMesh, makeRec, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const HW = 0x01000777;
const seeded = (seed: number): (() => number) => { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };

/** Nine distinct non-zero A, B, C components, a scale and a translucency ramp. */
function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 2, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 2.3, lifespanRand: 0,
    offsetDir: { x: 0.2, y: 0.5, z: 0.8 }, minOffset: 0.4, maxOffset: 0.9,
    a: { x: 1.1, y: -0.7, z: 0.45 }, minA: 1, maxA: 1, b: { x: -0.35, y: 0.9, z: 0.65 }, minB: 1, maxB: 1, c: { x: 0.55, y: 1.3, z: -0.85 }, minC: 1, maxC: 1,
    startScale: 1.3, finalScale: 0.6, scaleRand: 0, startTrans: 0.1, finalTrans: 0.7, transRand: 0, isParentLocal: 0,
    hwGfxObjId: HW, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

interface Level { mode: number; to: number }
/**
 * A `Particles` whose one model is one additive mesh (instance order = particle order), with `levels` (then two levels of nothing: the second to last one's
 * max_dist is the emitter's own draw distance, which must not be what these tests measure) as its degrade chain.
 */
function drawRig(levels: Level[] | null = null, sort: [number, number, number] = [0, 0, 0]) {
  const r = rig();
  const mesh = addMesh(r, [PIPE_MESH_ADD_ONE]);
  const dg = levels
    ? [...levels.map((l, k) => ({ gfxObjId: k + 1, degradeMode: l.mode, minDist: 0, idealDist: l.to, maxDist: l.to })), ...[1e8, 1e9].map((to) => ({ gfxObjId: 0, degradeMode: 1, minDist: 0, idealDist: to, maxDist: to }))]
    : null;
  const chain = addChain(r, levels ? [...levels.map(() => mesh), -1, -1] : [mesh], dg as never);
  r.chains[chain].sortX = sort[0]; r.chains[chain].sortY = sort[1]; r.chains[chain].sortZ = sort[2];
  const rec = makeRec(HW, [chain]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  return { particles, chain: r.chains[chain], lib };
}
type DrawRig = ReturnType<typeof drawRig>;

/** The simulation writes its outputs into f64 arrays: the closed forms with no 32 bit rounding. */
function f64Outputs(sim: ParticleEmitterSim): void {
  const n = Math.max(sim.info.maxParticles, 1);
  const s = sim as unknown as { positions: Float64Array; scales: Float64Array; alphas: Float64Array; quats: Float64Array };
  s.positions = new Float64Array(n * 3); s.scales = new Float64Array(n); s.alphas = new Float64Array(n); s.quats = new Float64Array(n * 4);
}

function adopt(d: DrawRig, sim: ParticleEmitterSim, inLandCell = true): number {
  const h = d.particles.adopt(sim.info as ParticleEmitterInfo, sim, inLandCell);
  d.particles.setAdoptedDrawn(h, true, inLandCell);
  return h;
}

interface Frame { cam: [number, number, number]; anchor?: [number, number, number]; degMul?: number; degradeDistance?: number; pd2?: number }

/** Lay the frame out as the page does, then take the header inputs from the same measurement the layout made. */
function layout(d: DrawRig, h: number, f: Frame): { data: Float32Array; view: G.GpuHeaderInput } {
  d.particles.beginFrame({
    cameraPos: new Float64Array(f.cam), degMul: f.degMul ?? 0, degradeDistance: f.degradeDistance ?? 0, particleDistance2dSq: f.pd2 ?? 1e12,
    ...(f.anchor ? { anchorChar: new Float64Array(f.anchor) } : {}),
  });
  const data = d.particles.instanceData.slice(0, d.particles.instanceCount * INSTANCE_FLOATS);
  const p = d.particles as unknown as {
    byHandle: Map<number, unknown>; measure(s: unknown, e: unknown): void; emitterPositionOf(s: unknown, out: { x: number; y: number; z: number }): { x: number; y: number; z: number };
    mShared: number; mSharedDist: number; mCap: number; headingSrc: { x: number; y: number; z: number }; dview: { x: number; y: number; z: number };
  };
  const s = p.byHandle.get(h);
  p.measure(s, p.emitterPositionOf(s, { x: 0, y: 0, z: 0 }));
  const v = new G.GpuHeaderInput();
  [v.camX, v.camY, v.camZ] = f.cam;
  v.decideX = p.dview.x; v.decideY = p.dview.y; v.decideZ = p.dview.z;
  v.shared = p.mShared; v.sharedDist = p.mSharedDist; v.cap = p.mCap;
  v.headingX = p.headingSrc.x; v.headingY = p.headingSrc.y; v.headingZ = p.headingSrc.z;
  v.degradeDistance = f.degradeDistance ?? 0; v.degMul = f.degMul ?? 0; v.anchored = f.anchor !== undefined;
  return { data, view: v };
}

/** One emitter's records and header: the store's own per-frame steps (`syncGpuEmitter`), its births written into an array instead of by the scatter pass. */
class Store {
  readonly recF: Float32Array; readonly recU: Uint32Array;
  readonly headF = new Float32Array(G.HEADER_WORDS); readonly headU = new Uint32Array(this.headF.buffer);
  readonly e = new S.GpuEmitter();
  readonly births = new S.BirthQueue(2);
  readonly generations = new S.GenerationCounter();
  rebases = 0;
  rewrites = 0;
  constructor(readonly sim: ParticleEmitterSim, readonly plan: G.GpuPlan, private readonly handle = 1) {
    const size = S.blockSize(Math.max(sim.info.maxParticles, 1));
    this.recF = new Float32Array(size * G.RECORD_WORDS);
    this.recU = new Uint32Array(this.recF.buffer);
    S.attachGpuEmitter(this.e, sim, 0, size, this.generations);
  }
  get frame(): Float64Array { return this.e.frame; }
  get generation(): number { return this.e.generation; }
  upload(): void {
    const generation = this.e.generation, rewritten = this.e.rewritten;
    S.syncGpuEmitter(this.e, this.sim, this.handle, this.births, this.generations);
    if (this.e.generation !== generation) this.rebases++;
    if (this.e.rewritten !== rewritten) this.rewrites++;
    for (let i = 0; i < this.births.count; i++) {
      const at = i * S.BIRTH_WORDS;
      this.recU.set(this.births.u32.subarray(at + 1, at + 1 + G.RECORD_WORDS), this.births.u32[at] * G.RECORD_WORDS);
    }
    this.births.count = 0;
  }
  header(view: G.GpuHeaderInput): void { G.packHeader(this.headF, this.headU, 0, this.sim, this.plan, this.frame, view, 0, this.generation); }
  evaluate(slot: number, out: Float64Array, float32 = false, rec = this.recF, head = this.headF): boolean {
    return G.evaluateRecord(rec, new Uint32Array(rec.buffer), slot * G.RECORD_WORDS, head, new Uint32Array(head.buffer), 0, out, float32);
  }
  /** The draw: every slot below `liveSlots`, in the order of the live particles. */
  drawn(float32 = false, rec = this.recF, head = this.headF): number[][] {
    const out = new Float64Array(G.EV_WORDS), rows: number[][] = [];
    for (const p of this.sim.particles) if (this.evaluate(p.slot, out, float32, rec, head)) rows.push(Array.from(out));
    return rows;
  }
}

/** What differs between instance data (position xyz, scale, quat, alpha) and the evaluated rows; '' when nothing does. A quaternion and its negation are one rotation. */
function diff(data: ArrayLike<number>, rows: number[][], pos = 1e-4, rot = 2e-5): string {
  if (data.length !== rows.length * INSTANCE_FLOATS) return `drawn: ${data.length / INSTANCE_FLOATS} today, ${rows.length} from the records`;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], o = i * INSTANCE_FLOATS;
    for (let k = 0; k < 3; k++) if (!(Math.abs(r[G.EV_X + k] - data[o + k]) <= pos)) return `particle ${i} position ${k}: ${data[o + k]} today, ${r[G.EV_X + k]}`;
    if (!(Math.abs(r[G.EV_SCALE] - data[o + 3]) <= 2e-5)) return `particle ${i} scale: ${data[o + 3]} today, ${r[G.EV_SCALE]}`;
    let same = 0, neg = 0;
    for (let k = 0; k < 4; k++) { same = Math.max(same, Math.abs(r[G.EV_QUAT + k] - data[o + 4 + k])); neg = Math.max(neg, Math.abs(r[G.EV_QUAT + k] + data[o + 4 + k])); }
    if (!(Math.min(same, neg) <= rot)) return `particle ${i} rotation: ${Array.from({ length: 4 }, (_, k) => data[o + 4 + k])} today, ${r.slice(G.EV_QUAT, G.EV_QUAT + 4)}`;
    if (!(Math.abs(r[G.EV_ALPHA] - data[o + 8]) <= 2e-5)) return `particle ${i} alpha: ${data[o + 8]} today, ${r[G.EV_ALPHA]}`;
  }
  return '';
}

// ------------------------------------------------------------------------------------------------------------------ every type, every word

const TYPES = Array.from({ length: 14 }, (_, t) => t);
const AGES = [0, 0.37, 0.93];
const SPIN = [4, 9, 11];
const RECORD_NAMES = ['p0.x', 'p0.y', 'p0.z', 'birth', 'v1.x', 'v1.y', 'v1.z', 'life', 'v2.x', 'v2.y', 'v2.z', 'scale0', 'v3.x', 'v3.y', 'v3.z', 'scale1', 'quat.x', 'quat.y', 'quat.z', 'quat.w', 'trans0', 'trans1', 'gen', 'spare'];
const HEADER_NAMES = ['anchor.x', 'anchor.y', 'anchor.z', 'clock', 'quat.x', 'quat.y', 'quat.z', 'quat.w', 'heading.x', 'heading.y', 'heading.z', 'shared', 'sort.x', 'sort.y', 'sort.z', 'cut', 'base', 'flags', 'gen', 'cap', 'decide.x', 'decide.y', 'decide.z', 'degradeDistance'];
const xyz = (n: string): string[] => [`${n}.x`, `${n}.y`, `${n}.z`];
const quat = ['quat.x', 'quat.y', 'quat.z', 'quat.w'];

/** The record words a type does not read, written out per type. */
function unusedRecord(type: number, local: boolean): string[] {
  const u = ['spare'];
  if ([0, 1, 13].includes(type)) u.push(...xyz('v1'));
  if ([0, 1, 13, 2, 12].includes(type)) u.push(...xyz('v2'));
  if (type === 7) u.push('v2.y', 'v2.z');
  if (![4, 5, 7, 9, 11].includes(type)) u.push(...xyz('v3'));
  if (!SPIN.includes(type) || local) u.push(...quat);
  return u;
}
/** The header words a plain emitter (no degrade chain) does not read. */
function unusedHeader(type: number, local: boolean): string[] {
  const u = [...xyz('heading'), 'shared', ...xyz('sort'), 'base', 'cap', ...xyz('decide'), 'degradeDistance'];
  if (!SPIN.includes(type) || !local) u.push(...quat);
  if (![4, 5, 7, 9, 11].includes(type)) u.push('flags'); // shape 0, no spin
  return u;
}

describe('every particle type, parent-local and world-frame', () => {
  const cases = TYPES.flatMap((type) => [[type, false], [type, true]] as Array<[number, boolean]>);

  it.each(cases)('type %i, parent-local %s: what layoutEmitter draws at ages 0, 0.37 and 0.93, and every word the type reads is needed', (type, local) => {
    const d = drawRig();
    const sim = new ParticleEmitterSim(info({ particleType: type, isParentLocal: local ? 1 : 0 }), seeded(100 + type), { x: 0.3, y: -0.2, z: 1.1 });
    f64Outputs(sim);
    const tilt = (x: number, y: number, z: number, w: number): void => { const n = 1 / Math.hypot(x, y, z, w); sim.setFrameQuat(x * n, y * n, z * n, w * n); };
    sim.setFrameOrigin(12, 3, -7); sim.setFrameCell(1.5, 0.25, -2.5); tilt(0.3, -0.45, 0.2, 0.8);
    const plan = G.eligibility(sim.info, d.chain, d.lib);
    expect(plan.reason).toBe(G.GPU_OK);
    const store = new Store(sim, plan);
    sim.advance(5);
    sim.burst();
    const born = sim.particles[0];
    // an anchor away from the particle's base, so that no component of p0 or of anchor - camera is zero
    store.frame.set([3.25, -4.5, 1.75, 0]);
    store.upload();
    const h = adopt(d, sim);
    // the parent moves and turns after the birth: the header carries that
    sim.setFrameOrigin(13.5, 3.5, -8); tilt(-0.25, 0.5, 0.35, 0.7);
    const frames = AGES.map((age) => {
      sim.elapsedTime = born.birth + age * born.lifespan;
      sim.updateOutputs();
      const { data, view } = layout(d, h, { cam: [20, 6, -1] });
      expect(data.length, 'layoutEmitter draws it').toBe(INSTANCE_FLOATS);
      store.header(view);
      return { data, head: store.headF.slice() };
    });
    for (const [i, fr] of frames.entries()) expect(diff(fr.data, store.drawn(false, store.recF, fr.head)), `age ${AGES[i]}`).toBe('');

    const holds = (word: number, inHeader: boolean): boolean => frames.every((fr) => {
      const rec = store.recF.slice(), head = fr.head.slice();
      (inHeader ? head : rec)[word] = 0;
      return diff(fr.data, store.drawn(false, rec, head)) === '';
    });
    expect(RECORD_NAMES.filter((_, w) => holds(w, false)).sort(), 'record words with no effect').toEqual(unusedRecord(type, local).sort());
    expect(HEADER_NAMES.filter((_, w) => holds(w, true)).sort(), 'header words with no effect').toEqual(unusedHeader(type, local).sort());
  });

  it('a slot is dead at its lifespan and under another generation', () => {
    const d = drawRig();
    const sim = new ParticleEmitterSim(info(), seeded(1), { x: 0, y: 0, z: 0 });
    sim.setFrameOrigin(1, 2, 3); sim.burst();
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    store.upload();
    const h = adopt(d, sim), out = new Float64Array(G.EV_WORDS);
    const at = (clock: number): boolean => { sim.elapsedTime = clock; sim.updateOutputs(); store.header(layout(d, h, { cam: [1, 2, 9] }).view); return store.evaluate(0, out); };
    expect(at(2.29)).toBe(true);
    expect(at(2.31)).toBe(false);
    expect(at(1)).toBe(true);
    store.headU[G.HDR_GEN] = G.nextGeneration(store.generation);
    expect(store.evaluate(0, out)).toBe(false);
    expect(store.evaluate(1 - 1, out, false, new Float32Array(store.recF.length))).toBe(false); // never written: generation 0
    expect(G.nextGeneration(0xffffffff)).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------ distances, billboards, the cut

/** A burst of particles round (100, 5, -40) with spread places, scales and speeds. */
function swarm(type: number, over: Record<string, unknown> = {}, seed = 9): ParticleEmitterSim {
  const sim = new ParticleEmitterSim(info({ particleType: type, maxParticles: 60, initialParticles: 60, lifespan: 4, lifespanRand: 1, scaleRand: 0.5, startScale: 1, finalScale: 1.6, minOffset: 0.5, maxOffset: 4, minA: -2, maxA: 2, minB: -1, maxB: 1, minC: 0.2, maxC: 1.5, ...over }), seeded(seed), { x: 0, y: 0, z: 0 });
  f64Outputs(sim);
  const n = 1 / Math.hypot(0.3, -0.45, 0.2, 0.8);
  sim.setFrameQuat(0.3 * n, -0.45 * n, 0.2 * n, 0.8 * n);
  sim.setFrameOrigin(100, 5, -40);
  return sim;
}

interface Scene { name: string; frame: Frame; to: number; shared: number }
const SCENES: Scene[] = [
  { name: 'own distance', frame: { cam: [108, 7, -37] }, to: 8.5, shared: 0 },
  { name: 'own distance, a degrade distance and a bias', frame: { cam: [108, 7, -37], degradeDistance: 3, degMul: 0.6 }, to: 5.5, shared: 0 },
  { name: "the emitter's distance", frame: { cam: [112, 9, -31], pd2: 4 }, to: 15, shared: 1 },
  { name: "the land cell's distance", frame: { cam: [172, 9, 20] }, to: 90, shared: 2 },
];

describe('billboards, the sort centre, distances and the cut, against layoutEmitter', () => {
  const run = (mode: number, type: number, scene: Scene, mutate?: (head: Float32Array) => void): { bad: string; drawn: number; total: number } => {
    const d = drawRig([{ mode, to: scene.to }], [0.4, 0.9, -0.3]);
    const sim = swarm(type);
    const plan = G.eligibility(sim.info, d.chain, d.lib);
    expect(plan.reason).toBe(G.GPU_OK);
    expect(plan.mode).toBe(mode);
    const store = new Store(sim, plan);
    sim.advance(3); sim.burst(); store.upload();
    const h = adopt(d, sim);
    let drawn = 0, total = 0, bad = '';
    for (let k = 0; k < 8; k++) {
      sim.advance(0.31);
      sim.updateOutputs();
      const { data, view } = layout(d, h, scene.frame);
      expect(view.shared).toBe(scene.shared);
      store.header(view);
      if (mutate) mutate(store.headF);
      const rows = store.drawn();
      drawn += data.length / INSTANCE_FLOATS; total += sim.particles.length;
      bad ||= diff(data, rows, 1e-4, 1e-4);
    }
    return { bad, drawn, total };
  };

  it.each([1, 2, 5].flatMap((mode) => [2, 4].flatMap((type) => SCENES.map((scene) => [mode, type, scene.name, scene] as const))))(
    'mode %i, type %i, %s', (mode, type, _name, scene) => {
      const r = run(mode, type, scene);
      expect(r.bad).toBe('');
      expect(r.drawn, 'some drawn').toBeGreaterThan(0);
    });

  it('the scenes cut some particles and keep some, and each header word they read is needed', () => {
    let kept = 0, cut = 0;
    for (const scene of SCENES) { const r = run(2, 4, scene); kept += r.drawn; cut += r.total - r.drawn; }
    expect(kept).toBeGreaterThan(200);
    expect(cut).toBeGreaterThan(200);
    const needed: Array<[string, number]> = [['heading.x', G.HDR_HEADING], ['heading.z', G.HDR_HEADING + 2], ['shared', G.HDR_SHARED], ['sort.x', G.HDR_SORT], ['sort.y', G.HDR_SORT + 1], ['sort.z', G.HDR_SORT + 2],
      ['cut', G.HDR_CUT], ['flags', G.HDR_FLAGS], ['degradeDistance', G.HDR_DEGRADE_DIST]];
    for (const [name, word] of needed) {
      const broke = [2, 5].some((mode) => SCENES.some((scene) => run(mode, 4, scene, (head) => { head[word] = 0; }).bad !== ''));
      expect(broke, name).toBe(true);
    }
  });

  it.each([
    ['the viewer on the particle', 2, [100, 5, -40]], ['the viewer on the particle', 5, [100, 5, -40]],
    ['the viewer straight above', 2, [100, 12, -40]], ['the viewer straight along the locked axis', 5, null],
    ['an ordinary view', 2, [103, 9, -35]], ['an ordinary view', 5, [103, 9, -35]],
  ] as Array<[string, number, [number, number, number] | null]>)('degenerate directions: %s (mode %i)', (name, mode, at) => {
    const d = drawRig([{ mode, to: 1000 }]);
    // one spinning particle exactly on its parent: its frame at age 0 is the tilted birth frame
    const sim = swarm(4, { maxParticles: 1, initialParticles: 1, minOffset: 0, maxOffset: 0, scaleRand: 0, lifespanRand: 0 });
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    sim.burst(); store.upload();
    const h = adopt(d, sim);
    sim.updateOutputs();
    const q = sim.quats;
    // the part's local render y in the world
    const axis = [2 * (q[0] * q[1] - q[3] * q[2]), 1 - 2 * (q[0] * q[0] + q[2] * q[2]), 2 * (q[1] * q[2] + q[3] * q[0])];
    const cam: [number, number, number] = at ?? [100 - axis[0] * 6, 5 - axis[1] * 6, -40 - axis[2] * 6];
    const { data, view } = layout(d, h, { cam });
    store.header(view);
    expect(diff(data, store.drawn())).toBe('');
    expect(diff(data, store.drawn(true), 1e-4, 1e-4), '32 bit').toBe('');
    const unturned = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(data[4 + k] - q[k])));
    if (name === 'an ordinary view') expect(unturned).toBeGreaterThan(0.05); else expect(unturned).toBeLessThan(1e-6);
  });

  it('a land emitter near the particle distance: the particles past it take the capped distance', () => {
    // The character 9.9 m from the emitter, then 10.2 m: past the 10 m particle distance, inside the band, so each particle keeps its own distance, capped by the emitter's.
    const d = drawRig([{ mode: 1, to: 6 }]);
    const sim = swarm(1, { startScale: 1, finalScale: 1, scaleRand: 0, lifespanRand: 0 });
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    sim.burst(); store.upload(); sim.updateOutputs();
    const h = adopt(d, sim);
    const cam: [number, number, number] = [130, 8, -40];
    layout(d, h, { cam, anchor: [109.9, 5, -40], pd2: 100 });
    const { data, view } = layout(d, h, { cam, anchor: [110.2, 5, -40], pd2: 100 });
    expect(view.shared).toBe(0);
    expect(view.cap).toBeCloseTo(10.2, 6);
    store.header(view);
    // capped, every particle is within 10.2 m, so the held rule (5.2 m) draws them all; uncapped, the far ones are past it
    const all = store.drawn().length;
    expect(all).toBe(sim.particles.length);
    expect(all).toBeGreaterThanOrEqual(data.length / INSTANCE_FLOATS);
    view.cap = G.GPU_NO_CAP;
    store.header(view);
    expect(store.drawn().length).toBeLessThan(all);
  });

  /** One still particle on (100, 5, -40) whose scale goes s0 to s1 over 100 s, cut 20 m out at scale 1, seen from `dist` m along x. `at` gives [today's count, the records' count]. */
  const boundary = (s0: number, s1: number) => {
    const d = drawRig([{ mode: 1, to: 20 }]);
    const sim = new ParticleEmitterSim(info({ particleType: 1, maxOffset: 0, minOffset: 0, startScale: s0, finalScale: s1, startTrans: 0, finalTrans: 0, lifespan: 100 }), seeded(2), { x: 0, y: 0, z: 0 });
    f64Outputs(sim);
    sim.setFrameOrigin(100, 5, -40);
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    sim.burst(); store.upload(); sim.updateOutputs();
    const h = adopt(d, sim);
    return (dist: number, anchored: boolean, age = 0): [number, number] => {
      sim.elapsedTime = age; sim.updateOutputs();
      const cam: [number, number, number] = [100 + dist, 5, -40];
      const { data, view } = layout(d, h, anchored ? { cam, anchor: cam } : { cam });
      store.header(view);
      const rows = store.drawn();
      expect(store.drawn(true).length, '32 bit').toBe(rows.length);
      return [data.length / INSTANCE_FLOATS, rows.length];
    };
  };

  it('both sides of the cut, and of the held rule with a character anchor', () => {
    const at = boundary(1.5, 1.5); // the plain edge: 30 m
    expect(at(29.99, false)).toEqual([1, 1]);
    expect(at(30.01, false)).toEqual([0, 0]);
    // With an anchor the records always read the held rule (design 4.4); today's holds only what it has already drawn.
    const fresh = boundary(1.5, 1.5);
    expect(fresh(30.01, true)).toEqual([0, 1]);
    expect(fresh(30 + G.GPU_BAND_GAP_M - 0.01, true)).toEqual([0, 1]);
    expect(fresh(30 + G.GPU_BAND_GAP_M + 0.01, true)).toEqual([0, 0]);
    expect(at(29.99, true)).toEqual([1, 1]);
    expect(at(30.01, true)).toEqual([1, 1]); // today holds it too
    expect(at(30 + G.GPU_BAND_GAP_M + 0.01, true)).toEqual([0, 0]);
  });

  /**
   * The invariant of the stateless band, particle by particle: what today's layout draws the records draw, with the same values; what only the records draw
   * the plain rule cuts and lies less than FX_GAP_M past that cut. Returns [drawn by both, by the records only, by neither].
   */
  const against = (d: DrawRig, h: number, sim: ParticleEmitterSim, store: Store, frame: Frame, cut: number, label: string): [number, number, number] => {
    const { data, view } = layout(d, h, frame);
    store.header(view);
    const state = (d.particles as unknown as { byHandle: Map<number, { slot: Int8Array }> }).byHandle.get(h)!.slot;
    const chain = d.chain, out = new Float64Array(G.EV_WORDS), rows: number[][] = [];
    let both = 0, extra = 0, neither = 0;
    for (let i = 0; i < sim.particles.length; i++) {
      const today = state[i] === 0, mine = store.evaluate(sim.particles[i].slot, out);
      if (today) { expect(mine, `${label}, particle ${i}: today draws it`).toBe(true); rows.push(Array.from(out)); both++; continue; }
      if (!mine) { neither++; continue; }
      extra++;
      // the particle's distance, from its sort centre turned by its frame
      const q = sim.quats, sc = sim.scales[i];
      const vx = chain.sortX * sc, vy = chain.sortY * sc, vz = chain.sortZ * sc;
      const qx = q[i * 4], qy = q[i * 4 + 1], qz = q[i * 4 + 2], qw = q[i * 4 + 3];
      const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
      const at = frame.anchor!;
      const dist = Math.hypot(sim.positions[i * 3] + vx + qw * tx + qy * tz - qz * ty - at[0], sim.positions[i * 3 + 1] + vy + qw * ty + qz * tx - qx * tz - at[1], sim.positions[i * 3 + 2] + vz + qw * tz + qx * ty - qy * tx - at[2]);
      expect(dist / sc, `${label}, particle ${i}: the plain rule cuts it`).toBeGreaterThan(cut - 1e-3);
      expect(Math.max(dist - G.GPU_BAND_GAP_M, 0) / sc, `${label}, particle ${i}: within the gap`).toBeLessThan(cut + 1e-3);
    }
    expect(diff(data, rows, 1e-4, 1e-4), label).toBe('');
    return [both, extra, neither];
  };

  it.each([[0.6, 2.4, 1], [2.4, 0.6, 1], [1, 1.4, 2], [1.4, 1, 4]])('the band: nothing today draws is lost, and what is added is within the gap (scale %f to %f, type %i)', (s0, s1, type) => {
    const d = drawRig([{ mode: 2, to: 9 }], [0.4, 0.9, -0.3]);
    const sim = swarm(type, { startScale: s0, finalScale: s1, scaleRand: 0.2, lifespan: 10.5, lifespanRand: 0 });
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    sim.burst(); store.upload();
    const h = adopt(d, sim);
    const sum = [0, 0, 0];
    let needed = 0;
    for (let k = 0; k < 600; k++) {
      if (k > 0) sim.advance(1 / 60); // today's history starts at age 0
      sim.updateOutputs();
      // the character, apart from the camera, swings 6 m either side of the cut
      const cam: [number, number, number] = [111 + 6 * Math.sin(k / 25), 8, -34], anchor: [number, number, number] = [cam[0] - 2, 6, -38];
      against(d, h, sim, store, { cam, anchor }, 9, `frame ${k}`).forEach((n, i) => { sum[i] += n; });
      const before = store.drawn().length;
      store.headF[G.HDR_DECIDE] += 30;
      if (store.drawn().length !== before) needed++;
    }
    console.log(`band (scale ${s0} to ${s1}, type ${type}): ${sum[0]} drawn by both, ${sum[1]} by the records only, ${sum[2]} by neither`);
    expect(sum[0]).toBeGreaterThan(1000);
    expect(sum[1]).toBeGreaterThan(200);
    expect(sum[2]).toBeGreaterThan(1000);
    expect(needed, 'the decision origin is read').toBeGreaterThan(100);
  });
});

// ------------------------------------------------------------------------------------------------------------------ the cut threshold, a faded particle

describe('the cut threshold packHeader writes', () => {
  it('cuts where selectDegradeLevelIn leaves the drawn levels: 1 to 5 levels with distinct min, ideal and max distances, any bias', () => {
    const rand = seeded(77);
    const sim = new ParticleEmitterSim(info(), seeded(1), { x: 0, y: 0, z: 0 });
    const frame = G.newGpuFrame(), v = new G.GpuHeaderInput(), f = new Float32Array(G.HEADER_WORDS), u = new Uint32Array(f.buffer);
    let inside = 0, outside = 0;
    for (let n = 0; n < 1500; n++) {
      const drawnLevels = 1 + Math.floor(rand() * 5);
      const degrades: Array<{ gfxObjId: number; degradeMode: number; minDist: number; idealDist: number; maxDist: number }> = [];
      let from = 0;
      for (let i = 0; i < drawnLevels; i++) {
        const minDist = from + 1 + rand() * 8, idealDist = minDist + 1 + rand() * 8, maxDist = idealDist + 1 + rand() * 8;
        degrades.push({ gfxObjId: i + 1, degradeMode: 1, minDist, idealDist, maxDist });
        from = idealDist;
      }
      degrades.push({ gfxObjId: 0, degradeMode: 1, minDist: 1e5, idealDist: 1e5, maxDist: 1e5 }); // the draw-nothing level
      v.degradeDistance = rand() * 20; v.degMul = rand() * 2.4 - 1.2;
      G.packHeader(f, u, 0, sim, { reason: G.GPU_OK, mesh: 0, mode: 1, degrades: degrades as never, drawnLevels, sortX: 0, sortY: 0, sortZ: 0 }, frame, v, 0, 1);
      const cut = f[G.HDR_CUT];
      for (let k = 0; k < 40; k++) {
        const d = k < 4 ? Math.max(cut, 0) + v.degradeDistance + [-0.05, -0.002, 0.002, 0.05][k] : rand() * (from + 40);
        const shifted = Math.max(d - v.degradeDistance, 0);
        if (Math.abs(shifted - cut) < 1e-4) continue;
        const drawn = selectDegradeLevelIn(degrades as never, [d, v.degradeDistance, v.degMul]) < drawnLevels;
        if (shifted < cut !== drawn) expect.fail(`case ${n}: ${drawnLevels} levels, bias ${v.degMul}, distance ${d}: the selector ${drawn ? 'draws' : 'does not draw'}, the cut is ${cut}`);
        if (drawn) inside++; else outside++;
      }
    }
    expect(inside).toBeGreaterThan(5000);
    expect(outside).toBeGreaterThan(5000);
  });

  it('a particle with translucency 1 draws nothing on either path, and draws once it has faded in', () => {
    const d = drawRig();
    const sim = new ParticleEmitterSim(info({ startTrans: 1, finalTrans: 0 }), seeded(5), { x: 0, y: 0, z: 0 });
    f64Outputs(sim);
    sim.setFrameOrigin(1, 2, 3); sim.burst(); sim.updateOutputs();
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    store.upload();
    const h = adopt(d, sim);
    const both = (): [number, number] => {
      const { data, view } = layout(d, h, { cam: [1, 2, 9] });
      store.header(view);
      return [data.length / INSTANCE_FLOATS, store.drawn().length];
    };
    expect(both(), 'age 0').toEqual([0, 0]);
    sim.advance(0.5); sim.updateOutputs();
    expect(both(), 'age 0.5 s').toEqual([1, 1]);
  });
});

// ------------------------------------------------------------------------------------------------------------------ slots and the store over time

describe('slots and serials', () => {
  it('every live particle keeps a slot of its own below liveSlots, which is tight, through births, kills, frozen stretches and a stop', () => {
    let births = 0, kills = 0, frozen = 0, recorded = 0;
    for (let v = 0; v < 40; v++) {
      const r = seeded(v + 3);
      const persistent = v % 2 === 0;
      const sim = new ParticleEmitterSim(info({ particleType: v % 14, birthrate: 0.02 + r() * 0.1, maxParticles: 4 + Math.floor(r() * 30), initialParticles: Math.floor(r() * 8), lifespan: 0.2 + r() * 1.5, lifespanRand: 0.3, totalSeconds: persistent ? 0 : 9 }), seeded(v + 50), { x: 0, y: 0, z: 0 });
      sim.setFrameOrigin(1, 1, 1);
      sim.burst();
      const slots = new Map<ParticleState, number>();
      let lastSpawned = 0;
      for (let k = 0; k < 700; k++) {
        const mode = Math.floor(k / 60) % 4, dt = [1 / 60, 0.1, 0.004, 0.2][k % 4];
        if (k === 600) sim.stop();
        const before = sim.particles.length, gen = sim.rewriteGen, recordedBefore = sim.recordedEmissions;
        if (mode === 2 && persistent) { sim.holdFrozen(dt); frozen++; expect(sim.rewriteGen).toBe(gen); } else {
          sim.advance(dt);
          if (mode === 1) {
            sim.stepDegradedOut(dt);
            expect(sim.rewriteGen, 'a persistent freeze moves births').toBe(persistent && before > 0 ? gen + 1 : gen);
            recorded += sim.recordedEmissions - recordedBefore;
          } else { sim.stepActive(); expect(sim.rewriteGen).toBe(gen); }
        }
        const born = sim.spawned - lastSpawned;
        lastSpawned = sim.spawned;
        births += born; kills += before + born - sim.particles.length;
        const used = new Set<number>();
        let top = 0, serial = 0;
        for (const p of sim.particles) {
          if (!slots.has(p)) slots.set(p, p.slot);
          expect(p.slot).toBe(slots.get(p));
          used.add(p.slot);
          expect(p.serial).toBeGreaterThan(serial);
          serial = p.serial;
          top = Math.max(top, p.slot + 1);
        }
        expect(used.size).toBe(sim.particles.length);
        expect(sim.liveSlots).toBe(top);
        expect(top).toBeLessThanOrEqual(Math.max(sim.info.maxParticles, 1));
      }
      expect(sim.spawned).toBe(sim.totalEmitted - sim.recordedEmissions);
    }
    expect(births).toBeGreaterThan(3000);
    expect(kills).toBeGreaterThan(3000);
    expect(frozen).toBeGreaterThan(1000);
    expect(recorded, 'emissions that made no particle').toBeGreaterThan(50);
  });

  it('a lost parent leaves no live slot', () => {
    const sim = new ParticleEmitterSim(info({ maxParticles: 5, initialParticles: 5 }), seeded(4), { x: 0, y: 0, z: 0 });
    sim.setFrameOrigin(1, 1, 1); sim.burst();
    expect(sim.liveSlots).toBe(5);
    sim.loseParent(); sim.stepDegradedOut(0.1);
    expect(sim.liveSlots).toBe(0);
  });

  it('the epoch moves past 256 s plus the handle bits, the anchor past 1024 m', () => {
    const sim = new ParticleEmitterSim(info({ maxParticles: 2, birthrate: 1, lifespan: 9 }), seeded(4), { x: 0, y: 0, z: 0 });
    sim.setFrameOrigin(0, 0, 0); sim.burst();
    const frame = G.newGpuFrame();
    G.initGpuFrame(frame, sim);
    sim.elapsedTime = 266;
    expect(G.rebaseGpuFrame(frame, sim, 10)).toBe(false);
    sim.elapsedTime = 266.1;
    expect(G.rebaseGpuFrame(frame, sim, 10)).toBe(true);
    expect(frame[G.FRAME_EPOCH]).toBe(266.1);
    sim.setFrameOrigin(1000, 0, 0); sim.stepActive(); // the old one dies, a new one 1 km on
    expect(sim.particles[0].origin.x).toBe(1000);
    expect(G.rebaseGpuFrame(frame, sim, 10)).toBe(false);
    sim.elapsedTime += 10; sim.setFrameOrigin(1100, 0, 0); sim.stepActive();
    expect(G.rebaseGpuFrame(frame, sim, 10)).toBe(true);
    expect(frame[0]).toBe(1100);
  });

  it('32 bit arithmetic, 3 hours in, 49,000 m out, at 20 m/s: the store over minutes of running, frozen stretches included', () => {
    const d = drawRig();
    const low = new Float64Array(G.EV_WORDS);
    let rounded = 0;
    let worst = 0, worstF64 = 0, checked = 0, holes = 0, edge = 0, rebases = 0, rewrites = 0;
    for (const type of [2, 5, 6, 7, 8, 11]) for (const local of [false, true]) {
      // particles at 20 m/s themselves, on a parent running at 20 m/s
      const sim = new ParticleEmitterSim(info({ particleType: type, isParentLocal: local ? 1 : 0, birthrate: 0.09, maxParticles: 24, initialParticles: 8, lifespan: 2, lifespanRand: 0.5,
        a: { x: 12, y: -16, z: 0.45 }, b: type === 5 ? { x: 9, y: -7, z: 11 } : { x: -0.35, y: 0.9, z: 0.65 }, offsetDir: { x: 0.2, y: 0.5, z: 0.8 } }), seeded(type * 2 + (local ? 1 : 0)), { x: 0.3, y: -0.2, z: 1.1 });
      f64Outputs(sim);
      let x = 34_648, clock = 10_800;
      const place = (): void => { sim.setFrameOrigin(x, 40, 34_648); const h = clock * 0.7; sim.setFrameQuat(0, Math.sin(h), 0, Math.cos(h)); };
      sim.advance(clock); place(); sim.burst();
      const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib), 33);
      store.upload();
      const h = adopt(d, sim), out = new Float64Array(G.EV_WORDS);
      for (let k = 0; k < 12_000; k++) {
        const dt = 1 / 30;
        clock += dt; x += 20 * dt;
        sim.advance(dt); place();
        const out1 = k % 500 >= 470; // degraded out: births move (persistent)
        if (out1) { sim.stepDegradedOut(dt); continue; }
        sim.stepActive();
        store.upload();
        if (k % 7 !== 0) continue;
        sim.updateOutputs();
        const cam: [number, number, number] = [x - 9, 46, 34_660];
        store.header(layout(d, h, { cam }).view);
        const bySlot = new Map(sim.particles.map((p, i) => [p.slot, i]));
        for (let slot = 0; slot < sim.liveSlots; slot++) {
          const i = bySlot.get(slot);
          const draws = store.evaluate(slot, out, true);
          if (i === undefined) { holes++; if (draws) edge++; expect(draws && out[G.EV_ALPHA] > 0.31, 'a hole draws nothing but a particle at its very end').toBe(false); continue; }
          expect(draws).toBe(true);
          low.set(out);
          for (let c = 0; c < 2; c++) {
            if (c === 1) { store.evaluate(slot, out, false); if (out[0] !== low[0] || out[1] !== low[1] || out[2] !== low[2]) rounded++; }
            const e = Math.hypot(out[0] - (sim.positions[i * 3] - cam[0]), out[1] - (sim.positions[i * 3 + 1] - cam[1]), out[2] - (sim.positions[i * 3 + 2] - cam[2]));
            if (c === 0) worst = Math.max(worst, e); else worstF64 = Math.max(worstF64, e);
          }
          checked++;
        }
      }
      rebases += store.rebases; rewrites += store.rewrites;
      d.particles.destroy(h);
    }
    const mm = (e: number): string => (e * 1000).toFixed(3);
    const said = `largest position error: 32 bit ${mm(worst)} mm, the same words in f64 ${mm(worstF64)} mm, over ${checked} particle frames (${holes} holes, ${edge} drawn at their last instant, ${rebases} rebases, ${rewrites} rewrites)`;
    console.log(said);
    expect(checked).toBeGreaterThan(50_000);
    expect(rounded, 'the 32 bit mode rounds').toBeGreaterThan(checked / 2);
    expect(holes).toBeGreaterThan(100);
    expect(edge).toBeLessThan(holes * 0.001 + 1);
    expect(rebases).toBeGreaterThan(30);
    expect(rewrites).toBeGreaterThan(20);
    expect(worstF64, said).toBeLessThan(0.0015);
    expect(worst, said).toBeLessThan(0.002);
  }, 120_000);
});

// ------------------------------------------------------------------------------------------------------------------ eligibility

describe('eligibility', () => {
  const pipes = [PIPE_MESH_ADD_ONE, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA_ADD];
  const lib: G.GpuModelLib = { meshes: pipes.map((_, i) => ({ batchStart: i, batchEnd: i + 1 })), batches: { pipeline: pipes } };
  const chain = (levels: number[], modes: number[] | null = null): G.GpuChain => ({
    degrades: modes ? modes.map((degradeMode, k) => ({ gfxObjId: k + 1, degradeMode, minDist: 0, idealDist: 10, maxDist: 10 })) as never : null,
    levelMesh: Int32Array.from(levels), sortX: 0, sortY: 0, sortZ: 0,
  });
  const flat = { particleType: 1, startTrans: 0, finalTrans: 0, transRand: 0 };
  const why = (over: Record<string, unknown>, c: G.GpuChain = chain([0])): string => G.GPU_REASON_NAMES[G.eligibility(info({ ...flat, ...over }), c, lib).reason];

  it('one emitter for each answer', () => {
    expect(why({})).toBe('eligible');
    expect(why({}, chain([0, 0, -1], [2, 2, 1]))).toBe('eligible');
    expect(why({}, chain([3]))).toBe('eligible'); // opaque: the depth buffer orders it
    expect(why({}, chain([4]))).toBe('eligible');
    expect(why({}, chain([5]))).toBe('eligible');
    expect(why({}, chain([-1]))).toBe('no mesh');
    expect(why({}, chain([2]))).toBe('order-dependent blend');
    expect(why({ finalTrans: 1 }, chain([3]))).toBe('order-dependent blend'); // a fading part's opaque batch blends
    expect(why({ startTrans: 0.5 }, chain([3]))).toBe('order-dependent blend'); // each of the three terms on its own
    expect(why({ transRand: 0.1 }, chain([4]))).toBe('order-dependent blend');
    expect(why({}, chain([0, 1], [1, 1]))).toBe('several meshes');
    expect(why({}, chain([0, 0], [2, 5]))).toBe('several degrade modes');
    expect(why({}, chain([0, -1, 0], [1, 1, 1]))).toBe('INVALID level not last');
    expect(why({}, chain([0], [3]))).toBe('billboard mode 3 or 4');
    expect(why({}, chain([0], [4]))).toBe('billboard mode 3 or 4');
    expect(why({ lifespan: 250, lifespanRand: -6 })).toBe('lifespan of 256 s or more');
    expect(why({ lifespan: 250, lifespanRand: 5.9 })).toBe('eligible');
  });

  it('the phase is the largest the DAT ranges allow', () => {
    const swarm1 = { particleType: 5, lifespan: 2, lifespanRand: 0.5, b: { x: 1, y: -10, z: 2 } };
    expect(why({ ...swarm1, minB: -4.1, maxB: 1 })).toBe('phase over 100 radians'); // 10 * 4.1 * 2.5
    expect(why({ ...swarm1, minB: -3.9, maxB: 1 })).toBe('eligible');
    const implode = { particleType: 7, lifespan: 2, a: { x: -10, y: 500, z: 500 }, minA: 0 };
    expect(why({ ...implode, maxA: 5.1 })).toBe('phase over 100 radians');
    expect(why({ ...implode, maxA: 4.9 })).toBe('eligible');
    for (const particleType of SPIN) {
      const spin = { particleType, lifespan: 2, c: { x: 6, y: 0, z: -8 }, minC: 0 };
      expect(why({ ...spin, maxC: 5.1 })).toBe('phase over 100 radians');
      expect(why({ ...spin, maxC: 4.9 })).toBe('eligible');
    }
    expect(why({ particleType: 3, lifespan: 2, b: { x: 900, y: 900, z: 900 }, c: { x: 900, y: 0, z: 0 } })).toBe('eligible'); // no phase
  });
});

// ------------------------------------------------------------------------------------------------------------------ allocation

describe('the packing is a frame path', () => {
  it('the per-frame steps of 60 particles (all queued again) and their header allocate nothing', () => {
    const d = drawRig([{ mode: 2, to: 20 }], [0.4, 0.9, -0.3]);
    const sim = swarm(4);
    const store = new Store(sim, G.eligibility(sim.info, d.chain, d.lib));
    sim.advance(3); sim.burst(); store.upload();
    expect(sim.particles.length).toBe(60);
    const births = new S.BirthQueue(64);
    const v = new G.GpuHeaderInput();
    v.anchored = true;
    let queued = 0;
    const step = (): void => {
      v.camX += 0.001; v.decideZ -= 0.001; v.degMul = v.camX > 1 ? 0.5 : -0.5;
      store.e.uploaded = 0;
      births.count = 0;
      S.syncGpuEmitter(store.e, sim, 1, births, store.generations);
      queued = births.count;
      G.packHeader(store.headF, store.headU, 0, sim, store.plan, store.e.frame, v, 0, store.e.generation);
    };
    expect(positiveControl({ frames: 500 }).bytesPerFrame).toBeGreaterThan(100);
    const got = allocPerFrame(step, { frames: 500 });
    expect(queued).toBe(60);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(4); // one boxed double a particle would read 960
  }, 120_000);
});
