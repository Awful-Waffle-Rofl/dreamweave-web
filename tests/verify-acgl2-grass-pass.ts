/**
 * Enhanced passive grass (PoC), the pass and its wiring in Acgl2: off is nothing, what the GL receives when it is on, the lazy program set, a link failure, release, context loss.
 *
 * The program's pixels are not run here (vitest never compiles GLSL for real): the shader text is pinned in tests/verify-acgl2-grass-shader.ts and the real compile is
 * `tools/glsl-compile-check.ts` (provider acgl2, which lists the grass program). What IS pinned here is what the renderer hands the program: the draw arguments, the uniform values the frame's
 * input and camera produce, the block upload, and when each happens.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  GRASS_BLOCK_FLOATS, GRASS_DEFAULTS, GRASS_MAX_RADIUS_M, UBO_BINDING_GRASS, type GrassFieldApi, type GrassInput, type GrassTerrainSource,
} from '../packages/acgl2/src/grass/contract.js';
import { GRASS_MIN_DENSITY, GrassPass, grassLattice, type GrassLattice } from '../packages/acgl2/src/grass/GrassPass.js';
import { GRASS_MAX_INSTANCES, GRASS_VERTS_PER_BLADE } from '../packages/acgl2/src/shaders/grass.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 } as never;
const input = (patch: Partial<GrassInput> = {}): GrassInput => ({ ...GRASS_DEFAULTS, timeSec: 12.5, ...patch });
/** Frames over a fresh rig; `grass` is called per frame index (undefined = the frame carries no grass key). */
function session(opts: { cam?: [number, number, number]; fake?: Parameters<typeof rig>[1] } = {}) {
  const r = rig({}, opts.fake ?? {});
  const run = (extra: Record<string, unknown> = {}, cam = opts.cam ?? [30, 5, 20]) => {
    const from = r.fake.log.length;
    r.a.beginFrame({ ...frame(cam), ...extra });
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    return r.fake.since(from);
  };
  return { r, run };
}
const grassDraws = (calls: ReturnType<ReturnType<typeof session>['run']>) => calls.filter((c) => c.name === 'drawArraysInstanced');
const blockUploads = (calls: ReturnType<ReturnType<typeof session>['run']>) => calls.filter((c) => c.name === 'bufferSubData' && (c.args[2] as Float32Array).length === GRASS_BLOCK_FLOATS);
const lastUniform = (calls: ReturnType<ReturnType<typeof session>['run']>, name: 'uniform4fv' | 'uniform4iv') => Array.from(calls.filter((c) => c.name === name).slice(-1)[0].args[1] as ArrayLike<number>);

describe('off is nothing', () => {
  it('a frame without `grass`, with `grass: null` and the grass key never set: no grass program compiled, no block, no grass GL call, no counters', () => {
    const a = session(); const b = session(); const c = session();
    const none = a.run({}), nul = b.run({ grass: null });
    for (let i = 0; i < 3; i++) { a.run({}); b.run({ grass: null }); c.run({}); }
    for (const s of [a, b, c]) {
      expect(s.r.a.grassStats).toBeNull();
      expect(s.r.a.grassProgramFailure).toBeNull();
      expect(s.r.fake.shaderSources().some((t) => t.includes('g_vtx'))).toBe(false);
      expect(s.r.fake.count('drawArraysInstanced')).toBe(0);
      expect(s.r.fake.log.some((x) => x.name === 'getUniformLocation' && (x.args[1] === 'u_gI' || x.args[1] === 'u_g'))).toBe(false);
      expect(s.r.fake.log.some((x) => x.name === 'bindBufferBase' && x.args[1] === UBO_BINDING_GRASS)).toBe(false);
      expect(s.r.fake.log.some((x) => x.name === 'bufferData' && x.args[1] === GRASS_BLOCK_FLOATS * 4)).toBe(false);
    }
    // the absent key and the null key are the same frame, call for call
    expect(none.map((x) => x.name)).toEqual(nul.map((x) => x.name));
  });
  it('a frame that does not ask never even calls the grass step (the call itself cost 43 bytes a frame in the young-generation probes); asking, or an alive pass to release, does', () => {
    const { r, run } = session();
    const seen = { n: 0 };
    const priv = r.a as unknown as { grassFrame: (f: unknown, w: unknown) => void };
    const real = priv.grassFrame.bind(r.a);
    priv.grassFrame = (f, w) => { seen.n++; real(f, w); };
    run({}); run({ grass: null });
    expect(seen.n).toBe(0);
    run({ grass: input() }); run({ grass: input() });
    expect(seen.n).toBe(2);
    run({}); // stops asking while the pass is alive: the step runs once to release it
    expect(seen.n).toBe(3);
    expect(r.a.grassStats).toBeNull();
    run({});
    expect(seen.n).toBe(3);
  });
  it('the grass program is not in the standard family (a build that never asks has the programs it always had)', () => {
    expect(programSources({ partsPerRow: 256, surfacesPerRow: 512 }).some((s) => s.name === 'grass')).toBe(false);
    expect(programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }).some((s) => s.name === 'grass')).toBe(false);
  });
});

