/**
 * @ac/acgl2 portal punch (owner report 2026-12-13: building interiors missing from outside, an archway hollow). Retail's `DrawPortalPolyInternal @ 0059bc90` draws each portal
 * polygon with DEPTHTEST_ALWAYS, depth write on and every vertex at z = 0.99999899, which ERASES the terrain's depth inside the doorway so the cells drawn next show through
 * the terrain. acgl2's punch used the real polygon depth under LESS: it stamped the doorway plane, and every interior surface behind that plane failed the depth test.
 * What the GL receives is pinned here (the pipeline state and the punch program's z); the real-pixel counterpart is the "punch" scenarios of tools/acgl2-gl-smoke.ts.
 */
import { describe, expect, it } from 'vitest';
import { PORTAL_PUNCH_D3D_Z, PORTAL_PUNCH_STENCIL_BIT } from '@ac/world-geom';
import { PIPE_LAND, PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_PUNCH_MARK, makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import { Executor, REC_INTS, type ExecContext } from '../packages/acgl2/src/draw/Executor.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { PUNCH_NDC_Z } from '../packages/acgl2/src/shaders/punch.js';
import { placePunchPlanes } from '../packages/acgl2/src/world/PunchSides.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const programs = { get: () => ({}), programs: new Map() } as unknown as ProgramSet;

describe('portal punch: retail DrawPortalPolyInternal (depth ALWAYS, far plane, no colour)', () => {
  it('the punch pipeline tests ALWAYS, writes depth and no colour; the opaque and land pipelines stay LESS (the control)', () => {
    const { gl } = createFakeGl();
    const table = makeStandardPipelines(gl, programs);
    const punch = table[PIPE_PUNCH];
    expect(punch.depthFunc).toBe(gl.ALWAYS);
    expect(punch.depthTest).toBe(true);
    expect(punch.depthWrite).toBe(true);
    expect(punch.colorWrite).toBe(false);
    expect(table[PIPE_MESH_OPAQUE].depthFunc).toBe(gl.LESS);
    expect(table[PIPE_LAND].depthFunc).toBe(gl.LESS);
    expect(punch.depthFunc).not.toBe(table[PIPE_MESH_OPAQUE].depthFunc);
  });

  it('the punch program puts every vertex at retail\'s z (0.99999899 in D3D depth = 2 z - 1 in NDC), in the plain and the multi-draw variant', () => {
    expect(PUNCH_NDC_Z).toBeCloseTo(2 * PORTAL_PUNCH_D3D_Z - 1, 12);
    expect(PUNCH_NDC_Z).toBeGreaterThan(0.99999);
    expect(PUNCH_NDC_Z).toBeLessThan(1);
    for (const multiDraw of [false, true]) {
      const src = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw });
      const vs = src.find((s) => s.name === (multiDraw ? 'punchMulti' : 'punch'))!.vertex;
      // The force must come AFTER `gl_Position` is assigned from the view-projection (a force above it is overwritten and the punch stays at its real depth).
      const m = /gl_Position\s*=\s*u_viewProj[^;]*;[\s\S]*?gl_Position\.z\s*=\s*([0-9.]+)\s*\*\s*gl_Position\.w/.exec(vs);
      expect(m, `punch vertex (multiDraw ${multiDraw}) forces z after the u_viewProj assignment`).not.toBeNull();
      expect(Number(m![1])).toBeCloseTo(PUNCH_NDC_Z, 7);
      // control: the geometry programs that depth-test against the punch do not force their z
      for (const other of src.filter((s) => ['land', 'mesh', 'cell', 'meshMulti', 'cellMulti'].includes(s.name))) expect(/gl_Position\.z\s*=/.test(other.vertex), other.name).toBe(false);
    }
  });
});

