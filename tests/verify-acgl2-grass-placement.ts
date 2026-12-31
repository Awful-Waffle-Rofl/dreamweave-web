/**
 * Passive grass placement over the DRAWN ground (shaders/grassGround.ts, grass/contract.ts): a blade grows only where the land shader's composite is grass.
 *
 * What is pinned here is what vitest can run: the shipped GLSL of the composite (`grassGroundBlend`), the type tables and the cover gate, evaluated numerically (tests/_harness/glslEval.ts) against
 * hand-worked cases and their JS twins; the field's slot / cell packing; the World's slot answer; the halved density. The texture reads and the pixels (no blade over a rock-drawn cell, on a real GL
 * context with real cell-layer, alpha-map and block-offset textures) are run by tools/acgl2-gl-smoke.ts, scenario "grass placement".
 */
import { describe, expect, it } from 'vitest';
import {
  GRASS_COVER_HI, GRASS_COVER_LO, GRASS_DEFAULTS, GRASS_DEFAULT_CARD_DENSITY, GRASS_DEFAULT_DENSITY, GRASS_DEFAULT_STYLE, GRASS_DENSITY_BY_TYPE, GRASS_STYLES, grassCellIndex,
  GRASS_CELL_OFFSET, GRASS_WIN_BACK,
} from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { grassLattice } from '../packages/acgl2/src/grass/GrassPass.js';
import { GLSL_LAND_ALPHA_CORNERS, GLSL_LAND_LAYER_DECODE } from '../packages/acgl2/src/shaders/land.js';
import { LAND_UV_JS, NW_C_JS, SE_C_JS, SW_C_JS, landOverlayUvJs } from '../packages/acgl2/src/shaders/grassGround.js';
import { preSharedLandFragment } from './_harness/preSharedLandFragment.ts';
import { GLSL_GRASS_BLEND, GLSL_GRASS_COVER_GATE, GLSL_GRASS_GROUND, grassCoverGateJs, grassGroundBlendJs, grassKeepJs, grassTypeCoverJs, grassTypeDensityJs } from '../packages/acgl2/src/shaders/grassGround.js';
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { idOf } from '../packages/acgl2/src/water/WaterField.js';
import { FakeSrc, block } from './_harness/grassFixtures.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { rig } from './_harness/acgl2WorldRig.ts';

const strip = (s: string): string => s.replace(/^\s*\/\/.*$/gm, '');
const grab = (text: string, name: string): string => {
  const m = new RegExp(`(?:float|vec2|vec3|vec4) ${name}\\([^{]*\\{[\\s\\S]*?\\n\\}`).exec(strip(text));
  if (!m) throw new Error(`no ${name} in the GLSL`);
  return m[0];
};

const GRASSLAND = 1, LUSH = 3, MARSH = 4, PATCHY_DIRT = 8, PATCHY_GRASS = 9, ROCK = 13, WATER = 17, SAND = 10;

const density = glslFunction(grab(GLSL_GRASS_GROUND, 'grassTypeDensity'));
const cover = glslFunction(grab(GLSL_GRASS_GROUND, 'grassTypeCover'));
const gate = glslFunction(grab(GLSL_GRASS_COVER_GATE, 'grassCoverGate'));
const blend = glslFunction(grab(GLSL_GRASS_BLEND, 'grassGroundBlend'), { fns: { grassTypeDensity: density as never, grassTypeCover: cover as never } });
/** The composite as the shader evaluates it: (density, cover) for a base type, three overlays (type, opacity), a full-road flag and two road opacities. */
const ground = (base: number, over: Array<[number, number]> = [], roadFull = 0, road: [number, number] = [0, 0]): [number, number] => {
  const o = [...over, [0, 0], [0, 0], [0, 0]].slice(0, 3) as Array<[number, number]>;
  return blend(base, o.map((p) => p[0]), o.map((p) => p[1]), roadFull, road) as unknown as [number, number];
};
/** The keep scale of a blade over that ground. */
const keep = (g: [number, number]): number => g[0] * (gate(g[1]) as number);

