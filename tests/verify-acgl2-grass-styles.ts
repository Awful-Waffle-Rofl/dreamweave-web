/**
 * Passive grass, the DEV look switch (`GrassInput.style`, `?acgl2grassstyle=N`, grass/contract.ts GRASS_STYLES): the table, the knob, the host, the pass and what the GL receives per style, the program family and
 * its soft-edge resolve. The pixels are not run here (the real compile is `tools/glsl-compile-check.ts`, provider acgl2, which lists the styled programs; the looks are the live tool's shots).
 */
import { describe, expect, it } from 'vitest';
import {
  GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, GRASS_GROUND_TONES, grassProgramsNeeded, GRASS_STYLES, GRASS_STYLE_COUNT, grassInputForStyle, grassStyleDef, type GrassFieldApi, type GrassInput, type GrassTerrainSource, GRASS_BLOCK_FLOATS,
} from '../packages/acgl2/src/grass/contract.js';
import { GrassPass, grassLattice, type GrassLattice } from '../packages/acgl2/src/grass/GrassPass.js';
import { GRASS_S, GRASS_W, grassBladeFragment, grassBladeVerts, grassBladeVertex, grassCardFragment, grassCardVertex, grassCardVerts, grassShellFragment, grassShellVertex, grassShellVerts } from '../packages/acgl2/src/shaders/grassStyles.js';
import { GRASS_VERTS_PER_BLADE, grassVertex } from '../packages/acgl2/src/shaders/grass.js';
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { gradeTwinFragment, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { createGrassRecord } from '@ac/world-geom/records/grass.js';
import { acgl2GrassStyleFromSearch, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { GRASS_HIGH_RADIUS_M, GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { expectedDraws, parseStyles, quantile, shotVerdict } from '../tools/acgl2-grass-live.ts';
import { PLANT_BAKE_PER_FRAME } from '../packages/acgl2/src/grass/PlantPictures.js';
import { PLANT_LAYERS } from '../packages/acgl2/src/shaders/plantPictures.js';

/** The frames ground cover (the default look) takes to draw its plant pictures; it draws nothing before. */
const BAKE_FRAMES = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);

const STYLE_NAMES = ['current', 'thin blades', 'tufts', 'wispy', 'patches', 'procedural cards', 'shell fuzz', 'hybrid', 'cards in patches', 'ground cover'];

describe('the style table', () => {
  it('has the ten looks in order, by name and program', () => {
    expect(GRASS_STYLE_COUNT).toBe(10);
    expect(GRASS_STYLES.map((s) => s.name)).toEqual(STYLE_NAMES);
    expect(GRASS_STYLES.map((s) => s.program)).toEqual(['grass', 'grassBlade', 'grassBlade', 'grassBlade', 'grassBlade', 'grassCard', 'grassShell', 'grassShell', 'grassCard', 'grassCover']);
    expect(Object.isFrozen(GRASS_STYLES)).toBe(true);
  });
  it('style 0 is today: the table row equals GRASS_DEFAULTS, so the same tunables reach the unchanged program', () => {
    const d = GRASS_STYLES[0]!;
    expect({ density: d.density, radiusM: d.radiusM, heightM: d.heightM, widthM: d.widthM, fadeFraction: d.fadeFraction, fadeBandM: d.fadeBandM, farDensity: d.farDensity, wind: d.wind }).toEqual({ ...GRASS_DEFAULTS });
    expect(d.layer2Style).toBe(-1);
  });
  it('pins the numbers each look is specified by (the owner asked for these ranges)', () => {
    const s = GRASS_STYLES;
    // 1 thin blades: ~1.5 cm wide, 0.25-0.35 m tall (0.3 +- 17 percent), 30-40 per m2, curved, jittered colour
    expect([s[1]!.widthM, s[1]!.heightM, s[1]!.heightVar, s[1]!.density, s[1]!.curve > 0, s[1]!.colorJitter > 0, s[1]!.tipFade]).toEqual([0.015, 0.3, 0.17, 36, true, true, 0]);
    expect(s[1]!.heightM * (1 - s[1]!.heightVar)).toBeGreaterThanOrEqual(0.2485); expect(s[1]!.heightM * (1 + s[1]!.heightVar)).toBeLessThanOrEqual(0.3515);
    // 2 tufts: 4-6 blades a clump, 4-6 clumps per m2
    expect([s[2]!.tuftMin, s[2]!.tuftMax, s[2]!.density]).toEqual([4, 6, 5]);
    // 3 wispy: style 1's blades with the top 40 percent fading
    expect([s[3]!.tipFade, s[3]!.density, s[3]!.heightM, s[3]!.pairs]).toEqual([0.4, s[1]!.density, s[1]!.heightM, s[1]!.pairs]);
    // 4 patches: tufts gated by a noise whose period is 6-15 m
    expect(s[4]!.patchPeriodM).toBeGreaterThanOrEqual(6); expect(s[4]!.patchPeriodM).toBeLessThanOrEqual(15);
    expect([s[4]!.tuftMin, s[4]!.tuftMax]).toEqual([4, 6]); expect(s[4]!.patchLow).toBeLessThan(s[4]!.patchHigh);
    // 5 cards: 2-3 crossed quads of 0.4 m
    expect([s[5]!.cardQuads, s[5]!.cardWidthM]).toEqual([3, 0.4]);
    // 6 shells: 8 shells lifted 4 cm each inside 20-25 m, a grid that tiles the 24 m terrain cell
    expect([s[6]!.shells, s[6]!.shellStepM]).toEqual([8, 0.04]); expect(s[6]!.radiusM).toBeGreaterThanOrEqual(20); expect(s[6]!.radiusM).toBeLessThanOrEqual(25);
    for (const k of [6, 7]) expect(24 / s[k]!.shellGridM).toBe(Math.round(24 / s[k]!.shellGridM));
    // 7 hybrid: shells plus sparse style 1 blades (the second layer)
    expect([s[7]!.layer2Style, s[7]!.layer2Density < s[1]!.density, s[7]!.shells > 0]).toEqual([1, true, true]);
  });
  it('a style that is not a table index falls back to style 0 (and an input for it carries style 0)', () => {
    for (const bad of [-1, 10, 99, 1.5, NaN, undefined]) expect(grassStyleDef(bad as number)).toBe(GRASS_STYLES[0]);
    const g: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };
    expect(grassInputForStyle(99, g).style).toBe(0);
  });
  it('grassInputForStyle copies the tunables of the row and leaves the clock alone', () => {
    const g: GrassInput = { ...GRASS_DEFAULTS, timeSec: 7.5 };
    grassInputForStyle(3, g);
    const d = GRASS_STYLES[3]!;
    expect(g).toEqual({ density: d.density, radiusM: d.radiusM, heightM: d.heightM, widthM: d.widthM, fadeFraction: d.fadeFraction, fadeBandM: d.fadeBandM, farDensity: d.farDensity, wind: d.wind, timeSec: 7.5, style: 3 });
  });
  it('the ground tones are the estimates the shader is generated from: every grass type has one, in the 0..1 gamma range', () => {
    for (const t of [1, 3, 4, 8, 9, 14, 21, 28]) { const c = GRASS_GROUND_TONES[t]!; expect(c).toBeDefined(); for (const x of c) { expect(x).toBeGreaterThan(0); expect(x).toBeLessThan(1); } }
  });
});

describe('?acgl2grassstyle', () => {
  const table: Array<[string, number | null]> = [
    ['', null], ['?acgl2grassstyle', null], ['?acgl2grassstyle=', null], ['?acgl2grassstyle=x', null], ['?acgl2grassstyle=-1', null], ['?acgl2grassstyle=1.5', null], ['?acgl2grassstyle=10', null], ['?acgl2grassstyle=99', null],
    ['?acgl2grassstyle=0', 0], ['?acgl2grassstyle=1', 1], ['?acgl2grassstyle=7', 7], ['?acgl2grassstyle=9', 9], ['?acgl2grassstyle= 3 ', 3], ['?acgl2grassstyle=07', 7], ['?a=1&acgl2grassstyle=5&b=2', 5], ['?acgl2grass=1', null],
  ];
  for (const [search, want] of table) it(`${JSON.stringify(search)} -> ${String(want)}`, () => { expect(acgl2GrassStyleFromSearch(search)).toBe(want); });
  it('the handle reads it at creation, and defaults to null (no style)', () => {
    expect(createAcgl2Handle('?acgl2grassstyle=4').knobs.grassStyle).toBe(4);
    expect(createAcgl2Handle().knobs.grassStyle).toBeNull();
  });
  it('the last valid style is the last table row (the knob and the table cannot drift apart)', () => {
    expect(acgl2GrassStyleFromSearch(`?acgl2grassstyle=${GRASS_STYLE_COUNT - 1}`)).toBe(GRASS_STYLE_COUNT - 1);
    expect(acgl2GrassStyleFromSearch(`?acgl2grassstyle=${GRASS_STYLE_COUNT}`)).toBeNull();
  });
});

describe('GrassHost with a style', () => {
  const host = (): GrassHost => { const h = new GrassHost({ record: createGrassRecord() }); h.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high'); return h; };
  it('no style: the shipped look (GRASS_DEFAULT_STYLE), and a different styled frame before it leaves nothing behind', () => {
    const h = host();
    const styled = h.input(null, 1, 4)!;
    expect(styled.style).toBe(4);
    expect(styled.density).toBe(GRASS_STYLES[4]!.density);
    const plain = h.input(null, 2, null)!;
    expect(plain).toBe(styled); // the one reused object
    expect(plain.style).toBe(GRASS_DEFAULT_STYLE);
    expect(plain).toEqual({ ...grassInputForStyle(GRASS_DEFAULT_STYLE, { ...GRASS_DEFAULTS, timeSec: 2 }), radiusM: GRASS_HIGH_RADIUS_M, receiveShadow: false }); // no shadows effect in this frame: the receiver is not asked for
    expect(GRASS_STYLES[GRASS_DEFAULT_STYLE]!.program).toBe('grassCover');
  });
  it('a style fills the tunables from its row; a numeric grass knob still overrides the density; style 0 is a style (it compiles the family, draws today\'s blades)', () => {
    const h = host();
    const g = h.input(true, 1, 6)!;
    expect([g.style, g.radiusM, g.heightM]).toEqual([6, GRASS_STYLES[6]!.radiusM, GRASS_STYLES[6]!.heightM]);
    expect(h.input(11, 1, 2)!.density).toBe(11);
    expect(h.input(true, 1, 0)!.style).toBe(0);
  });
  it('a style does not turn grass on: the gate is the same, Classic and an off knob stay null', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    h.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'classic');
    expect(h.input(true, 1, 3)).toBeNull();
    h.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high');
    expect(h.input(false, 1, 3)).toBeNull();
  });
});