describe('a frame that asks', () => {
  it('the first frame compiles the program in its own set and draws no grass; the next frame draws exactly one instanced strip over the whole lattice', () => {
    const { r, run } = session();
    const programsBefore = r.fake.created('program').length;
    const first = run({ grass: input() });
    expect(r.fake.created('program').length).toBe(programsBefore + 1); // exactly the one grass program (no twins: the inline grade was not asked)
    expect(r.fake.shaderSources().some((t) => t.includes('g_vtx'))).toBe(true); // the grass vertex stage was compiled
    expect(grassDraws(first)).toHaveLength(0);
    expect(blockUploads(first)).toHaveLength(0);
    const second = run({ grass: input() });
    const draws = grassDraws(second);
    expect(draws).toHaveLength(1);
    const lat = grassLattice(GRASS_DEFAULTS.density, GRASS_DEFAULTS.radiusM, { spacing: 0, half: 0, side: 0, radius: 0 });
    // (mode, first, count, instances): a strip of GRASS_VERTS_PER_BLADE vertices per lattice point
    expect(draws[0].args.slice(1)).toEqual([0, GRASS_VERTS_PER_BLADE, lat.side * lat.side]);
    expect(GRASS_VERTS_PER_BLADE).toBe(7);
    expect(r.a.grassStats).toMatchObject({ instances: 247 * 247, draws: 1 });
    expect(lat.side).toBe(247); // 50 m at the 6 per m2 default: spacing 0.408 m, 123 points a side of the centre
  });
  it('the block is uploaded once, whole, bound at the Grass binding; a still camera does not upload it again; a camera that crosses a 24 m cell does', () => {
    const { r, run } = session();
    run({ grass: input() });
    const second = run({ grass: input() });
    expect(blockUploads(second)).toHaveLength(1);
    expect(second.some((c) => c.name === 'bindBufferBase' && c.args[1] === UBO_BINDING_GRASS)).toBe(true);
    const still = run({ grass: input() });
    expect(blockUploads(still)).toHaveLength(0);
    expect(grassDraws(still)).toHaveLength(1); // it still draws
    const inCell = run({ grass: input() }, [31, 5, 21]);
    expect(blockUploads(inCell)).toHaveLength(0); // moved within the cell
    const crossed = run({ grass: input() }, [49, 5, 21]);
    expect(blockUploads(crossed)).toHaveLength(1);
    expect(r.a.grassStats!.rebuilds).toBe(2);
  });
  it('the uniforms carry the camera (as a tile and a fraction), the window origin relative to it and every tunable the frame asked for', () => {
    const { run } = session();
    const g = input({ density: 4, radiusM: 40, heightM: 0.55, widthM: 0.09, fadeFraction: 0.3, farDensity: 0.5, wind: 2, timeSec: 77.25 });
    run({ grass: g }, [101.7, 12, 233.4]);
    const calls = run({ grass: g }, [101.7, 12, 233.4]);
    const ints = lastUniform(calls, 'uniform4iv'), u = lastUniform(calls, 'uniform4fv');
    const spacing = 0.5; // 1 / sqrt(4)
    expect(u[2]).toBeCloseTo(spacing, 6);
    expect(u[3]).toBe(40);
    // tile + fraction reconstruct the camera in doubles
    expect((ints[0] + u[0]) * spacing).toBeCloseTo(101.7, 5);
    expect((ints[1] + u[1]) * spacing).toBeCloseTo(233.4, 5);
    expect(u[0]).toBeGreaterThanOrEqual(0); expect(u[0]).toBeLessThan(1);
    expect(u[1]).toBeGreaterThanOrEqual(0); expect(u[1]).toBeLessThan(1);
    // lattice side and half side: radius 40 at spacing 0.5 is 80 points each way
    expect(ints[3]).toBe(80); expect(ints[2]).toBe(161);
    // the window: camera cell (4, 9), its south-west cell is 3 back: vertex (1, 6) -> (24, 144) m, camera (101.7, 233.4)
    expect(u[4]).toBeCloseTo(24 - 101.7, 4); expect(u[5]).toBeCloseTo(144 - 233.4, 4);
    expect(u[6]).toBeCloseTo(12, 6); expect(u[7]).toBeCloseTo(77.25, 6);
    expect(u[8]).toBeCloseTo(0.55, 6); expect(u[9]).toBeCloseTo(0.09, 6); expect(u[10]).toBe(0.5); expect(u[11]).toBe(2);
    expect(u[12]).toBeCloseTo(0.3, 6);
  });
  it('a far camera keeps float32 whole: the tile is an integer pair and the fraction and window offset stay small', () => {
    const { run } = session();
    run({ grass: input() }, [48000.123, 40, 47000.456]);
    const calls = run({ grass: input() }, [48000.123, 40, 47000.456]);
    const ints = lastUniform(calls, 'uniform4iv'), u = lastUniform(calls, 'uniform4fv');
    expect(Number.isInteger(ints[0]) && Number.isInteger(ints[1])).toBe(true);
    expect((ints[0] + u[0]) / Math.sqrt(6)).toBeCloseTo(48000.123, 2); // the sum is checked in doubles here; the shader never forms it
    expect(Math.abs(u[0])).toBeLessThan(1); expect(Math.abs(u[1])).toBeLessThan(1);
    expect(Math.abs(u[4])).toBeLessThan(192); expect(Math.abs(u[5])).toBeLessThan(192);
  });
  it('the draw runs after the opaque world and BEFORE the contact shadows', () => {
    const { r, run } = session();
    const shadows = { count: 1, data: Float64Array.from([3, 0.04, 4, 0.5, 0, 0, 0, 0, 0.5, 0.4]) };
    run({ grass: input(), contactShadows: shadows });
    const calls = run({ grass: input(), contactShadows: shadows });
    const g = calls.findIndex((c) => c.name === 'drawArraysInstanced');
    const s = calls.findIndex((c) => c.name === 'drawElementsInstanced');
    expect(g).toBeGreaterThanOrEqual(0); expect(s).toBeGreaterThan(g);
    expect(r.a.grassDrawing).toBe(true);
  });
  it('the frame input is read per frame: a tunable change shows in the next draw with no recompile and no new upload', () => {
    const { r, run } = session();
    run({ grass: input() }); run({ grass: input() });
    const programs = r.fake.created('program').length;
    const calls = run({ grass: input({ density: 2, heightM: 0.9 }) });
    expect(r.fake.created('program').length).toBe(programs);
    expect(blockUploads(calls)).toHaveLength(0);
    expect(lastUniform(calls, 'uniform4fv')[8]).toBeCloseTo(0.9, 6);
    expect(grassDraws(calls)[0].args[3]).toBe(grassLattice(2, GRASS_DEFAULTS.radiusM, { spacing: 0, half: 0, side: 0, radius: 0 }).side ** 2);
  });
});