describe('the grass type tables of the shader are the one table GrassField packs from', () => {
  it('density and cover of every terrain type id 0..31 equal GRASS_DENSITY_BY_TYPE (cover 1 on a grass type of any density, 0 elsewhere)', () => {
    let grassy = 0;
    for (let t = 0; t < 32; t++) {
      expect(density(t), `density of type ${t}`).toBe(GRASS_DENSITY_BY_TYPE[t] ?? 0);
      expect(cover(t), `cover of type ${t}`).toBe((GRASS_DENSITY_BY_TYPE[t] ?? 0) > 0 ? 1 : 0);
      if ((GRASS_DENSITY_BY_TYPE[t] ?? 0) > 0) grassy++;
    }
    expect(grassy).toBe(Object.keys(GRASS_DENSITY_BY_TYPE).length); // the control: the table is not empty and every entry was seen
    expect(grassy).toBeGreaterThanOrEqual(5);
  });
});

describe('the ground composite: the land shader\'s layer mix run on grass weights', () => {
  it('a pure grass cell is full density and full cover; a pure rock cell, sand, water: nothing', () => {
    expect(ground(GRASSLAND)).toEqual([1, 1]);
    expect(ground(LUSH)).toEqual([1, 1]);
    expect(ground(ROCK)).toEqual([0, 0]);
    expect(ground(SAND)).toEqual([0, 0]);
    expect(ground(WATER)).toEqual([0, 0]);
    expect(keep(ground(GRASSLAND))).toBe(1);
    expect(keep(ground(ROCK))).toBe(0);
  });

  it('a sparse type stays sparse: the density is the type\'s own, its cover is full (patchy dirt 0.15, marsh 0.45, patchy grass 0.6)', () => {
    for (const t of [PATCHY_DIRT, MARSH, PATCHY_GRASS]) {
      const g = ground(t);
      expect(g[0]).toBeCloseTo(GRASS_DENSITY_BY_TYPE[t]!, 12);
      expect(g[1]).toBe(1);
      expect(keep(g)).toBeCloseTo(GRASS_DENSITY_BY_TYPE[t]!, 12);
    }
  });

  it('grass under a rock overlay is graded by the overlay\'s opacity: full, thinning, then bare once the rock covers more than 60 percent', () => {
    const at = (a: number): number => keep(ground(GRASSLAND, [[ROCK, a]]));
    expect(at(0)).toBe(1);
    expect(at(0.1)).toBeCloseTo(0.9, 9); // cover 0.9 is past the gate's top: only the density mix thins
    expect(at(0.2)).toBeCloseTo(0.8, 9);
    expect(at(0.5)).toBeGreaterThan(0.02); expect(at(0.5)).toBeLessThan(0.15); // a half-rock ground keeps a trace of grass, not a half
    expect(at(0.6)).toBe(0);
    expect(at(1)).toBe(0);
    let prev = Infinity, strict = 0;
    for (let a = 0; a <= 1.0001; a += 0.02) { const k = at(a); expect(k, `opacity ${a}`).toBeLessThanOrEqual(prev + 1e-12); if (k < prev) strict++; prev = k; }
    expect(strict).toBeGreaterThan(20); // graded over the blend: not a step
  });

  it('rock under a grass overlay is the mirror: nothing where the grass overlay is faint, full where it is opaque, graded between', () => {
    const at = (a: number): number => keep(ground(ROCK, [[LUSH, a]]));
    expect(at(0)).toBe(0);
    expect(at(0.3)).toBe(0);
    expect(at(1)).toBe(1);
    expect(at(0.6)).toBeGreaterThan(0.1); expect(at(0.6)).toBeLessThan(0.5);
    expect(at(0.9)).toBeGreaterThan(at(0.7));
  });

  it('a grass overlay on a grass base in other densities blends the densities (cover stays full)', () => {
    const g = ground(LUSH, [[PATCHY_DIRT, 0.5]]);
    expect(g[0]).toBeCloseTo(0.5 * 1 + 0.5 * 0.15, 12);
    expect(g[1]).toBe(1);
  });

  it('the road: a full-road cell and an opaque road layer are bare; a half road layer halves a grass cell\'s density', () => {
    expect(ground(GRASSLAND, [], 1)).toEqual([0, 0]);
    expect(ground(GRASSLAND, [], 0, [1, 0])).toEqual([0, 0]);
    expect(ground(GRASSLAND, [], 0, [0, 0.5])).toEqual([0.5, 0.5]);
    const both = ground(GRASSLAND, [[ROCK, 0.25]], 0, [0.5, 0.5]);
    expect(both[0]).toBeCloseTo(0.75 * 0.25, 12);
  });

  it('three overlays composite in slot order, like the land shader (each mixes over the running result)', () => {
    const g = ground(ROCK, [[GRASSLAND, 0.5], [ROCK, 0.5], [LUSH, 1]]);
    expect(g).toEqual([1, 1]); // the last overlay is opaque lush grass: it covers everything below it
    const h = ground(GRASSLAND, [[ROCK, 1], [LUSH, 0.5], [ROCK, 0.5]]);
    expect(h[0]).toBeCloseTo(0.25, 12); // rock, then half lush over it (0.5), then half rock over that (0.25)
  });

  it('the GLSL text equals the JS twin on 400 random layer stacks (types, opacities, road) and the cover gate on 200 covers', () => {
    let a = 12345;
    const rnd = (): number => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; };
    const types = [...Object.keys(GRASS_DENSITY_BY_TYPE).map(Number), ROCK, SAND, WATER, 0, 31];
    const pick = (): number => types[Math.floor(rnd() * types.length)]!;
    let positive = 0;
    for (let i = 0; i < 400; i++) {
      const base = pick();
      const bt = [pick(), pick(), pick()], bo = [rnd() < 0.3 ? 0 : rnd(), rnd() < 0.3 ? 0 : rnd(), rnd() < 0.3 ? 0 : rnd()];
      const full = rnd() < 0.1 ? 1 : 0, ro: [number, number] = [rnd() < 0.7 ? 0 : rnd(), rnd() < 0.7 ? 0 : rnd()];
      const got = blend(base, bt, bo, full, ro) as unknown as number[];
      const want = grassGroundBlendJs(base, bt, bo, full, ro);
      expect(got[0]).toBeCloseTo(want[0], 12); expect(got[1]).toBeCloseTo(want[1], 12);
      if (want[0] > 0.05) positive++;
    }
    expect(positive).toBeGreaterThan(80); // the comparison is not vacuous
    for (let i = 0; i <= 200; i++) expect(gate(i / 200) as number).toBeCloseTo(grassCoverGateJs(i / 200), 12);
    expect(grassCoverGateJs(GRASS_COVER_LO)).toBe(0);
    expect(grassCoverGateJs(GRASS_COVER_HI)).toBe(1);
    expect(grassKeepJs(1, 0.6)).toBeCloseTo(grassCoverGateJs(0.6), 12);
    expect(grassTypeDensityJs(PATCHY_DIRT)).toBe(0.15);
    expect(grassTypeCoverJs(ROCK)).toBe(0);
  });
});

