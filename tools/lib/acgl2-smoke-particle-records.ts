/**
 * Parity of particle records on the card, on a real driver (part of tools/acgl2-gl-smoke.ts).
 *
 * The real particle vertex shader runs twice on the same emitters: today's program over the instance attributes `Particles` lays out, and the
 * `particleGpu` program over the record store. Transform feedback captures gl_Position (identity view and projection: the camera-relative position),
 * v_fogRel, v_light and v_alpha of every vertex. The f64 reference is `Particles` over a twin simulation that writes its outputs in f64 (today's
 * closed forms with no 32 bit rounding), placed in JS; with a character anchor, where the two paths cut differently by design, it is `evaluateRecord`.
 */
import { Acgl2, Particles, particleHostOf, type ModelLib } from '../../packages/acgl2/src/index.js';
import { BatchTable } from '../../packages/acgl2/src/index.js';
import { PIPE_MESH_ADD_ONE } from '../../packages/acgl2/src/draw/Pipelines.js';
import { INSTANCE_FLOATS } from '../../packages/acgl2/src/particles/Particles.js';
import * as G from '../../packages/acgl2/src/particles/GpuRecords.js';
import * as S from '../../packages/acgl2/src/particles/GpuStore.js';
import { UBO_BINDING_FRAME, PARTICLE_HEAD_UNIT, PARTICLE_REC_UNIT, TEX_UNIT_ARRAY, TEX_UNIT_SURFACES } from '../../packages/acgl2/src/gl/Units.js';
import { particleFragment, particleVertex } from '../../packages/acgl2/src/shaders/particle.js';
import type { ParticleEmitterInfo } from '../../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { ParticleEmitterSim, isSpinningParticleType } from '../../packages/world-geom/src/index.js';

interface ScenarioResult { name: string; samples: never[]; ok: boolean; note?: string }
type Vec3 = [number, number, number];

const HWID = 0x01000777;
const PARAMS = { partsPerRow: 256, surfacesPerRow: 512 };
/** One triangle with no two vertices or normals alike: a wrong rotation or scale moves some corner. */
const POS = [0.5, 0, 0.1, -0.1, 0.4, 0, 0.1, -0.2, 0.6];
const NRM = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const SUN_DIR: Vec3 = [0.36, 0.48, 0.8];
const SUN = 0.5;
const AMBIENT = 0.3;
/** Captured floats per vertex: gl_Position 4, v_fogRel 4, v_light 3, v_alpha 1. */
const F = 12;
const MAX_INSTANCES = 64;

const NEAR_M = 0.0002;
/**
 * GLSL ES gives `sin` and `cos` no bound: SwiftShader's are off by 1.9e-4, a graphics card's typically by 1e-6. A term that goes through them is allowed, near
 * the origin, NEAR_M plus the driver's measured error times this many metres (the longest thing one multiplies here: a swarm radius, a vertex about its part).
 */
const TRIG_LEVER_M = 2;
const FAR_REF_M = 0.0015;
const FAR_ATTR_M = 0.005;
const LIGHT_TOL = 0.003;
const ALPHA_TOL = 0.001;

const seeded = (seed: number): (() => number) => { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };

function info(over: Record<string, unknown>): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 2, birthrate: 100, maxParticles: 8, initialParticles: 4, totalParticles: 0, totalSeconds: 0, lifespan: 4, lifespanRand: 0,
    offsetDir: { x: 0.2, y: 0.5, z: 0.8 }, minOffset: 0.4, maxOffset: 0.9,
    a: { x: 1.1, y: -0.7, z: 0.45 }, minA: 0.5, maxA: 1, b: { x: -0.35, y: 0.9, z: 0.65 }, minB: 0.5, maxB: 1, c: { x: 0.55, y: 1.3, z: -0.85 }, minC: 0.5, maxC: 1,
    startScale: 1.3, finalScale: 0.6, scaleRand: 0.2, startTrans: 0.1, finalTrans: 0.7, transRand: 0, isParentLocal: 0, hwGfxObjId: HWID, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

/** A model of one additive mesh; with `mode`, a degrade level of that billboard mode that cuts at `cut` metres, then two levels of nothing. */
function model(mode: number | null, cut: number): { lib: ModelLib; chain: ModelLib['chains'][number] } {
  const batches = new BatchTable();
  batches.push(PIPE_MESH_ADD_ONE, 0, 0, 0, 3);
  const degrades = mode === null ? null
    : [{ gfxObjId: 1, degradeMode: mode, minDist: 0, idealDist: cut, maxDist: cut }, ...[1e8, 1e9].map((to) => ({ gfxObjId: 0, degradeMode: 1, minDist: 0, idealDist: to, maxDist: to }))];
  const chain = { gfxId: HWID, degrades, levelMesh: Int32Array.from(mode === null ? [0] : [0, -1, -1]), sortX: 0.4, sortY: -0.3, sortZ: 0.9, boundsMesh: 0, key: 0, refs: 0, dead: false };
  const lib = {
    batches, meshes: [{ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0.5, radius: 1, triangles: 1 }], chains: [chain],
    objectFor: () => ({ objId: HWID, parts: [{ gfxId: HWID, chain: 0, local: new Float64Array(16), index: 0, scale: null }], key: 0, refs: 0 }),
    retainObject() { /* none */ }, releaseObject() { /* none */ },
  } as unknown as ModelLib;
  return { lib, chain: lib.chains[0] };
}