describe('vertex counts per instance', () => {
  it('a blade is 2 * pairs + 1 vertices, a clump adds two joining vertices per blade, a card quad has 4 plus two, a shell grid 6 per quad', () => {
    expect(grassBladeVerts({ pairs: 3, tuftMax: 1 })).toBe(GRASS_VERTS_PER_BLADE); // today's 7
    expect(grassBladeVerts(GRASS_STYLES[1]!)).toBe(9);
    expect(grassBladeVerts(GRASS_STYLES[2]!)).toBe(6 * 9);
    expect(grassCardVerts(GRASS_STYLES[5]!)).toBe(18);
    expect(grassShellVerts(45)).toBe(45 * 45 * 6);
  });
});

// ---- the pass -----------------------------------------------------------------------------------------------------------------------------------------------------------------

function stub() {
  const data = new Float32Array(GRASS_BLOCK_FLOATS);
  const field: GrassFieldApi = { data, originVx: 5, originVz: 7, rebuilds: 0, update: () => true, updateCell: () => true };
  return field;
}
const src = {} as GrassTerrainSource;
interface Rec { name: string; args: unknown[] }
function rigPass() {
  const fake = createFakeGl();
  const log: Rec[] = [];
  const applied: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  const handles: Record<string, WebGLProgram> = {};
  const prog = (name: string) => (handles[name] ??= {} as WebGLProgram, { name, handle: handles[name]!, uDraw: null, uMultiPart: null, uPass: null });
  const a2c: boolean[] = [];
  const executor = { applyPipeline(pl: Record<string, unknown>) { applied.push(pl); } } as never;
  const gl = new Proxy(fake.gl as object, {
    get(t, k) {
      const v = (t as Record<string | symbol, unknown>)[k];
      if (typeof v !== 'function') return v;
      return (...a: unknown[]) => { if (k === 'uniform4fv' || k === 'uniform4iv') log.push({ name: String(k), args: [a[0], Array.from(a[1] as ArrayLike<number>)] }); return (v as (...x: unknown[]) => unknown).apply(t, a); };
    },
  }) as unknown as WebGL2RenderingContext;
  const cache = {
    bindVertexArray() {}, bindBufferBase() {}, note() {},
    drawArraysInstanced(mode: number, first: number, count: number, n: number) { log.push({ name: 'draw', args: [mode, first, count, n] }); },
    setAlphaToCoverage(on: boolean) { a2c.push(on); },
  } as never;
  const p = new GrassPass({ gl, cache, executor, field: stub(), program: (n) => { asked.push(n ?? 'grass'); return prog(n ?? 'grass') as never; }, bindFrame() {} });
  return { p, log, applied, asked, a2c, handles, STRIP: fake.gl.TRIANGLE_STRIP, TRIS: fake.gl.TRIANGLES };
}
const inputOf = (style: number | undefined, extra: Partial<GrassInput> = {}): GrassInput => {
  const g: GrassInput = { ...GRASS_DEFAULTS, timeSec: 3 };
  if (style !== undefined) grassInputForStyle(style, g);
  return { ...g, ...extra };
};
const draws = (log: Rec[]) => log.filter((r) => r.name === 'draw').map((r) => r.args as number[]);
const latOf = (density: number, radius: number): GrassLattice => grassLattice(density, radius, { spacing: 0, half: 0, side: 0, radius: 0 });