describe('the field hands the program the land\'s slot and cell index', () => {
  class SlotSrc extends FakeSrc { slots = new Map<number, number>(); grassBlockSlot(bx: number, by: number): number { return this.slots.get(bx << 8 | by) ?? -1; } }
  const BX = 5, BY = 5;
  const camAt = (v: number): number => (BX * 8 + v) * 24;

  it('groundCells counts the window cells that took a slot: 64 for a loaded block with a slot, 0 with no slot, with the ground switch off, or from a source without the method (the console check of the ground read)', () => {
    const src = new SlotSrc();
    src.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    src.slots.set(BX << 8 | BY, 3);
    const f = new GrassField();
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect(f.groundCells).toBe(64);
    f.setGround(false);
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect(f.groundCells).toBe(0);
    f.setGround(true);
    src.slots.clear(); src.gen++;
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect(f.groundCells).toBe(0);
    const bare = new FakeSrc();
    bare.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    const g = new GrassField();
    g.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), bare);
    expect(g.groundCells).toBe(0);
  });

  it('the books tell the three reasons for groundCells 0 apart: loadedCells 0 (no terrain in the window), groundArmed false (the knob), loaded but no slot (the world has no slot to give)', () => {
    const src = new SlotSrc();
    const f = new GrassField();
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect([f.loadedCells, f.groundCells, f.groundArmed]).toEqual([0, 0, true]); // nothing attached yet
    src.put(BX, BY, block(() => 0, () => GRASSLAND << 2)); src.slots.set(BX << 8 | BY, 3); src.gen++;
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect([f.loadedCells, f.groundCells, f.groundArmed]).toEqual([64, 64, true]); // armed
    f.setGround(false);
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect([f.loadedCells, f.groundCells, f.groundArmed]).toEqual([64, 0, false]); // the knob
    f.setGround(true); src.slots.clear(); src.gen++;
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect([f.loadedCells, f.groundCells, f.groundArmed]).toEqual([64, 0, true]); // loaded, armed, and still no slot
  });

  it('g_cell.z is slot + 1 and g_cell.w is cellX + 8 * cellY for every cell of a loaded block; 0 for a block the source has no slot for or that is not loaded', () => {
    const src = new SlotSrc();
    src.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    src.slots.set(BX << 8 | BY, 37);
    const f = new GrassField();
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src); // the window is exactly this block's 8 x 8 cells
    let checked = 0;
    for (let cy = 0; cy < 8; cy++) for (let cx = 0; cx < 8; cx++) {
      const o = GRASS_CELL_OFFSET + grassCellIndex(cx, cy) * 4;
      expect(f.data[o + 2], `cell ${cx},${cy} slot`).toBe(38);
      expect(f.data[o + 3], `cell ${cx},${cy} index`).toBe(cx + 8 * cy);
      checked++;
    }
    expect(checked).toBe(64);
    // no slot (the source says -1), and a source without the method: the program falls back to the vertex densities
    src.slots.clear(); src.gen++;
    f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src);
    expect(f.data[GRASS_CELL_OFFSET + 2]).toBe(0); expect(f.data[GRASS_CELL_OFFSET + 3]).toBe(0);
    const bare = new FakeSrc();
    bare.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    const g = new GrassField();
    g.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), bare);
    expect(g.data[GRASS_CELL_OFFSET + 2]).toBe(0); expect(g.data[GRASS_CELL_OFFSET + 3]).toBe(0);
    // a cell of an unloaded neighbour block stays 0 beside the loaded one
    const h = new GrassField();
    src.slots.set(BX << 8 | BY, 3); src.gen++;
    h.update(camAt(GRASS_WIN_BACK + 4), camAt(GRASS_WIN_BACK), src); // window shifted east: its west half is block (5, 5), its east half block (6, 5), which is not loaded
    expect(h.data[GRASS_CELL_OFFSET + grassCellIndex(0, 3) * 4 + 2]).toBe(4);
    expect(h.data[GRASS_CELL_OFFSET + grassCellIndex(7, 3) * 4 + 2]).toBe(0);
  });

  it('setGround(false) packs no slots (the old placement: the program falls back to the vertex densities) and setGround(true) repacks them, with no change of camera or source', () => {
    const src = new SlotSrc();
    src.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    src.slots.set(BX << 8 | BY, 9);
    const f = new GrassField();
    const z = (): number => f.data[GRASS_CELL_OFFSET + 2];
    expect(f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src)).toBe(true);
    expect(z()).toBe(10);
    expect(f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src)).toBe(false); // nothing moved
    f.setGround(false);
    expect(f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src)).toBe(true); // the flag alone repacks
    expect(z()).toBe(0);
    expect(f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src)).toBe(false);
    f.setGround(true);
    expect(f.update(camAt(GRASS_WIN_BACK), camAt(GRASS_WIN_BACK), src)).toBe(true);
    expect(z()).toBe(10);
  });

  it('GrassInput.ground = false reaches the field through the pass (stage), and the host sets it from knobs.grassGround = false alone', async () => {
    const src = new SlotSrc();
    src.put(BX, BY, block(() => 0, () => GRASSLAND << 2));
    src.slots.set(BX << 8 | BY, 9);
    const field = new GrassField();
    const { GrassPass } = await import('../packages/acgl2/src/grass/GrassPass.js');
    const pass = new GrassPass({ gl: null as never, cache: null as never, executor: null as never, field, program: () => null, bindFrame: () => {} });
    const cam = [camAt(GRASS_WIN_BACK), 50, camAt(GRASS_WIN_BACK)];
    pass.stage({ ...GRASS_DEFAULTS, timeSec: 0 }, cam, src);
    expect(field.data[GRASS_CELL_OFFSET + 2]).toBe(10);
    pass.stage({ ...GRASS_DEFAULTS, timeSec: 0, ground: false }, cam, src);
    expect(field.data[GRASS_CELL_OFFSET + 2]).toBe(0);
    pass.stage({ ...GRASS_DEFAULTS, timeSec: 0, ground: true }, cam, src);
    expect(field.data[GRASS_CELL_OFFSET + 2]).toBe(10);
    const { GrassHost } = await import('../packages/renderer/src/dreamweave/acgl2/grassHost.ts');
    const host = new GrassHost({ record: { eligible: true, effect: true, shadows: false, high: false } });
    expect(host.input(null, 1, null, null, false)!.ground).toBe(false);
    expect(host.input(null, 1, null, null, null)!.ground).toBeUndefined();
    expect(host.input(null, 1, null, null, true)!.ground).toBeUndefined();
  });

  it('the World answers with its own slot for a block that has terrain, and -1 before the terrain, after the drop and out of range', () => {
    const r = rig();
    const slot = r.w.addBlock(idOf(10, 10));
    expect(r.w.grassBlockSlot(10, 10)).toBe(-1); // a slot, but no terrain yet: nothing to read cell layers of
    r.w.setBlockTerrain(slot, { landblockId: idOf(10, 10), heights: new Array(81).fill(0), terrain: new Array(81).fill(GRASSLAND << 2) });
    expect(r.w.grassBlockSlot(10, 10)).toBe(slot);
    expect(r.w.grassBlockSlot(11, 10)).toBe(-1);
    expect(r.w.grassBlockSlot(-1, 10)).toBe(-1); expect(r.w.grassBlockSlot(10, 256)).toBe(-1);
    const gen = r.w.grassGeneration();
    r.w.removeBlock(idOf(10, 10));
    expect(r.w.grassBlockSlot(10, 10)).toBe(-1);
    expect(r.w.grassGeneration()).toBeGreaterThan(gen); // the field repacks: a stale slot is never read
  });
});