/** An emitter and its f64 twin, each adopted by a `Particles` of its own, so both take the same draws from the same random numbers. */
function pair(a: Acgl2, over: Record<string, unknown>, mode: number | null, cut: number, seed: number) {
  const { lib, chain } = model(mode, cut);
  const make = (f64: boolean): { sim: ParticleEmitterSim; parts: Particles; h: number } => {
    const sim = new ParticleEmitterSim(info(over), seeded(seed), { x: 0.3, y: -0.2, z: 1.1 });
    if (f64) {
      const n = sim.info.maxParticles;
      const s = sim as unknown as { positions: Float64Array; scales: Float64Array; alphas: Float64Array; quats: Float64Array };
      s.positions = new Float64Array(n * 3); s.scales = new Float64Array(n); s.alphas = new Float64Array(n); s.quats = new Float64Array(n * 4);
    }
    sim.frameValid = true;
    const parts = new Particles(particleHostOf(a, lib), { getFileData: () => null });
    const h = parts.adopt(sim.info as ParticleEmitterInfo, sim, true);
    parts.setAdoptedDrawn(h, true, true);
    return { sim, parts, h };
  };
  const real = make(false), ref = make(true);
  const plan = G.eligibility(real.sim.info, chain, lib);
  return {
    real, ref, plan,
    both(f: (sim: ParticleEmitterSim) => void): void { f(real.sim); f(ref.sim); },
    dispose(): void { real.parts.dispose(); ref.parts.dispose(); },
  };
}
type Pair = ReturnType<typeof pair>;

/** The parent's frame: origin, cell offset and a tilted rotation. */
function place(sim: ParticleEmitterSim, at: Vec3, q: [number, number, number, number]): void {
  const n = 1 / Math.hypot(...q);
  sim.setFrameOrigin(at[0], at[1], at[2]);
  sim.setFrameCell(1.5, 0.25, -2.5);
  sim.setFrameQuat(q[0] * n, q[1] * n, q[2] * n, q[3] * n);
}
const add = (a: Vec3, x: number, y: number, z: number): Vec3 => [a[0] + x, a[1] + y, a[2] + z];

/** Two waves of particles 1.1 s apart, then the parent moves and turns; ages 1.9 s and 0.8 s. */
function live(p: Pair, at: Vec3): void {
  p.both((s) => {
    place(s, at, [0.3, -0.45, 0.2, 0.8]);
    s.burst(); s.advance(1.1); s.burst(); s.advance(0.8);
    place(s, add(at, 1.5, 0.5, -1), [-0.25, 0.5, 0.35, 0.7]);
    s.updateOutputs();
  });
}

/** The frame's distance settings: the 2-D particle distance squared (default: so far that every particle takes its own) and Render.DegradeDistance. */
interface Lay { pd2?: number; dd?: number }

/** Lay one side out as the page does, and take the header inputs from the same measurement. */
function layout(side: Pair['real'], cam: Vec3, anchor: Vec3 | null, lay: Lay = {}): { data: Float32Array; view: G.GpuHeaderInput } {
  side.sim.updateOutputs();
  side.parts.beginFrame({ cameraPos: new Float64Array(cam), degMul: 0, degradeDistance: lay.dd ?? 0, particleDistance2dSq: lay.pd2 ?? 1e12, ...(anchor ? { anchorChar: new Float64Array(anchor) } : {}) });
  const data = side.parts.instanceData.slice(0, side.parts.instanceCount * INSTANCE_FLOATS);
  const p = side.parts as unknown as {
    byHandle: Map<number, unknown>; measure(s: unknown, e: unknown): void; emitterPositionOf(s: unknown, out: { x: number; y: number; z: number }): { x: number; y: number; z: number };
    mShared: number; mSharedDist: number; mCap: number; headingSrc: { x: number; y: number; z: number }; dview: { x: number; y: number; z: number };
  };
  const s = p.byHandle.get(side.h);
  p.measure(s, p.emitterPositionOf(s, { x: 0, y: 0, z: 0 }));
  const view = new G.GpuHeaderInput();
  [view.camX, view.camY, view.camZ] = cam;
  view.decideX = p.dview.x; view.decideY = p.dview.y; view.decideZ = p.dview.z;
  view.shared = p.mShared; view.sharedDist = p.mSharedDist; view.cap = p.mCap;
  view.headingX = p.headingSrc.x; view.headingY = p.headingSrc.y; view.headingZ = p.headingSrc.z;
  view.degradeDistance = lay.dd ?? 0; view.degMul = 0; view.anchored = anchor !== null;
  return { data, view };
}

// ------------------------------------------------------------------------------------------------------------------ the two programs and the capture

interface Program { handle: WebGLProgram; uDraw: WebGLUniformLocation | null; uPartFog: WebGLUniformLocation | null; uPass: WebGLUniformLocation | null }

const CAPTURE_FRAGMENT = '#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(0.0); }\n';

function build(gl: WebGL2RenderingContext, vertex: string, fragment: string, capture: boolean): Program {
  const handle = gl.createProgram()!;
  for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(handle, s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`particle records: ${gl.getShaderInfoLog(s)}`);
  }
  if (capture) gl.transformFeedbackVaryings(handle, ['gl_Position', 'v_fogRel', 'v_light', 'v_alpha'], gl.INTERLEAVED_ATTRIBS);
  gl.linkProgram(handle);
  if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) throw new Error(`particle records: ${gl.getProgramInfoLog(handle)}`);
  const frameBlock = gl.getUniformBlockIndex(handle, 'Frame');
  if (frameBlock !== gl.INVALID_INDEX) gl.uniformBlockBinding(handle, frameBlock, UBO_BINDING_FRAME);
  gl.useProgram(handle);
  for (const [name, unit] of [['u_surfaces', TEX_UNIT_SURFACES], ['u_tex', TEX_UNIT_ARRAY], ['u_particleRec', PARTICLE_REC_UNIT], ['u_particleHead', PARTICLE_HEAD_UNIT]] as const) {
    const l = gl.getUniformLocation(handle, name);
    if (l) gl.uniform1i(l, unit);
  }
  return { handle, uDraw: gl.getUniformLocation(handle, 'u_draw'), uPartFog: gl.getUniformLocation(handle, 'u_partFog'), uPass: gl.getUniformLocation(handle, 'u_pass') };
}