describe('a link failure', () => {
  it('turns the grass off for good with one warning; the renderer stays healthy and draws on', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { r, run } = session({ fake: { failLinkContaining: 'g_vtx' } });
      for (let i = 0; i < 4; i++) run({ grass: input() });
      expect(r.a.health.ok).toBe(true);
      expect(r.a.grassProgramFailure).toContain('grass');
      expect(r.a.grassStats).toBeNull();
      expect(r.fake.count('drawArraysInstanced')).toBe(0);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('grass disabled'))).toHaveLength(1);
      const programs = r.fake.created('program').length;
      run({ grass: input() });
      expect(r.fake.created('program').length).toBe(programs); // it does not retry every frame
    } finally { warn.mockRestore(); }
  });
});

describe('release', () => {
  it('a frame that stops asking frees the pass, the field and the program; asking again builds them anew', () => {
    const { r, run } = session();
    run({ grass: input() }); run({ grass: input() });
    expect(r.a.grassStats).not.toBeNull();
    const deletedPrograms = r.fake.deleted('program').length, deletedBuffers = r.fake.deleted('buffer').length;
    const off = run({});
    expect(r.a.grassStats).toBeNull();
    expect(r.fake.deleted('program').length).toBe(deletedPrograms + 1);
    expect(r.fake.deleted('buffer').length).toBe(deletedBuffers + 1); // the block buffer
    expect(grassDraws(off)).toHaveLength(0);
    run({ grass: input() });
    const back = run({ grass: input() });
    expect(grassDraws(back)).toHaveLength(1);
    expect(blockUploads(back)).toHaveLength(1); // a new field and buffer: the block goes up again
  });
});