describe('the density is halved (owner, 2026-12-21)', () => {
  it('the defaults and the shipped look carry half the old lattice density: 3 (was 6) and 1.1 (was 2.2) points per square metre; the brown types keep their sparse densities', () => {
    expect(GRASS_DEFAULT_DENSITY).toBe(3);
    expect(GRASS_DEFAULTS.density).toBe(3);
    expect(GRASS_STYLES[0]!.density).toBe(3);
    expect(GRASS_DEFAULT_CARD_DENSITY).toBe(1.1);
    expect(GRASS_STYLES[GRASS_DEFAULT_STYLE]!.density).toBe(1.1);
    expect(GRASS_DENSITY_BY_TYPE).toEqual({ 1: 1, 3: 1, 4: 0.45, 8: 0.15, 9: 1, 14: 0.25, 21: 1, 28: 1 });
  });

  it('the lattice a frame submits has half the instances: the shipped look 0.5 x (+-3 percent) of what 2.2 per m2 made at its radius, and the blade look likewise against 6', () => {
    const lat = { spacing: 0, half: 0, side: 0, radius: 0 };
    const shipped = GRASS_STYLES[GRASS_DEFAULT_STYLE]!;
    const n = (d: number, r: number): number => { const l = grassLattice(d, r, lat); return l.side * l.side; };
    expect(n(shipped.density, shipped.radiusM) / n(2.2, shipped.radiusM)).toBeGreaterThan(0.47);
    expect(n(shipped.density, shipped.radiusM) / n(2.2, shipped.radiusM)).toBeLessThan(0.53);
    expect(n(GRASS_DEFAULTS.density, GRASS_DEFAULTS.radiusM) / n(6, GRASS_DEFAULTS.radiusM)).toBeGreaterThan(0.47);
    expect(n(GRASS_DEFAULTS.density, GRASS_DEFAULTS.radiusM) / n(6, GRASS_DEFAULTS.radiusM)).toBeLessThan(0.53);
  });
});