function rig(gl: WebGL2RenderingContext, a: Acgl2) {
  const buffer = (data: ArrayBufferView | number, usage: number): WebGLBuffer => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    if (typeof data === 'number') gl.bufferData(gl.ARRAY_BUFFER, data, usage); else gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    return b;
  };
  const pos = buffer(new Float32Array(POS), gl.STATIC_DRAW), nrm = buffer(new Float32Array(NRM), gl.STATIC_DRAW), uv = buffer(new Float32Array([0, 0, 1, 0, 0.5, 1]), gl.STATIC_DRAW);
  const inst = buffer(MAX_INSTANCES * INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
  const tf = buffer(MAX_INSTANCES * 3 * F * 4, gl.DYNAMIC_READ);
  const vao = (instanced: boolean): WebGLVertexArrayObject => {
    const v = gl.createVertexArray()!;
    gl.bindVertexArray(v);
    for (const [loc, b, size] of [[0, pos, 3], [1, nrm, 3], [2, uv, 2]] as const) { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); }
    if (instanced) {
      gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      for (const [loc, size, off] of [[4, 4, 0], [5, 4, 16], [6, 1, 32]] as const) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, INSTANCE_FLOATS * 4, off); gl.vertexAttribDivisor(loc, 1); }
    }
    gl.bindVertexArray(null);
    return v;
  };
  const attrVao = vao(true), recordVao = vao(false);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  const frame = (proj: number[]): void => {
    a.invalidateGlState();
    a.ubos!.update({ view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], proj, sunDir: SUN_DIR, sunColor: [SUN, SUN, SUN], ambient: [AMBIENT, AMBIENT, AMBIENT], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0 } as never, [0, 0, 0], 1, [0, 0, 0]);
  };
  /** Draw `instances` triangles of the bound state and return what each vertex came out as. */
  const capture = (p: Program, v: WebGLVertexArrayObject, head: number, instances: number): Float32Array => {
    const out = new Float32Array(instances * 3 * F);
    if (instances === 0) return out;
    gl.useProgram(p.handle); gl.bindVertexArray(v); gl.uniform2i(p.uDraw, head, 0); gl.uniform4f(p.uPartFog, 0, 0, 0, 0);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, tf);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.TRIANGLES);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, instances);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.COPY_READ_BUFFER, tf);
    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    return out;
  };
  const attributes = (data: Float32Array): void => { gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.bufferSubData(gl.ARRAY_BUFFER, 0, data); gl.bindBuffer(gl.ARRAY_BUFFER, null); };
  /** `n` points of a program with no attributes, one uniform set through `set`. */
  const points = (p: Program, n: number, set: (l: WebGLUniformLocation | null) => void, uniform: string): Float32Array => {
    const out = new Float32Array(n * F);
    gl.useProgram(p.handle); gl.bindVertexArray(recordVao); set(gl.getUniformLocation(p.handle, uniform));
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, tf);
    gl.enable(gl.RASTERIZER_DISCARD); gl.beginTransformFeedback(gl.POINTS); gl.drawArrays(gl.POINTS, 0, n); gl.endTransformFeedback(); gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null); gl.bindVertexArray(null);
    gl.bindBuffer(gl.COPY_READ_BUFFER, tf); gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out); gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    return out;
  };
  return { frame, capture, points, attributes, attrVao, recordVao };
}
type Rig = ReturnType<typeof rig>;

// ------------------------------------------------------------------------------------------------------------------ the comparison