describe('portal punch: two passes (owner report 2026-12-14: doors, steps and crates drawn over the hill in front of them)', () => {
  // Retail runs the ERASE alone because it draws terrain per land cell, so a nearer cell's terrain draws over a doorway behind it. acgl2 draws all terrain first, so the erase alone also
  // punched doorways the terrain hides, and whatever stood behind them (a door, steps, crates) drew over the hill. The pre-acgl2 build's fix (world/PortalPunch.ts at fdf0e334) is the
  // MARK pass: the doorway polygon at its real depth against the terrain, a stencil bit where it is in front; the ERASE writes the far plane only under that bit.
  it('the mark pass depth-tests LEQUAL (the default the fdf0e334 mark kept) at the polygon\'s real depth, writes no colour and no depth, and stamps the punch stencil bit where it passes', () => {
    const { gl } = createFakeGl();
    const mark = makeStandardPipelines(gl, programs)[PIPE_PUNCH_MARK];
    expect(mark.depthTest).toBe(true);
    expect(mark.depthFunc).toBe(gl.LEQUAL); // a doorway coplanar with the terrain (a sunken building's portal at the pit rim) must still mark: LESS would speckle it
    expect(mark.depthWrite).toBe(false);
    expect(mark.colorWrite).toBe(false);
    expect(mark.pass).toBe(1); // u_pass 1 = the punch program keeps the real depth (shaders/punch.ts)
    expect(mark.stencil).toEqual({ func: gl.ALWAYS, ref: PORTAL_PUNCH_STENCIL_BIT, funcMask: PORTAL_PUNCH_STENCIL_BIT, writeMask: PORTAL_PUNCH_STENCIL_BIT, zpass: gl.REPLACE });
  });

  it('the erase pass is held to the marked pixels (stencil EQUAL the punch bit, every op KEEP so it writes nothing, the write mask left fully open) and is still the retail ALWAYS + depth write at the far plane', () => {
    const { gl } = createFakeGl();
    const erase = makeStandardPipelines(gl, programs)[PIPE_PUNCH];
    expect(erase.stencil).toEqual({ func: gl.EQUAL, ref: PORTAL_PUNCH_STENCIL_BIT, funcMask: PORTAL_PUNCH_STENCIL_BIT, writeMask: 0xff, zpass: gl.KEEP });
    expect(erase.depthFunc).toBe(gl.ALWAYS);
    expect(erase.depthWrite).toBe(true);
    expect(erase.pass).toBe(0);
  });

  it('the punch program forces the far z only for pass 0 (the erase), in the plain and the multi-draw variant; pass 1 (the mark) keeps the projected depth', () => {
    for (const multiDraw of [false, true]) {
      const src = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw });
      const vs = src.find((s) => s.name === (multiDraw ? 'punchMulti' : 'punch'))!.vertex;
      expect(/uniform int u_pass;/.test(vs), `multiDraw ${multiDraw} declares u_pass`).toBe(true);
      expect(/if \(u_pass == 0\) gl_Position\.z = [0-9.]+ \* gl_Position\.w;/.test(vs), `multiDraw ${multiDraw} forces z under u_pass == 0 only`).toBe(true);
    }
  });

  it('the executor hands the GL the mark then the erase: stencil test on with the mark\'s state, then EQUAL under the bit, and the next ordinary pipeline turns the test off', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const mk = (name: string) => ({ name, handle: { name } as unknown as WebGLProgram, uDraw: { n: `${name}.u_draw` } as unknown as WebGLUniformLocation, uMultiPart: null as never, uPass: { n: `${name}.u_pass` } as unknown as WebGLUniformLocation });
    const progs = { get: (n: string) => mk(n), programs: new Map() } as unknown as ProgramSet;
    const table = makeStandardPipelines(gl, progs);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 16, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    const ctx: ExecContext = { vao, pipelines: table, bucketTexture: () => null };
    const rows = [[PIPE_PUNCH_MARK, -1, 4, 0, 0, 6], [PIPE_PUNCH, -1, 4, 0, 0, 6], [PIPE_MESH_OPAQUE, -1, 4, 0, 0, 6]];
    const l = new Int32Array(rows.length * REC_INTS);
    rows.forEach((r, i) => l.set(r, i * REC_INTS));
    fake.log.length = 0;
    new Executor(new GlStateCache(gl), null).execute(l, rows.length, ctx);
    const names = fake.names();
    const draws = names.reduce<number[]>((a, n, i) => (n === 'drawElements' ? [...a, i] : a), []);
    expect(draws.length).toBe(3);
    const stencilCalls = (from: number, to: number) => fake.log.slice(from, to).filter((c) => c.name === 'stencilFunc' || c.name === 'stencilOp' || c.name === 'stencilMask').map((c) => [c.name, ...c.args]);
    // before the first draw (the mark): func ALWAYS ref bit mask bit, op KEEP KEEP REPLACE, write mask bit
    expect(stencilCalls(0, draws[0])).toEqual([['stencilFunc', gl.ALWAYS, PORTAL_PUNCH_STENCIL_BIT, PORTAL_PUNCH_STENCIL_BIT], ['stencilOp', gl.KEEP, gl.KEEP, gl.REPLACE], ['stencilMask', PORTAL_PUNCH_STENCIL_BIT]]);
    // between the mark and the erase: func EQUAL, op KEEP KEEP KEEP, the mask fully open (gl.clear honours the stencil write mask, so a mask left at 0 would keep the stamped bit into the next frame: the GL smoke caught exactly that)
    expect(stencilCalls(draws[0], draws[1])).toEqual([['stencilFunc', gl.EQUAL, PORTAL_PUNCH_STENCIL_BIT, PORTAL_PUNCH_STENCIL_BIT], ['stencilOp', gl.KEEP, gl.KEEP, gl.KEEP], ['stencilMask', 0xff]]);
    // the ordinary mesh pipeline after them sets no stencil func (the test is switched off, so the stencil buffer is never touched by the objects)
    expect(stencilCalls(draws[1], draws[2])).toEqual([]);
    const tests = fake.log.filter((c) => c.name === 'enable' || c.name === 'disable').filter((c) => c.args[0] === gl.STENCIL_TEST).map((c) => c.name);
    expect(tests).toEqual(['enable', 'disable']);
  });

  it('a list that ENDS in the erase leaves the stencil test off and the write mask open (nothing leaks into the overlay hook or the next host pass)', () => {
    const fake = createFakeGl();
    const gl = fake.gl;
    const mk = (name: string) => ({ name, handle: { name } as unknown as WebGLProgram, uDraw: { n: `${name}.u_draw` } as unknown as WebGLUniformLocation, uMultiPart: null as never, uPass: { n: `${name}.u_pass` } as unknown as WebGLUniformLocation });
    const progs = { get: (n: string) => mk(n), programs: new Map() } as unknown as ProgramSet;
    const table = makeStandardPipelines(gl, progs);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 16, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    const ctx: ExecContext = { vao, pipelines: table, bucketTexture: () => null };
    const rows = [[PIPE_LAND, -1, 4, 0, 0, 6], [PIPE_PUNCH_MARK, -1, 4, 0, 0, 6], [PIPE_PUNCH, -1, 4, 0, 0, 6]]; // a landscape frame whose last record is the erase
    const l = new Int32Array(rows.length * REC_INTS);
    rows.forEach((r, i) => l.set(r, i * REC_INTS));
    fake.log.length = 0;
    new Executor(new GlStateCache(gl), null).execute(l, rows.length, ctx);
    const toggles = fake.log.filter((c) => (c.name === 'enable' || c.name === 'disable') && c.args[0] === gl.STENCIL_TEST).map((c) => c.name);
    expect(toggles[toggles.length - 1]).toBe('disable');
    const masks = fake.log.filter((c) => c.name === 'stencilMask').map((c) => c.args[0]);
    expect(masks[masks.length - 1]).toBe(0xff);
  });
});