describe('context loss', () => {
  it('after restoreContext the grass program is recompiled by the next frame that asks and the block is uploaded into a new buffer', () => {
    const { r, run } = session();
    run({ grass: input() }); run({ grass: input() });
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    const first = run({ grass: input() });
    expect(grassDraws(first)).toHaveLength(0); // recompiling
    const second = run({ grass: input() });
    expect(grassDraws(second)).toHaveLength(1);
    expect(blockUploads(second)).toHaveLength(1);
  });
});

describe('GrassPass on its own', () => {
  /** A stand-in for GrassField that records its calls (the field has its own tests). */
  function stub() {
    const data = new Float32Array(GRASS_BLOCK_FLOATS);
    const calls: Array<[number, number]> = [];
    let changed = true;
    const field: GrassFieldApi = {
      data, originVx: 5, originVz: 7, rebuilds: 0,
      update(x: number, z: number): boolean { calls.push([x, z]); const c = changed; changed = false; return c; },
    };
    return { field, calls, change: () => { changed = true; } };
  }
  const src = {} as GrassTerrainSource;
  const PROG = { name: 'grass', handle: {} as WebGLProgram, uDraw: null, uMultiPart: null, uPass: null };
  const applied: Array<Record<string, unknown>> = [];
  const pass = (s: ReturnType<typeof stub>, fake = createFakeGl()) => {
    const executor = { applyPipeline(pl: Record<string, unknown>) { applied.push(pl); fake.gl.useProgram(PROG.handle); } } as never;
    const cache = { bindVertexArray() {}, bindBufferBase() {}, note() {}, drawArraysInstanced(...a: unknown[]) { (fake.gl as unknown as { drawArraysInstanced: (...x: unknown[]) => void }).drawArraysInstanced(...a); } } as never;
    return { fake, p: new GrassPass({ gl: fake.gl, cache, executor, field: s.field, program: () => PROG, bindFrame() {} }) };
  };
  it('no input: stage returns 0 and does not even ask the field; draw touches no GL', () => {
    const s = stub(); const { fake, p } = pass(s);
    expect(p.stage(null, [0, 0, 0], src)).toBe(0);
    expect(p.stage(undefined, [0, 0, 0], src)).toBe(0);
    expect(s.calls).toHaveLength(0);
    const from = fake.log.length;
    expect(p.draw()).toBe(0);
    expect(fake.log.length).toBe(from);
  });
  it('stage asks the field with the camera x and z (not y), and draw uploads only after the field says it changed', () => {
    const s = stub(); const { fake, p } = pass(s);
    expect(p.stage(input(), [10, 99, 20], src)).toBe(247 * 247);
    expect(s.calls).toEqual([[10, 20]]);
    p.draw();
    expect(fake.count('bufferSubData')).toBe(1);
    p.stage(input(), [10, 99, 20], src); p.draw();
    expect(fake.count('bufferSubData')).toBe(1);
    s.change(); p.stage(input(), [10, 99, 20], src); p.draw();
    expect(fake.count('bufferSubData')).toBe(2);
    p.contextLost(); p.stage(input(), [10, 99, 20], src); p.draw();
    expect(fake.count('bufferSubData')).toBe(3);
    expect(p.uploads).toBe(3);
  });
  it('the pipeline is opaque: depth test LESS and write, no blend, no cull, colour written, and it is rebuilt only when the program changes', () => {
    const s = stub(); const { p } = pass(s);
    applied.length = 0;
    p.stage(input(), [0, 0, 0], src); p.draw(); p.stage(input(), [0, 0, 0], src); p.draw();
    expect(applied).toHaveLength(2);
    expect(applied[0]).toMatchObject({ blend: null, depthTest: true, depthWrite: true, cullBack: false, colorWrite: true, pass: 0 });
    expect(applied[0].polygonOffset).toBeUndefined();
    expect(applied[1]).toBe(applied[0]);
  });
  it('the lattice: default 247 per side, a huge density is widened into the instance cap, junk falls to the floors, the radius is clamped', () => {
    const out: GrassLattice = { spacing: 0, half: 0, side: 0, radius: 0 };
    expect(grassLattice(6, 50, out)).toMatchObject({ half: 123, side: 247, radius: 50 });
    expect(out.spacing).toBeCloseTo(1 / Math.sqrt(6), 12);
    for (const [d, r] of [[1e6, 70], [500, 70], [26, 50]] as const) { const l = grassLattice(d, r, out); expect(l.side * l.side, `${d} ${r}`).toBeLessThanOrEqual(GRASS_MAX_INSTANCES); }
    expect(grassLattice(500, 70, out).spacing).toBeCloseTo(70 / 255, 9); // the cap widens the spacing
    expect(grassLattice(NaN, NaN, out)).toMatchObject({ radius: 1 });
    expect(out.spacing).toBeCloseTo(1 / Math.sqrt(GRASS_MIN_DENSITY), 9);
    expect(grassLattice(-3, 5000, out).radius).toBe(GRASS_MAX_RADIUS_M);
  });
  it('dispose unbinds the Grass binding before the buffer is deleted and frees both objects', () => {
    const s = stub(); const unbound: unknown[] = [];
    const fake = createFakeGl();
    const executor = { applyPipeline() { fake.gl.useProgram(PROG.handle); } } as never;
    const cache = { bindVertexArray() {}, bindBufferBase(i: number, b: unknown) { unbound.push([i, b]); }, note() {}, drawArraysInstanced() {} } as never;
    const p = new GrassPass({ gl: fake.gl, cache, executor, field: s.field, program: () => PROG, bindFrame() {} });
    p.stage(input(), [0, 0, 0], src); p.draw();
    unbound.length = 0;
    p.dispose();
    expect(unbound).toContainEqual([UBO_BINDING_GRASS, null]);
    expect(fake.deleted('buffer')).toHaveLength(1);
    expect(fake.deleted('vao')).toHaveLength(1);
  });
});