describe('GrassPass with a style: what the GL receives', () => {
  it('no style and style 0 draw the same: one strip of 7 vertices over the whole lattice with the `grass` program and NO styled uniform', () => {
    for (const style of [undefined, 0]) {
      const { p, log, asked, applied, STRIP } = rigPass();
      const lat = latOf(GRASS_DEFAULTS.density, 50);
      expect(p.stage(inputOf(style), [10, 5, 20], src)).toBe(lat.side * lat.side);
      expect(p.draw()).toBe(1);
      expect(draws(log)).toEqual([[STRIP, 0, 7, lat.side * lat.side]]);
      expect(asked).toEqual(['grass']);
      expect(log.filter((r) => r.name === 'uniform4iv')).toHaveLength(1); // u_gI only: no u_gW
      expect(log.filter((r) => r.name === 'uniform4fv')).toHaveLength(1); // u_g only: no u_gS
      expect(applied[0]).toMatchObject({ blend: null }); expect(applied[0]!.alphaToCoverage).toBeUndefined();
      expect(p.stats).toMatchObject({ style: 0, draws: 1, edge: 'none' });
    }
  });
  for (const [style, prog, tri] of [[1, 'grassBlade', false], [2, 'grassBlade', false], [4, 'grassBlade', false], [5, 'grassCard', false]] as const) {
    it(`style ${style} (${STYLE_NAMES[style]}): one strip draw of its vertex count over its own lattice, program ${prog}, with the style uniforms before the lattice ones`, () => {
      const { p, log, asked, STRIP, TRIS } = rigPass();
      const d = GRASS_STYLES[style]!;
      const lat = latOf(d.density, d.radiusM);
      expect(p.stage(inputOf(style), [10, 5, 20], src)).toBe(lat.side * lat.side);
      p.draw(4);
      const verts = prog === 'grassCard' ? grassCardVerts(d) : grassBladeVerts(d);
      expect(draws(log)).toEqual([[tri ? TRIS : STRIP, 0, verts, lat.side * lat.side]]);
      expect(asked).toEqual([prog]);
      const f4 = log.filter((r) => r.name === 'uniform4fv').map((r) => r.args[1] as number[]);
      expect(f4).toHaveLength(2); // u_gS then u_g
      const sty = f4[0]!;
      expect([sty[GRASS_S.pairs], sty[GRASS_S.tuftMin], sty[GRASS_S.tuftMax], sty[GRASS_S.curve], sty[GRASS_S.patchPeriod]].map((x) => +x.toFixed(4))).toEqual([d.pairs, d.tuftMin, d.tuftMax, d.curve, d.patchPeriodM]);
      const i4 = log.filter((r) => r.name === 'uniform4iv').map((r) => r.args[1] as number[]);
      expect(i4).toHaveLength(2); // u_gW then u_gI
      expect(i4[0]!.slice(0, 2)).toEqual([5, 7]); // the window origin (the field's), which the strand hash and the patch noise key on
      expect(i4[1]![2]).toBe(lat.side); // u_gI.z = the lattice side
      expect([GRASS_W.originVx, GRASS_W.originVz]).toEqual([0, 1]);
    });
  }
  it('style 5 passes its card tunables (quads, width, blades) in the k slots', () => {
    const { p, log } = rigPass();
    p.stage(inputOf(5), [0, 0, 0], src); p.draw(0);
    const sty = log.filter((r) => r.name === 'uniform4fv')[0]!.args[1] as number[];
    expect([sty[GRASS_S.k0], +sty[GRASS_S.k1]!.toFixed(4), sty[GRASS_S.k2]]).toEqual([3, 0.4, 6]);
  });
  it('style 6: TRIANGLES, one instance per shell, a vertex count of the whole quad grid, the shell tunables in the k slots', () => {
    const { p, log, asked, TRIS } = rigPass();
    const d = GRASS_STYLES[6]!;
    const lat = latOf(1 / (d.shellGridM * d.shellGridM), d.radiusM);
    expect(p.stage(inputOf(6), [10, 5, 20], src)).toBe(8);
    p.draw(4);
    expect(draws(log)).toEqual([[TRIS, 0, grassShellVerts(lat.side), 8]]);
    expect(asked).toEqual(['grassShell']);
    expect(lat.side).toBe(45); // 22 m at 1 m: 22 quads either side of the centre, plus one
    const sty = log.filter((r) => r.name === 'uniform4fv')[0]!.args[1] as number[];
    expect([sty[GRASS_S.k0], +sty[GRASS_S.k1]!.toFixed(4), +sty[GRASS_S.k2]!.toFixed(4)]).toEqual([8, 0.04, 0.028]);
    const g = log.filter((r) => r.name === 'uniform4fv')[1]!.args[1] as number[];
    expect(g[2]).toBe(1); // the grid spacing the shader walks in
  });
  it('style 7 (hybrid): two draws, shells then the thin blades, the second with the table\'s own second-layer density and radius; stats count both', () => {
    const { p, log, asked, STRIP, TRIS } = rigPass();
    const d = GRASS_STYLES[7]!, b = GRASS_STYLES[1]!;
    const shellLat = latOf(1 / (d.shellGridM * d.shellGridM), d.radiusM), bladeLat = latOf(d.layer2Density, d.layer2RadiusM);
    expect(p.stage(inputOf(7), [10, 5, 20], src)).toBe(6 + bladeLat.side * bladeLat.side);
    expect(p.draw(4)).toBe(2);
    expect(draws(log)).toEqual([[TRIS, 0, grassShellVerts(shellLat.side), 6], [STRIP, 0, grassBladeVerts(b), bladeLat.side * bladeLat.side]]);
    expect(asked).toEqual(['grassShell', 'grassBlade']);
    expect(p.stats).toMatchObject({ draws: 2, style: 7 });
    expect(expectedDraws(7)).toBe(2);
    for (const s of [0, 1, 2, 3, 4, 5, 6]) expect(expectedDraws(s)).toBe(1);
    // the second layer's radius is the table's, not style 1's
    const radii = log.filter((r) => r.name === 'uniform4fv' && (r.args[1] as number[]).length === 16).map((r) => (r.args[1] as number[])[3]);
    expect(radii).toContain(d.radiusM); expect(radii).toContain(d.layer2RadiusM);
  });
  it('soft edges: style 3 (wispy) and style 5 (cards) use alpha-to-coverage on a multisampled target and a dither on a single-sampled one; the others never ask', () => {
    for (const style of [3, 5]) {
      const ms = rigPass();
      ms.p.stage(inputOf(style), [0, 0, 0], src);
      expect(ms.p.wantsSamples).toBe(true);
      ms.p.draw(4);
      expect(ms.applied[0]).toMatchObject({ alphaToCoverage: true, blend: { src: 1, dst: 0, srcA: 1, dstA: 0x303 } });
      expect((ms.log.filter((r) => r.name === 'uniform4fv')[0]!.args[1] as number[])[GRASS_S.alphaMode]).toBe(1);
      expect(ms.a2c).toEqual([false]); // restored after the draw
      expect(ms.p.stats).toMatchObject({ edge: 'a2c', samples: 4 });
      const ss = rigPass();
      ss.p.stage(inputOf(style), [0, 0, 0], src);
      ss.p.draw(0);
      expect(ss.applied[0]).toMatchObject({ blend: null }); expect(ss.applied[0]!.alphaToCoverage).toBeUndefined();
      expect((ss.log.filter((r) => r.name === 'uniform4fv')[0]!.args[1] as number[])[GRASS_S.alphaMode]).toBe(2);
      expect(ss.p.stats).toMatchObject({ edge: 'dither', samples: 0 });
      expect(ss.a2c).toEqual([]);
    }
    for (const style of [undefined, 0, 1, 2, 4, 6, 7]) { const o = rigPass(); o.p.stage(inputOf(style), [0, 0, 0], src); expect(o.p.wantsSamples, `style ${String(style)}`).toBe(false); o.p.draw(4); expect(o.p.stats.edge).toBe('none'); }
  });
  it('the pipelines are cached per program and edge mode (one object per frame after the first), rebuilt when the program handle changes', () => {
    const { p, applied, handles } = rigPass();
    for (let i = 0; i < 3; i++) { p.stage(inputOf(3), [0, 0, 0], src); p.draw(4); }
    expect(applied[1]).toBe(applied[0]); expect(applied[2]).toBe(applied[0]);
    p.stage(inputOf(3), [0, 0, 0], src); p.draw(0);
    expect(applied[3]).not.toBe(applied[0]); // the dither pipeline is its own
    delete handles.grassBlade;
    p.stage(inputOf(3), [0, 0, 0], src); p.draw(4);
    expect(applied[4]).not.toBe(applied[0]); // a new handle: rebuilt
  });
  it('a program that is not linked draws nothing, and a hybrid whose second program is missing draws the first layer only', () => {
    const fake = createFakeGl();
    const executor = { applyPipeline() {} } as never;
    const cache = { bindVertexArray() {}, bindBufferBase() {}, note() {}, drawArraysInstanced() {}, setAlphaToCoverage() {} } as never;
    const mk = (have: string[]) => new GrassPass({ gl: fake.gl, cache, executor, field: stub(), program: (n) => (have.includes(n ?? 'grass') ? ({ name: n, handle: {} as WebGLProgram } as never) : null), bindFrame() {} });
    const none = mk([]); none.stage(inputOf(1), [0, 0, 0], src); expect(none.draw(4)).toBe(0);
    const one = mk(['grassShell']); one.stage(inputOf(7), [0, 0, 0], src); expect(one.draw(4)).toBe(1);
  });
});