describe('portal punch: planes placed by a part matrix (PunchSides.placePunchPlanes)', () => {
  // A tilted plane through the local point (1, 0, 0): normal (1, 0, 1) / sqrt 2, so d = -1 / sqrt 2. [offset, count, nx, ny, nz, d, requirePositive]
  const R2 = Math.SQRT1_2;
  const SIDES = [0, 6, R2, 0, R2, -R2, 1];
  const signed = (pl: Float64Array, p: [number, number, number]): number => pl[2] * p[0] + pl[3] * p[1] + pl[4] * p[2] + pl[5];

  it('under a non-uniform part scale the plane stays the image of the local plane, and its sides are kept (inverse-transpose normal)', () => {
    // scale (1, 1, 2) and a translation, column-major
    const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2, 0, 5, 6, 7, 1]);
    const pl = placePunchPlanes(SIDES, m);
    expect(Math.hypot(pl[2], pl[3], pl[4])).toBeCloseTo(1, 12);
    const world = (p: [number, number, number]): [number, number, number] => [m[0] * p[0] + m[12], m[5] * p[1] + m[13], m[10] * p[2] + m[14]];
    // Points ON the local plane (x + z = 1) map onto the world plane.
    for (const p of [[1, 0, 0], [0, 3, 1], [-2, -1, 3], [0.5, 4, 0.5]] as Array<[number, number, number]>) expect(Math.abs(signed(pl, world(p))), `on-plane ${p}`).toBeLessThan(1e-9);
    // A point on the local positive side stays positive, one on the negative side stays negative.
    expect(signed(pl, world([1 + R2, 0, R2]))).toBeGreaterThan(0.1);
    expect(signed(pl, world([1 - R2, 0, -R2]))).toBeLessThan(-0.1);
    // The uniform-scale shortcut (n' = R n) would keep the 45 degree tilt; stretching z by 2 leans the normal toward x (n' ~ (1, 0, 1/2)).
    expect(pl[2]).toBeGreaterThan(pl[4] * 1.9);
    expect(pl[6]).toBe(1);
    expect(pl[0]).toBe(0); expect(pl[1]).toBe(6);
  });

  it('a rotated and scaled part: world points on the plane stay on it', () => {
    const c = Math.cos(0.7), sn = Math.sin(0.7);
    // M = R S: R about y, the third column scaled by 2
    const m = new Float64Array([c, 0, -sn, 0, 0, 1, 0, 0, 2 * sn, 0, 2 * c, 0, 10, -3, 4, 1]);
    const pl = placePunchPlanes(SIDES, m);
    const world = (p: [number, number, number]): [number, number, number] => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
    for (const p of [[1, 0, 0], [0, 3, 1], [-2, -1, 3]] as Array<[number, number, number]>) expect(Math.abs(signed(pl, world(p)))).toBeLessThan(1e-9);
    expect(signed(pl, world([1 + R2, 0, R2]))).toBeGreaterThan(0.1);
  });
});