function qrot(q: ArrayLike<number>, o: number, v: Vec3): Vec3 {
  const x = q[o], y = q[o + 1], z = q[o + 2], w = q[o + 3];
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

/** What the vertex shader must give for one instance `[posScale 4, quat 4, alpha]`, in f64: the same layout as the capture. */
function expected(data: ArrayLike<number>, at: number): Float64Array {
  const out = new Float64Array(3 * F);
  for (let k = 0; k < 3; k++) {
    const p = qrot(data, at + 4, [POS[k * 3] * data[at + 3], POS[k * 3 + 1] * data[at + 3], POS[k * 3 + 2] * data[at + 3]]);
    const n = qrot(data, at + 4, [NRM[k * 3], NRM[k * 3 + 1], NRM[k * 3 + 2]]);
    const len = Math.hypot(...n);
    const lit = Math.min(1, AMBIENT + SUN * Math.max(0, Math.min(1, (n[0] * SUN_DIR[0] + n[1] * SUN_DIR[1] + n[2] * SUN_DIR[2]) / len)));
    out.set([p[0] + data[at], p[1] + data[at + 1], p[2] + data[at + 2], 1, p[0] + data[at], p[1] + data[at + 1], p[2] + data[at + 2], 1, lit, lit, lit, data[at + 8]], k * F);
  }
  return out;
}

/** The largest differences; `label` names the case being compared and `worst` the one with the largest record-f64 position difference. */
export interface Errors { recRef: number; recAttr: number; attrRef: number; light: number; alpha: number; drawn: number; cut: number; broken: string[]; label: string; worst: string }
const noErrors = (): Errors => ({ recRef: 0, recAttr: 0, attrRef: 0, light: 0, alpha: 0, drawn: 0, cut: 0, broken: [], label: '', worst: '' });
function farthest(into: Errors, d: number): void { if (d > into.recRef) { into.recRef = d; into.worst = into.label; } }

/** Position (gl_Position.xyz and v_fogRel.xyz, metres), light and opacity: the largest difference over the three vertices of one instance. */
function diff(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): { pos: number; light: number; alpha: number } {
  let pos = 0, light = 0, alpha = 0;
  for (let k = 0; k < 3; k++) {
    const x = ao + k * F, y = bo + k * F;
    for (const i of [0, 1, 2, 4, 5, 6]) pos = Math.max(pos, Math.abs(a[x + i] - b[y + i]));
    for (const i of [8, 9, 10]) light = Math.max(light, Math.abs(a[x + i] - b[y + i]));
    alpha = Math.max(alpha, Math.abs(a[x + 11] - b[y + 11]));
  }
  return { pos, light, alpha };
}
/** A dead, stale or cut slot: every corner on the one point outside the clip volume. */
const gone = (rec: Float32Array, at: number): boolean => [0, 1, 2].every((k) => rec[at + k * F] === 0 && rec[at + k * F + 1] === 0 && rec[at + k * F + 2] === 2 && rec[at + k * F + 3] === 1);

interface Run { r: Rig; gl: WebGL2RenderingContext; a: Acgl2; store: S.GpuStore; attr: Program; record: Program }

/** One frame of one pair through both paths, added into `into`. `instances` draws that many slots (default: the emitter's live ones). */
function compare(run: Run, p: Pair, e: S.GpuEmitter, cam: Vec3, into: Errors, opts: { anchor?: Vec3; instances?: number; lay?: Lay; after?: () => void } = {}): void {
  const { r, store } = run;
  const anchor = opts.anchor ?? null;
  const { data, view } = layout(p.real, cam, anchor, opts.lay);
  const ref = layout(p.ref, cam, anchor, opts.lay).data;
  r.frame([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  store.beginFrame();
  const head = store.write(e, p.real.sim, 1, p.plan, view);
  opts.after?.(); // another emitter written after this one, in the same frame
  store.flush();
  if (head < 0) { into.broken.push(`write refused (${store.reason || p.plan.reason})`); return; }
  store.bind();
  const instances = opts.instances ?? p.real.sim.liveSlots;
  const rec = r.capture(run.record, r.recordVao, head + 1, instances);
  r.attributes(data);
  const count = data.length / INSTANCE_FLOATS;
  const attr = r.capture(run.attr, r.attrVao, 0, count);

  const sim = p.real.sim;
  const bySlot = new Map(sim.particles.map((q) => [q.slot, q]));
  for (let slot = 0; slot < instances; slot++) if (!bySlot.has(slot) && !gone(rec, slot * 3 * F)) into.broken.push(`slot ${slot} holds no particle and draws`);

  if (anchor) {
    // the reference is evaluateRecord over words of this frame's own packing
    const size = e.size, shadow = new S.GpuEmitter(), births = new S.BirthQueue(size), generations = new S.GenerationCounter();
    S.attachGpuEmitter(shadow, sim, 0, size, generations);
    shadow.frame.set(e.frame);
    S.syncGpuEmitter(shadow, sim, 1, births, generations);
    const recF = new Float32Array(size * G.RECORD_WORDS), recU = new Uint32Array(recF.buffer), headF = new Float32Array(G.HEADER_WORDS), headU = new Uint32Array(headF.buffer), out = new Float64Array(G.EV_WORDS);
    for (let i = 0; i < births.count; i++) recU.set(births.u32.subarray(i * S.BIRTH_WORDS + 1, (i + 1) * S.BIRTH_WORDS), births.u32[i * S.BIRTH_WORDS] * G.RECORD_WORDS);
    G.packHeader(headF, headU, 0, sim, p.plan, shadow.frame, view, 0, shadow.generation);
    let drawn = 0;
    for (const q of sim.particles) {
      const shown = G.evaluateRecord(recF, recU, q.slot * G.RECORD_WORDS, headF, headU, 0, out);
      if (shown === gone(rec, q.slot * 3 * F)) { into.broken.push(`slot ${q.slot}: card ${shown ? 'cuts' : 'draws'} what evaluateRecord ${shown ? 'draws' : 'cuts'}`); continue; }
      if (!shown) { into.cut++; continue; }
      drawn++;
      const d = diff(rec, q.slot * 3 * F, expected(out, 0), 0);
      farthest(into, d.pos); into.light = Math.max(into.light, d.light); into.alpha = Math.max(into.alpha, d.alpha);
    }
    into.drawn += drawn;
    if (count > drawn) into.broken.push(`today's path draws ${count}, the records only ${drawn}`);
    return;
  }

  if (ref.length !== data.length) { into.broken.push(`reference draws ${ref.length / INSTANCE_FLOATS}, today's path ${count}`); return; }
  let k = 0;
  for (const q of sim.particles) {
    if (gone(rec, q.slot * 3 * F)) { into.cut++; continue; }
    if (k < count) {
      const want = expected(ref, k * INSTANCE_FLOATS);
      const vsRef = diff(rec, q.slot * 3 * F, want, 0), vsAttr = diff(rec, q.slot * 3 * F, attr, k * 3 * F), attrRef = diff(attr, k * 3 * F, want, 0);
      farthest(into, vsRef.pos); into.recAttr = Math.max(into.recAttr, vsAttr.pos); into.attrRef = Math.max(into.attrRef, attrRef.pos);
      into.light = Math.max(into.light, vsRef.light, vsAttr.light); into.alpha = Math.max(into.alpha, vsRef.alpha, vsAttr.alpha);
    }
    k++;
  }
  into.drawn += k;
  if (k !== count) into.broken.push(`the records draw ${k} particles, today's path ${count}`);
}

const within = (e: Errors, far: boolean, near = NEAR_M): boolean => e.broken.length === 0 && e.drawn > 0 && e.recRef <= (far ? FAR_REF_M : near) && e.recAttr <= (far ? FAR_ATTR_M : near) && e.light <= LIGHT_TOL && e.alpha <= ALPHA_TOL;
const mm = (m: number): string => (m * 1000).toFixed(4);
const say = (e: Errors): string => `largest mm: record-f64 ${mm(e.recRef)}, record-attribute ${mm(e.recAttr)}, attribute-f64 ${mm(e.attrRef)}; light ${e.light.toFixed(5)}, alpha ${e.alpha.toFixed(5)}; ${e.drawn} drawn, ${e.cut} cut${e.worst ? `; worst: ${e.worst}` : ''}${e.broken.length ? `; ${e.broken.length} broken, first: ${e.broken[0]}` : ''}`;

/** The motion shape of a particle type, and one wrong term of it for the control. */
const POLYNOMIAL = [0, 1, 2, 3, 4, 6, 8, 9, 10, 11, 12, 13];
const SHAPES: ReadonlyArray<{ name: string; types: number[]; trig: boolean; term: string; wrong: string }> = [
  { name: 'polynomial', types: POLYNOMIAL.filter((t) => !isSpinningParticleType(t)), trig: false, term: 'p = v2 * s + v1 * t + p0;', wrong: 'p = v2 * t + v1 * t + p0;' },
  { name: 'polynomial with spin', types: POLYNOMIAL.filter((t) => isSpinningParticleType(t)), trig: true, term: 'halfAngle = -rate * t / 2.0', wrong: 'halfAngle = rate * t / 2.0' },
  { name: 'swarm', types: [5], trig: true, term: 'sin(v2.y * t)', wrong: 'cos(v2.y * t)' },
  { name: 'implode', types: [7], trig: true, term: 'v3 * c + v1 * tt + p0', wrong: 'v3 * c + v1 * t + p0' },
];
const ORIGINS: ReadonlyArray<{ name: string; at: Vec3; far: boolean }> = [{ name: 'near the origin', at: [10, 20, 0], far: false }, { name: 'at 49,000 m', at: [49000, 49000, 40], far: true }];
/** null: no degrade table (never cut, no billboard); else the level's billboard mode, which also cuts. */
const MODES: ReadonlyArray<number | null> = [null, 1, 2, 5];
const CUT_M = 6;

function parity(run: Run, trigError: number): ScenarioResult[] {
  const results: ScenarioResult[] = [];
  const withTrig = NEAR_M + TRIG_LEVER_M * trigError;
  const line = (name: string, ok: boolean, note: string): void => { results.push({ name: `particle records: ${name}`, samples: [], ok, note }); };
  const one = (over: Record<string, unknown>, mode: number | null, at: Vec3, into: Errors, anchored: boolean): void => {
    const p = pair(run.a, over, mode, CUT_M, 11 + (over.particleType as number));
    if (p.plan.reason !== G.GPU_OK) { into.broken.push(`type ${over.particleType}: not eligible (${G.GPU_REASON_NAMES[p.plan.reason]})`); p.dispose(); return; }
    live(p, at);
    const e = new S.GpuEmitter();
    into.label = `type ${over.particleType} local ${over.isParentLocal ?? 0} mode ${mode}`;
    // with an anchor the cut is measured from the character, FX_GAP_M nearer than it is: the character stands farther out, so that the cut still takes some
    compare(run, p, e, add(at, 3, -4, 2), into, anchored ? { anchor: add(at, 7, -9.5, 4.5) } : {});
    run.store.release(e);
    p.dispose();
  };

  for (const origin of ORIGINS) {
    const cutBy = new Map<number, [number, number]>();
    for (const shape of SHAPES) {
      const into = noErrors(), near = shape.trig ? withTrig : NEAR_M;
      const limit = origin.far ? `${mm(FAR_REF_M)} mm from f64, ${mm(FAR_ATTR_M)} mm from the attribute path` : `${mm(near)} mm`;
      for (const type of shape.types) for (const local of [0, 1]) for (const mode of MODES) {
        const before = [into.drawn, into.cut];
        one({ particleType: type, isParentLocal: local }, mode, origin.at, into, false);
        if (mode !== null) { const c = cutBy.get(mode) ?? [0, 0]; cutBy.set(mode, [c[0] + into.drawn - before[0], c[1] + into.cut - before[1]]); }
      }
      line(`${origin.name}, ${shape.name} (types ${shape.types.join(' ')}; world frame and parent-local; no billboard, modes 1 2 5), within ${limit}`, within(into, origin.far, near), say(into));
    }
    line(`${origin.name}: every billboard mode with a degrade table has particles on both sides of its cut`, [...cutBy.values()].every(([d, c]) => d > 0 && c > 0), [...cutBy].map(([m, [d, c]]) => `mode ${m}: ${d} drawn, ${c} cut`).join('; '));
    const held = noErrors();
    for (const type of [2, 5, 7]) for (const mode of [1, 2, 5]) one({ particleType: type }, mode, origin.at, held, true);
    line(`${origin.name}: with a character anchor the card cuts what evaluateRecord cuts, and draws at least what today's path draws`, held.broken.length === 0 && held.cut > 0 && held.drawn > 0 && held.recRef <= (origin.far ? FAR_REF_M : withTrig) && held.light <= LIGHT_TOL && held.alpha <= ALPHA_TOL, say(held));
  }
  return results;
}

/** What this driver's `highp` sine and cosine are worth: GLSL ES gives no bound, and the swarm, implode and spin terms are only as good. */
function trig(run: Run): { error: number; result: ScenarioResult } {
  const { gl } = run;
  const program = build(gl, `#version 300 es
precision highp float;
uniform float u_step;
out vec4 v_fogRel;
out vec3 v_light;
out float v_alpha;
void main() { float x = float(gl_VertexID) * u_step; gl_Position = vec4(x, sin(x), cos(x), 1.0); v_fogRel = vec4(0.0); v_light = vec3(0.0); v_alpha = 0.0; }
`, CAPTURE_FRAGMENT, true);
  const n = 192, step = 0.1, out = run.r.points(program, n, (u) => gl.uniform1f(u, step), 'u_step');
  let worst = 0;
  for (let i = 0; i < n; i++) { const x = out[i * F]; worst = Math.max(worst, Math.abs(out[i * F + 1] - Math.sin(x)), Math.abs(out[i * F + 2] - Math.cos(x))); }
  // a driver worse than 1e-3 is not one to widen a limit for
  return { error: worst, result: { name: 'particle records: this driver\'s highp sin and cos over 0 .. 19 rad (they widen the near limit of the terms that use them)', samples: [], ok: worst < 1e-3, note: `largest difference from f64 ${worst.toExponential(2)}` } };
}

/** Slots over time: dead, reused, re-anchored, re-epoched, in a grown store, after a lost context. Near the origin. */
function slotCases(run: Run): ScenarioResult[] {
  const results: ScenarioResult[] = [];
  const line = (name: string, ok: boolean, note: string): void => { results.push({ name: `particle records: ${name}`, samples: [], ok, note }); };
  const at: Vec3 = [10, 20, 0], cam: Vec3 = [13, 16, 2];
  const e = new S.GpuEmitter();
  const fresh = (over: Record<string, unknown>, seed: number): Pair => pair(run.a, { particleType: 2, ...over }, null, CUT_M, seed);

  { // dead slots: particles past their lifespan that the simulation has not removed yet, and slots never written
    const p = fresh({ lifespanRand: 1.5 }, 5), into = noErrors();
    live(p, at);
    compare(run, p, e, cam, noErrors());
    p.both((s) => s.advance(2.2));
    p.real.sim.updateOutputs();
    const view = layout(p.real, cam, null).view;
    run.r.frame([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    run.store.beginFrame();
    const head = run.store.write(e, p.real.sim, 1, p.plan, view);
    run.store.flush(); run.store.bind();
    const rec = run.r.capture(run.record, run.r.recordVao, head + 1, e.size);
    const alive = new Set(p.real.sim.particles.filter((q) => p.real.sim.elapsedTime - q.birth < q.lifespan).map((q) => q.slot));
    for (let slot = 0; slot < e.size; slot++) { if (gone(rec, slot * 3 * F) === alive.has(slot)) into.broken.push(`slot ${slot}`); else if (alive.has(slot)) into.drawn++; else into.cut++; }
    line('a dead slot and a slot never written draw nothing', into.broken.length === 0 && alive.size > 0 && alive.size < p.real.sim.particles.length, `${into.drawn} drawn, ${into.cut} collapsed of ${e.size} slots, ${p.real.sim.particles.length - alive.size} of them past their lifespan${into.broken.length ? `; wrong: ${into.broken.join(', ')}` : ''}`);
    run.store.release(e);
    p.dispose();
  }
  { // a reused block: eight records of one emitter, then another with two particles takes the block
    const first = fresh({ initialParticles: 8 }, 6), second = fresh({ initialParticles: 2 }, 7), into = noErrors();
    first.both((s) => { place(s, at, [0, 0, 0, 1]); s.burst(); s.updateOutputs(); });
    compare(run, first, e, cam, noErrors());
    const base = e.base;
    run.store.release(e);
    second.both((s) => { place(s, at, [0, 0, 0, 1]); s.burst(); s.updateOutputs(); });
    const f = new S.GpuEmitter();
    compare(run, second, f, cam, into, { instances: 8 });
    line('a reused block shows none of the old records (old generation)', f.base === base && within(into, false) && into.drawn === 2 && into.cut === 0, `block ${f.base} (was ${base}); ${say(into)}`);
    run.store.release(f);
    first.dispose(); second.dispose();
  }
  // Particles uploaded before the rebase are still alive across it: only a second upload of them can draw them afterwards.
  for (const c of [{ name: 're-anchor', move: 1100, wait: 0 }, { name: 're-epoch', move: 0, wait: G.EPOCH_LIMIT_S }]) {
    const p = fresh({ initialParticles: 2 }, 8), into = noErrors();
    live(p, at);
    compare(run, p, e, cam, noErrors());
    // to just before the epoch limit with a new burst (for the re-anchor: no wait, the first two waves are still alive)
    if (c.wait > 0) p.both((s) => { s.advance(c.wait); s.stepActive(); s.burst(); s.updateOutputs(); });
    compare(run, p, e, cam, noErrors());
    const generation = e.generation, uploaded = e.uploaded, anchor = [e.frame[0], e.frame[G.FRAME_EPOCH]];
    p.both((s) => { s.advance(c.wait > 0 ? 1.5 : 0.5); s.stepActive(); place(s, add(at, c.move, 0, 0), [0, 0, 0, 1]); s.burst(); s.advance(0.1); s.updateOutputs(); });
    compare(run, p, e, add(cam, c.move, 0, 0), into);
    const moved = c.move !== 0 ? e.frame[0] !== anchor[0] : e.frame[G.FRAME_EPOCH] !== anchor[1];
    const kept = p.real.sim.particles.filter((q) => q.serial <= uploaded).length;
    line(`after a ${c.name} every live record is sent again under a new generation`, within(into, false) && moved && kept > 0 && e.generation !== generation, `generation ${generation} -> ${e.generation}, ${kept} particles alive across it; ${say(into)}`);
    run.store.release(e);
    p.dispose();
  }
  { // a grown store: the second emitter does not fit, the texture doubles, the first's records are sent again
    const store = new S.GpuStore(run.gl, run.a.cache, { slots: 16, maxSlots: 64 });
    const small: Run = { ...run, store };
    const p = fresh({ maxParticles: 9 }, 9), q = fresh({ maxParticles: 9 }, 10), into = noErrors();
    live(p, at); live(q, at);
    const g = new S.GpuEmitter(), h = new S.GpuEmitter();
    compare(small, p, g, cam, noErrors());
    const before = store.stats.capacity;
    const view = layout(q.real, cam, null).view;
    compare(small, p, g, cam, into, { after: () => void store.write(h, q.real.sim, 2, q.plan, view) }); // g is written, then h grows the store
    const second = noErrors();
    compare(small, q, h, cam, second);
    line('a grown store draws the same, the emitter written before the growth and the one that caused it', store.stats.capacity === 32 && before === 16 && within(into, false) && within(second, false), `capacity ${before} -> ${store.stats.capacity}; first: ${say(into)}; second: ${say(second)}`);
    store.dispose();
    p.dispose(); q.dispose();
  }
  { // a lost context (simulated: the store forgets its GL objects)
    const p = fresh({}, 12), into = noErrors();
    live(p, at);
    compare(run, p, e, cam, noErrors());
    run.store.contextLost();
    compare(run, p, e, cam, into);
    line('after a lost context the store is made again and every live record sent again', within(into, false), say(into));
    run.store.release(e);
    p.dispose();
  }
  return results;
}

/** The distance rules a near, per-particle frame never runs: the shared points (the emitter's, the land cell's), a degrade distance and the cap. Each case says it has its setting. */
function distanceCases(run: Run): ScenarioResult[] {
  const results: ScenarioResult[] = [];
  const line = (name: string, ok: boolean, note: string): void => { results.push({ name: `particle records: ${name}`, samples: [], ok, note }); };
  const at: Vec3 = [10, 20, 0];
  const e = new S.GpuEmitter();
  const made = (cut: number, mode = 1): { p: Pair; origin: Vec3 } => {
    const p = pair(run.a, { particleType: 2 }, mode, cut, 21);
    live(p, at);
    const o = p.real.sim.frameOrigin;
    return { p, origin: [o.x, o.z, o.y] }; // render axes
  };
  // billboards for the shared cases: the shared point is also what a particle faces
  const one = (name: string, cut: number, offset: Vec3, lay: Lay, has: (view: G.GpuHeaderInput, p: Pair, cam: Vec3) => string, mode = 2): void => {
    const { p, origin } = made(cut, mode), into = noErrors();
    const cam = add(origin, ...offset);
    const view = layout(p.real, cam, null, lay).view;
    const missing = has(view, p, cam);
    compare(run, p, e, cam, into, { lay });
    line(name, missing === '' && within(into, false, NEAR_M), `${missing ? `the case lacks its setting: ${missing}; ` : ''}${say(into)}`);
    run.store.release(e);
    p.dispose();
  };
  one('the emitter\'s shared distance and heading', 100, [6, 3, 4], { pd2: 1 }, (v) => (v.shared === 1 ? '' : `shared ${v.shared}`));
  one('the land cell\'s shared distance and heading', 200, [80, 5, 0], {}, (v) => (v.shared === 2 ? '' : `shared ${v.shared}`));
  one('a degrade distance moves the cut', 6, [6, 3, 4], { dd: 4 }, (v, p, cam) => {
    const plain = layout(p.real, cam, null).data.length, moved = layout(p.real, cam, null, { dd: 4 }).data.length;
    return v.degradeDistance === 4 && plain !== moved ? '' : `degradeDistance ${v.degradeDistance}, today's path draws ${moved / INSTANCE_FLOATS} with it and ${plain / INSTANCE_FLOATS} without`;
  }, 1);

  { // the cap: an anchored frame just past the particle distance, the emitter not yet switched to the shared one, so a particle farther than it is judged at the emitter's distance
    const off: Vec3 = [-8, 1, 0], pd2 = 100, lay = { pd2 };
    const inside: Vec3 = [-3, 1, 0], edge: Vec3 = [-10.5, 1, 0]; // behind the particles: they fly towards +x
    const probe = made(1000);
    layout(probe.p.real, add(probe.origin, ...off), add(probe.origin, ...inside), lay);
    const capDist = layout(probe.p.real, add(probe.origin, ...off), add(probe.origin, ...edge), lay).view.cap;
    probe.p.dispose();
    let done = false, note = `no cut made the cap bind (the emitter's distance ${capDist})`;
    for (let cut = 0.5; cut < 30 && !done && capDist < 1e9; cut += 0.1) {
      const { p, origin } = made(cut), into = noErrors();
      const cam = add(origin, ...off), anchor = add(origin, ...edge);
      layout(p.real, cam, add(origin, ...inside), lay); layout(p.ref, cam, add(origin, ...inside), lay);
      const view = layout(p.real, cam, anchor, lay).view;
      compare(run, p, e, cam, into, { anchor, lay });
      // the same words with and without the cap: it binds when they give another set of particles
      const size = e.size, recF = new Float32Array(size * G.RECORD_WORDS), recU = new Uint32Array(recF.buffer), births = new S.BirthQueue(size);
      const shadow = new S.GpuEmitter();
      S.attachGpuEmitter(shadow, p.real.sim, 0, size, new S.GenerationCounter());
      shadow.frame.set(e.frame);
      S.syncGpuEmitter(shadow, p.real.sim, 1, births, new S.GenerationCounter());
      for (let i = 0; i < births.count; i++) recU.set(births.u32.subarray(i * S.BIRTH_WORDS + 1, (i + 1) * S.BIRTH_WORDS), births.u32[i * S.BIRTH_WORDS] * G.RECORD_WORDS);
      const headF = new Float32Array(G.HEADER_WORDS), headU = new Uint32Array(headF.buffer), out = new Float64Array(G.EV_WORDS);
      const shown = (cap: number): string => {
        const was = view.cap;
        view.cap = cap;
        G.packHeader(headF, headU, 0, p.real.sim, p.plan, shadow.frame, view, 0, shadow.generation);
        view.cap = was;
        return p.real.sim.particles.map((q) => (G.evaluateRecord(recF, recU, q.slot * G.RECORD_WORDS, headF, headU, 0, out) ? '1' : '0')).join('');
      };
      note = `no cut made the cap bind (the emitter's distance ${capDist}; shared ${view.shared}, cap ${view.cap}, at cut ${cut.toFixed(1)}: ${shown(view.cap)} against ${shown(1e30)})`;
      if (view.shared === 0 && view.anchored && shown(view.cap) !== shown(1e30)) {
        done = into.broken.length === 0 && into.recRef <= NEAR_M && into.light <= LIGHT_TOL;
        note = `cap ${view.cap.toFixed(3)} m, with it ${shown(view.cap)}, without ${shown(1e30)}; ${say(into)}`;
      }
      run.store.release(e);
      p.dispose();
    }
    line('a binding cap: the card judges a far particle at the emitter\'s distance', done, note);
  }
  return results;
}

/**
 * The record program's own attribute path (`u_draw.x` = 0), which every emitter that is not on records is drawn with once the store is on: what today's program gives,
 * with the record textures' units (16 and 17) empty.
 */
function attributeCase(run: Run): ScenarioResult[] {
  const { gl, r, a } = run;
  for (const unit of [PARTICLE_REC_UNIT, PARTICLE_HEAD_UNIT]) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, null); }
  a.invalidateGlState();
  const at: Vec3 = [10, 20, 0], cam: Vec3 = [13, 16, 2];
  let worst = 0, drawn = 0, turned = 0;
  for (const type of [2, 5, 4]) {
    const p = pair(a, { particleType: type }, 1, 1000, 31);
    live(p, at);
    const data = layout(p.real, cam, null).data, count = data.length / INSTANCE_FLOATS;
    r.frame([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    r.attributes(data);
    const want = r.capture(run.attr, r.attrVao, 0, count), got = r.capture(run.record, r.attrVao, 0, count);
    for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(want[i] - got[i]));
    for (let i = 0; i < count; i++) if (Math.abs(data[i * INSTANCE_FLOATS + 7]) < 0.999) turned++;
    drawn += count;
    p.dispose();
  }
  const error = gl.getError();
  return [{ name: 'particle records: with u_draw.x = 0 the record program gives what today\'s program gives, its record units empty', samples: [], ok: drawn > 0 && turned > 0 && worst <= 1e-6 && error === 0, note: `${drawn} instances (${turned} turned), largest difference ${worst}, GL error 0x${error.toString(16)}` }];
}

/** One additive emitter drawn both ways with the real fragment shader: the same picture. */
function pixelCase(run: Run, size: number): ScenarioResult[] {
  const { gl, r } = run;
  const at: Vec3 = [10, 20, 0], cam: Vec3 = [11.5, 20.5, 8];
  const surfaces = gl.createTexture()!, array = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0 + TEX_UNIT_SURFACES);
  gl.bindTexture(gl.TEXTURE_2D, surfaces);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 2, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.FLOAT, new Float32Array([0, 0, 0, 0, 0, 0, 0, 1])); // layer 0, additive
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.activeTexture(gl.TEXTURE0 + TEX_UNIT_ARRAY);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, array);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([200, 120, 60, 255]));
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);

  const attr = build(gl, particleVertex(PARAMS), particleFragment(PARAMS), false);
  const record = build(gl, particleVertex({ ...PARAMS, particleGpu: true }), particleFragment(PARAMS), false);
  const p = pair(run.a, { particleType: 2, startScale: 2, finalScale: 1.5 }, 2, 1000, 13);
  live(p, at);
  const { data, view } = layout(p.real, cam, null);
  r.frame([0.2, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
  const e = new S.GpuEmitter();
  run.store.beginFrame();
  const head = run.store.write(e, p.real.sim, 1, p.plan, view);
  run.store.flush(); run.store.bind();
  r.attributes(data);

  const picture = (program: Program, vao: WebGLVertexArrayObject, draw: number, instances: number): Uint8Array => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, size, size);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST); gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.useProgram(program.handle); gl.bindVertexArray(vao); gl.uniform2i(program.uDraw, draw, 0); gl.uniform4f(program.uPartFog, 0, 0, 0, 0); gl.uniform1i(program.uPass, 1);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, instances);
    gl.disable(gl.BLEND); gl.bindVertexArray(null);
    const buf = new Uint8Array(size * size * 4);
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  };
  const a = picture(attr, r.attrVao, 0, data.length / INSTANCE_FLOATS);
  const b = picture(record, r.recordVao, head + 1, p.real.sim.liveSlots);
  let worst = 0, litA = 0, litB = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(a[i + k] - b[i + k]));
    if (a[i] > 0) litA++;
    if (b[i] > 0) litB++;
  }
  run.store.release(e);
  p.dispose();
  run.a.invalidateGlState();
  return [{ name: 'particle records: an additive emitter drawn from records is the picture the attribute path draws, within 1/255', samples: [], ok: head >= 0 && litA > 20 && worst <= 1, note: `${litA} and ${litB} lit pixels, largest channel difference ${worst}` }];
}