describe('the programs that read the ground', () => {
  it('the three blade-family programs carry the ground read and the gate, in the vertex stage; the shell program (dev look) does not', () => {
    const srcs = grassProgramSources(['grass', 'grassBlade', 'grassCard', 'grassShell'], false);
    const by = (n: string): string => srcs.find((p) => p.name === n)!.vertex;
    for (const n of ['grass', 'grassBlade', 'grassCard']) {
      const v = by(n);
      expect(v, n).toContain('grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr)');
      expect(v, n).toContain('uniform sampler2DArray u_alpha;');
      expect(v, n).toContain('uniform usampler2D u_cells;');
    }
    expect(by('grassShell')).not.toContain('u_alpha');
    // the fragment stages are untouched by the ground read: none of them names its samplers
    for (const p of srcs) expect(p.fragment, p.name).not.toContain('u_alpha');
  });
});

describe('one GLSL source for the land composite: the grass and the land read a cell the same way', () => {
  const nums = (text: string): number[] => (text.replace(/vec2/g, '').match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const table = (name: string): number[] => nums(new RegExp(`${name}\\[4\\] = (?:vec2|int)\\[4\\]\\((.*)\\);`).exec(GLSL_LAND_ALPHA_CORNERS)![1]!);
  it('the JS twin of the alpha-map corner tables equals the GLSL text the land fragment and the grass both include', () => {
    expect(table('LAND_UV')).toEqual(LAND_UV_JS.flat());
    expect(table('SW_C')).toEqual([...SW_C_JS]);
    expect(table('SE_C')).toEqual([...SE_C_JS]);
    expect(table('NW_C')).toEqual([...NW_C_JS]);
  });
  it('the overlay frame per rotation: rotation 0 grows u east, 1 north, 2 west, 3 south (the map coordinate of the cell fractions)', () => {
    const u = (rot: number, x: number, y: number): number => landOverlayUvJs(rot, x, y)[0];
    expect([u(0, 0, 0), u(0, 1, 0), u(0, 0, 1)]).toEqual([0, 1, 0]);
    expect([u(1, 0, 0), u(1, 1, 0), u(1, 0, 1)]).toEqual([0, 0, 1]);
    expect([u(2, 0, 0), u(2, 1, 0), u(2, 0, 1)]).toEqual([1, 0, 1]);
    expect([u(3, 0, 0), u(3, 1, 0), u(3, 0, 1)]).toEqual([1, 1, 0]);
  });
  it('the land fragment and every blade-family grass vertex stage carry the shared decode (exactly once each)', () => {
    const count = (src: string): number => src.split(GLSL_LAND_LAYER_DECODE).length - 1;
    const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!;
    expect(count(land.fragment)).toBe(1);
    for (const p of grassProgramSources(GRASS_ALL_PROGRAMS).filter((x) => x.name !== 'grassShell')) expect(count(p.vertex), p.name).toBe(1);
  });
  it('preSharedLandFragment gives the earlier fragment back, refuses a fragment that is not the shared-decode text, and cannot hide another edit', () => {
    const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!;
    const pre = preSharedLandFragment(land.fragment);
    expect(pre).not.toContain('landOverlayFrame');
    expect(pre).toContain('vec2 e = pse - psw, n = pnw - psw;');
    expect(() => preSharedLandFragment(pre)).toThrow();
    const edited = land.fragment.replace('c = mix(c, ', 'c = mix(c + 0.0, ');
    expect(edited).not.toBe(land.fragment);
    expect(preSharedLandFragment(edited)).not.toBe(pre);
  });
});