// ---- Acgl2: lazy compile ------------------------------------------------------------------------------------------------------------------------------------------------

const TARGET = (samples?: number) => ({ framebuffer: null, width: 640, height: 480, ...(samples === undefined ? {} : { samples }) }) as never;
/** One flat block of grass, for every block of the core's world (which has none loaded: nothing grows where nothing is, and then ground cover captures nothing). */
const MEADOW = { heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(1 << 2) };
function session(samples?: number) {
  const r = rig({}, {});
  r.w.grassTerrain = () => MEADOW;
  const run = (extra: Record<string, unknown> = {}, cam: [number, number, number] = [30, 5, 20]) => {
    const from = r.fake.log.length;
    r.a.beginFrame({ ...frame(cam), ...extra });
    r.a.drawOpaque(TARGET(samples)); r.a.drawAlpha(TARGET(samples));
    return r.fake.since(from);
  };
  return { r, run };
}
const instDraws = (calls: Array<{ name: string; args: unknown[] }>) => calls.filter((c) => c.name === 'drawArraysInstanced');

describe('Acgl2: a grass frame compiles only the programs it draws with', () => {
  const NAMES = (r: { a: { grassProgramNames: string[] } }): string[] => [...r.a.grassProgramNames].sort();
  it('no style: exactly the one `grass` program, as before; the standard family has none of the grass programs', () => {
    const { r, run } = session();
    const before = r.fake.created('program').length;
    expect(NAMES(r)).toEqual([]); // no grass frame yet: no set
    run({ grass: inputOf(undefined) });
    expect(r.fake.created('program').length).toBe(before + 1);
    expect(NAMES(r)).toEqual(['grass']); // named while it is still compiling
    expect(grassProgramSources().map((s) => s.name)).toEqual(['grass']);
    expect(grassProgramSources(GRASS_ALL_PROGRAMS).map((s) => s.name)).toEqual(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    expect(programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }).some((s) => s.name.startsWith('grass'))).toBe(false);
  });
  it('which programs a look draws with: its own, plus the second layer\'s (the hybrid), in a stable order; today\'s blades, an unstyled input and an out-of-range style are the `grass` program', () => {
    expect(grassProgramsNeeded({ style: 99 })).toEqual(['grass']);
    expect(grassProgramsNeeded({ style: undefined })).toEqual(['grass']);
    expect(GRASS_STYLES.map((_, k) => grassProgramsNeeded({ style: k }))).toEqual([['grass'], ['grassBlade'], ['grassBlade'], ['grassBlade'], ['grassBlade'], ['grassCard'], ['grassShell'], ['grassBlade', 'grassShell'], ['grassCard'], ['grassCover']]);
  });
  it('the shipped host input compiles exactly one grass look, grassCover (its capture, draw and picture bake), and draws it', () => {
    const { r, run } = session();
    const host = new GrassHost({ record: createGrassRecord() });
    host.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high');
    const before = r.fake.created('program').length;
    const first = run({ grass: host.input(null, 1)! });
    expect(instDraws(first)).toHaveLength(0); // compiling
    expect(r.fake.created('program').length).toBe(before + 3);
    for (let i = 1; i < BAKE_FRAMES; i++) expect(instDraws(run({ grass: host.input(null, 2)! }))).toHaveLength(0); // drawing the pictures
    const second = run({ grass: host.input(null, 2)! });
    expect(instDraws(second)).toHaveLength(1);
    expect(NAMES(r)).toEqual(['grassCover']);
    expect(r.fake.created('program').length).toBe(before + 3);
    expect(r.a.grassStats).toMatchObject({ style: GRASS_DEFAULT_STYLE, draws: 1 });
  });
  it('a link failure in a look nobody selected cannot turn the shipped grass off: only grassCover is built, so a failing blade program is never linked', () => {
    // a line only the blade vertex shader has: the fake fails the link of any program whose sources contain it
    const others = [grassVertex(), grassCardVertex(), grassShellVertex(), ...grassProgramSources(['grassCover']).map((s) => s.vertex)].join('\n');
    const marker = grassBladeVertex().split('\n').find((l) => l.trim().length > 24 && !others.includes(l))!;
    expect(marker).toBeDefined();
    const r = rig({}, { failLinkContaining: marker });
    r.w.grassTerrain = () => MEADOW;
    const run = (extra: Record<string, unknown>) => { r.a.beginFrame({ ...frame([30, 5, 20]), ...extra }); r.a.drawOpaque(TARGET()); r.a.drawAlpha(TARGET()); };
    for (let i = 0; i < 3 + BAKE_FRAMES; i++) run({ grass: inputOf(GRASS_DEFAULT_STYLE) });
    expect(r.a.grassProgramFailure).toBeNull();
    expect(r.a.grassDrawing).toBe(true);
    // control: asking for the look whose program carries the marker does fail, and the failure path leaves the renderer alone (the grass is off, the world is not)
    for (let i = 0; i < 3; i++) run({ grass: inputOf(1) });
    expect(r.a.grassProgramFailure).not.toBeNull();
    expect(r.a.grassDrawing).toBe(false);
    expect(r.a.health.ok).toBe(true);
  });
  it('switching looks compiles what is missing, once: style 6 after the shipped look adds the shell program (the cards stay), style 7 adds the blades, and the frame that recompiles draws nothing', () => {
    const { r, run } = session();
    const before = r.fake.created('program').length;
    run({ grass: inputOf(5) }); run({ grass: inputOf(5) });
    expect(NAMES(r)).toEqual(['grassCard']);
    expect(r.fake.created('program').length).toBe(before + 1);
    expect(instDraws(run({ grass: inputOf(6) }))).toHaveLength(0); // compiling the replacement with the union: the live set has no shell program, so this look draws nothing yet
    expect(NAMES(r)).toEqual(['grassCard']); // the live set is held until the replacement has linked
    expect(r.fake.created('program').length).toBe(before + 1 + 2);
    expect(instDraws(run({ grass: inputOf(6) }))).toHaveLength(1);
    expect(NAMES(r)).toEqual(['grassCard', 'grassShell']);
    run({ grass: inputOf(5) });
    expect(r.fake.created('program').length).toBe(before + 3); // a look already in the set recompiles nothing
    run({ grass: inputOf(7) }); run({ grass: inputOf(7) });
    expect(NAMES(r)).toEqual(['grassBlade', 'grassCard', 'grassShell']);
    expect(r.fake.created('program').length).toBe(before + 3 + 3);
    expect(instDraws(run({ grass: inputOf(7) }))).toHaveLength(2);
  });
  it('grass on and foliage off: grass asks GL for the target\'s samples (soft edges), and the FOLIAGE probe counter stays 0', () => {
    const { r, run } = session(); // the target does not say its samples: acgl2 queries GL SAMPLES
    const SAMPLES = 0x80a9;
    const from = r.fake.log.length;
    for (let i = 0; i < 3 + BAKE_FRAMES; i++) run({ grass: inputOf(GRASS_DEFAULT_STYLE) });
    // positive control: the grass path did query GL (once: the answer is cached per framebuffer and size), so a zero below is not "nothing asked"
    expect(r.fake.since(from).filter((c) => c.name === 'getParameter' && c.args[0] === SAMPLES)).toHaveLength(1);
    expect(r.a.grassStats!.edge).not.toBe('none');
    expect(r.a.foliage.probes).toBe(0);
    expect(r.a.foliage.a2cLists + r.a.foliage.noSamples).toBe(0);
  });
  it('the hybrid first: exactly its two programs, shells and blades', () => {
    const { r, run } = session();
    const before = r.fake.created('program').length;
    run({ grass: inputOf(7) });
    expect(NAMES(r)).toEqual(['grassBlade', 'grassShell']);
    expect(r.fake.created('program').length).toBe(before + 2);
    expect(instDraws(run({ grass: inputOf(7) }))).toHaveLength(2);
  });
  it('an unstyled frame first, then a styled one: a replacement set with both swaps in (the pass and its lattice are kept)', () => {
    const { r, run } = session();
    const before = r.fake.created('program').length;
    run({ grass: inputOf(undefined) }); run({ grass: inputOf(undefined) });
    expect(r.fake.created('program').length).toBe(before + 1);
    const s1 = run({ grass: inputOf(2) });
    expect(instDraws(s1)).toHaveLength(0); // the replacement is compiling and the live set has no blade program
    expect(NAMES(r)).toEqual(['grass']);
    expect(r.fake.created('program').length).toBe(before + 1 + 2);
    const s2 = run({ grass: inputOf(2) });
    expect(NAMES(r)).toEqual(['grass', 'grassBlade']);
    expect(instDraws(s2)).toHaveLength(1);
    expect(s2.some((c) => c.name === 'bufferSubData' && (c.args[2] as Float32Array).length === GRASS_BLOCK_FLOATS)).toBe(false); // the pass and its packed lattice outlived the swap: nothing to upload again
    const plain = run({ grass: inputOf(undefined) });
    expect(instDraws(plain)).toHaveLength(1);
    expect(instDraws(plain)[0]!.args[2]).toBe(GRASS_VERTS_PER_BLADE);
    expect(r.a.grassStats!.style).toBe(0);
  });
  it('frames that stop asking release the set, and the next ask starts from only what it needs', () => {
    const { r, run } = session();
    run({ grass: inputOf(7) }); run({ grass: inputOf(7) });
    expect(NAMES(r)).toEqual(['grassBlade', 'grassShell']);
    run({}); // grass off
    expect(NAMES(r)).toEqual([]);
    run({ grass: inputOf(5) }); run({ grass: inputOf(5) });
    expect(NAMES(r)).toEqual(['grassCard']);
  });
  it('the hybrid makes two instanced draws in one frame; a single-sampled target gets the dither, a multisampled one the alpha-to-coverage state around the draw', () => {
    const { r, run } = session(4);
    run({ grass: inputOf(7) });
    expect(instDraws(run({ grass: inputOf(7) }))).toHaveLength(2);
    expect(r.a.grassStats).toMatchObject({ draws: 2, style: 7, edge: 'none' });
    const w = run({ grass: inputOf(3) });
    expect(instDraws(w)).toHaveLength(1);
    expect(r.a.grassStats).toMatchObject({ edge: 'a2c', samples: 4 });
    const enables = w.filter((c) => (c.name === 'enable' || c.name === 'disable') && c.args[0] === 0x809e).map((c) => c.name);
    expect(enables).toEqual(['enable', 'disable']); // on for the draw, off right after
    const ss = session(0);
    ss.run({ grass: inputOf(3) });
    ss.run({ grass: inputOf(3) });
    expect(ss.r.a.grassStats).toMatchObject({ edge: 'dither', samples: 0 });
  });
  it('every program of the family has the grade twin (the inline grade grades the styled grass like the rest)', () => {
    for (const s of grassProgramSources(GRASS_ALL_PROGRAMS)) {
      expect(hasGradeTwin(s.name), s.name).toBe(true);
      expect(() => gradeTwinFragment(s.fragment), s.name).not.toThrow();
    }
  });
});