/** Every case. `a` is an Acgl2 on `gl` (its Frame block and state cache are used); the canvas is `size` x `size`. */
export function particleRecordCases(gl: WebGL2RenderingContext, a: Acgl2, size: number): ScenarioResult[] {
  const results: ScenarioResult[] = [];
  const store = new S.GpuStore(gl, a.cache);
  results.push({ name: 'particle records: the store passes its gate and self-check on this driver', samples: [], ok: store.usable, note: store.reason || 'usable' });
  if (!store.usable) return results;
  const r = rig(gl, a);
  const gpu = particleVertex({ ...PARAMS, particleGpu: true });
  const attr = build(gl, particleVertex(PARAMS), CAPTURE_FRAGMENT, true);
  const run: Run = { r, gl, a, store, attr, record: build(gl, gpu, CAPTURE_FRAGMENT, true) };
  const sincos = trig(run);
  results.push(sincos.result, ...attributeCase(run), ...parity(run, sincos.error), ...distanceCases(run), ...slotCases(run), ...pixelCase(run, size));

  // one wrong term per motion shape: the same comparison must fail, so a check that compared nothing cannot pass
  for (const shape of SHAPES) {
    const found = gpu.split(shape.term).length - 1;
    const wrong: Run = { ...run, record: build(gl, gpu.replace(shape.term, shape.wrong), CAPTURE_FRAGMENT, true) };
    const p = pair(a, { particleType: shape.types.includes(3) ? 3 : shape.types[0] }, null, CUT_M, 14), into = noErrors(), e = new S.GpuEmitter();
    live(p, ORIGINS[0].at);
    compare(wrong, p, e, add(ORIGINS[0].at, 3, -4, 2), into);
    results.push({ name: `particle records: control - a wrong ${shape.name} term fails the comparison`, samples: [], ok: found === 1 && into.drawn > 0 && !within(into, false) && into.recRef > 0.01, note: `term found ${found} time(s); ${say(into)}` });
    store.release(e);
    p.dispose();
  }
  const error = gl.getError();
  results.push({ name: 'particle records: no GL error', samples: [], ok: error === 0, note: `0x${error.toString(16)}` });
  store.dispose();
  a.invalidateGlState();
  // The start as the game makes it with the switch on: the whole program family, the `particle` program reading records, on this driver.
  const whole = new Acgl2({ gl, particleRecords: true });
  const linked = whole.finishPrograms();
  results.push({ name: 'particle records: a whole acgl2 asked for records links every program and keeps the store', samples: [], ok: linked === null && whole.health.ok && whole.particleStore?.usable === true, note: `${linked ?? 'linked'}; store ${whole.particleStore?.usable ? 'usable' : whole.particleStore?.reason}` });
  whole.dispose();
  a.invalidateGlState();
  return results;
}