// ---- the shader text -----------------------------------------------------------------------------------------------------------------------------------------------------

describe('the styled shader text', () => {
  const all = grassProgramSources(GRASS_ALL_PROGRAMS);
  it('each program is a vertex and fragment pair with exactly one main each (shader validity itself is the real compile, tools/glsl-compile-check.ts)', () => {
    expect(all.map((s) => s.name)).toEqual(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    for (const s of all) {
      expect(s.vertex.match(/void main\(\)/g), `${s.name} vertex`).toHaveLength(1);
      expect(s.fragment.match(/void main\(\)/g), `${s.name} fragment`).toHaveLength(1);
    }
  });
  it('the varyings the vertex writes are the ones the fragment reads, per program (a name drift would only fail at link time)', () => {
    const outs = (t: string): string[] => [...t.matchAll(/^(?:flat )?out [a-z0-9]+ (v_[a-zA-Z]+);/gm)].map((m) => m[1]!).sort();
    const ins = (t: string): string[] => [...t.matchAll(/^(?:flat )?in [a-z0-9]+ (v_[a-zA-Z]+);/gm)].map((m) => m[1]!).sort();
    for (const [vs, fs] of [[grassBladeVertex(), grassBladeFragment()], [grassCardVertex(), grassCardFragment()], [grassShellVertex(), grassShellFragment()]] as const) {
      expect(outs(vs)).toEqual(ins(fs));
      for (const m of vs.matchAll(/^(flat )?out [a-z0-9]+ (v_[a-zA-Z]+);/gm)) expect(fs, m[2]).toContain(`${m[1] ?? ''}in `);
    }
  });
  it('the u_gS slot layout is pinned (the pass writes these slots, the shaders read them: GRASS_S is the one definition)', () => {
    expect(GRASS_S).toEqual({ alphaMode: 0, pairs: 1, tuftMin: 2, tuftMax: 3, curve: 4, tipFade: 5, heightVar: 6, jitter: 7, patchPeriod: 8, patchLow: 9, patchHigh: 10, edgeSpare: 11, k0: 12, k1: 13, k2: 14, k3: 15, coverFar: 15, coverExtra: 14, varyHeight: 8, varyPeriod: 9, varyShift: 10, varyPull: 11 });
  });
});

// ---- the live tool's pure parts -------------------------------------------------------------------------------------------------------------------------------------------

describe('tools/acgl2-grass-live.ts, the styles arm', () => {
  it('parseStyles takes distinct whole numbers inside the table and refuses the rest', () => {
    expect(parseStyles('0,1,2,3,4,5,6,7')).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(parseStyles(' 3 , 1 ')).toEqual([3, 1]);
    for (const bad of ['', '10', '-1', '1,1', 'a', '1.5']) expect(() => parseStyles(bad), bad).toThrow();
    expect(parseStyles('1,,')).toEqual([1]);
  });
  it('shotVerdict expects one draw by default and the stated number for the hybrid, and still compares the pixel share', () => {
    expect(shotVerdict(5, 0.1, { draws: 1 }).ok).toBe(true);
    expect(shotVerdict(5, 0.1, { draws: 2 }).ok).toBe(false);
    expect(shotVerdict(5, 0.1, { draws: 2 }, 2).ok).toBe(true);
    expect(shotVerdict(5, 0.1, { draws: 1 }, 2).reasons[0]).toContain('not 2');
    expect(shotVerdict(0.1, 0.1, { draws: 1 }).ok).toBe(false);
  });
  it('quantile is the nearest rank of a sorted copy', () => {
    expect(quantile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
    expect(quantile([], 0.5)).toBeNaN();
  });
});
