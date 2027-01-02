/**
 * Ground cover, what stands at a point (shaders/coverPlants.ts; docs/superpowers/specs/2027-01-01-ground-cover-design.md): the rule and the height cap, evaluated as the very GLSL the capture compiles
 * (tests/_harness/glslEval.ts), the per-ground switches, and the read of the drawn ground it shares with today's grass. What the planting table puts on each ground, and in which picture, and that green ground carries as
 * many plants as today's, is read back from a real context (tools/lib/acgl2-smoke-cover-looks.ts, run by tools/acgl2-gl-smoke.ts): the hashing and the ground read are not evaluable.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_VTX_VEC4 } from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import {
  COVER_GROUNDS, COVER_MAX_HEIGHT_M, COVER_TYPES, GLSL_COVER_HEIGHT, GLSL_COVER_NOISE_AT, coverExtraGround, coverMixedSource, coverNothing, coverRuleSource,
} from '../packages/acgl2/src/shaders/coverPlants.js';
import { GLSL_DRAWN_GROUND, GLSL_GRASS_GROUND } from '../packages/acgl2/src/shaders/grassGround.js';
import { COVER_KIND, coverPlaceSource } from '../packages/acgl2/src/shaders/groundCover.js';
import { glslFunction } from './_harness/glslEval.ts';

type Rule = (ty: number, ro: number, rnd: number, keep: number, a: number) => number;
type Grounds = { rock: boolean; sand: boolean };
const ruleOf = (grounds?: Grounds): Rule => glslFunction(coverRuleSource(grounds)) as unknown as Rule;
const rule = ruleOf();

const ALL = Array.from({ length: 32 }, (_, i) => i);
const GREEN = [1, 3, 9, 21, 28], BARE = [15, 2, 27], ROCK = [0, 13, 23, 24, 26, 30, 31], SAND = [10, 11, 12];
/** Everything the spec lists as unchanged: marsh, patchy dirt, mossy rock, other dirt, water, lava, obsidian. */
const UNCHANGED = ALL.filter((t) => ![...GREEN, ...BARE, ...ROCK, ...SAND].includes(t));
const count = (text: string, part: string): number => text.split(part).length - 1;

describe('the rule, every terrain type', () => {
  it('the grounds are the spec\'s', () => {
    expect(COVER_TYPES).toEqual({ green: GREEN, bare: BARE, rock: ROCK, sand: SAND });
    expect(UNCHANGED).toEqual(expect.arrayContaining([4, 8, 14]));
  });

  it('a point today\'s grass would grow on still grows a green plant, on every ground, outside a road\'s edge', () => {
    for (const ty of ALL) for (const ro of [0, 0.04]) for (const a of [0.1, 0.9]) expect(rule(ty, ro, 0.2, 0.5, a), `type ${ty} road ${ro}`).toBe(1);
  });

  it('snow and ice gain nothing, road or not', () => {
    for (const ty of BARE) for (const ro of [0, 0.5, 1]) for (const a of [0.1, 0.9]) expect(rule(ty, ro, 0.6, 0.5, a), `type ${ty} road ${ro}`).toBe(0);
  });

  it('ground the spec leaves unchanged gains nothing of its own', () => {
    for (const ty of UNCHANGED) expect(rule(ty, 0, 0.6, 0.5, 0.1), `type ${ty}`).toBe(0);
    for (const ty of UNCHANGED) expect(rule(ty, 0.5, 0.6, 0.5, 0.1), `type ${ty} at a road's soft edge`).toBe(0);
  });

  it('green without today\'s grass and no road gains nothing', () => {
    for (const ty of GREEN) expect(rule(ty, 0, 0.6, 0.5, 0.1), `type ${ty}`).toBe(0);
  });

  it('the drawn road carries gravel and stones on every ground but snow and ice', () => {
    for (const ty of ALL.filter((t) => !BARE.includes(t))) expect(rule(ty, 1, 0.6, 0, 0.9), `type ${ty}`).toBe(2);
    for (const ty of [4, 10, 13]) expect(rule(ty, 0.81, 0.6, 0.5, 0.9), `type ${ty}`).toBe(2);
  });

  it('a road\'s soft edge on green ground takes up to half the points, before today\'s grass; elsewhere it takes none', () => {
    for (const ty of GREEN) {
      for (const ro of [0.05, 0.5, 0.8]) {
        expect(rule(ty, ro, 0.2, 0.5, 0.49), `type ${ty} road ${ro}`).toBe(2);
        expect(rule(ty, ro, 0.2, 0.5, 0.5), `type ${ty} road ${ro}`).toBe(1);
      }
    }
    for (const ty of [4, 8, 14, 10, 13]) expect(rule(ty, 0.5, 0.2, 0.5, 0.1), `type ${ty}`).toBe(1);
  });

  it('bare rock and sand get their own looks where today\'s grass does not grow', () => {
    for (const ty of ROCK) expect(rule(ty, 0, 0.6, 0.5, 0.1), `type ${ty}`).toBe(3);
    for (const ty of SAND) expect(rule(ty, 0, 0.6, 0.5, 0.1), `type ${ty}`).toBe(4);
  });
});

describe('rock and sand are switched off by one value each', () => {
  const inputs: Array<[number, number, number, number, number]> = [];
  for (const ty of ALL) for (const ro of [0, 0.5, 1]) for (const rnd of [0.2, 0.7]) for (const a of [0.1, 0.9]) inputs.push([ty, ro, rnd, 0.5, a]);

  it('both are on', () => {
    expect(COVER_GROUNDS).toEqual({ rock: true, sand: true });
    expect(coverRuleSource()).toBe(coverRuleSource(COVER_GROUNDS));
  });

  for (const [name, off, gone] of [['rock', { rock: false, sand: true }, 3], ['sand', { rock: true, sand: false }, 4]] as const) {
    it(`${name} off: rule ${gone} gives nothing and no other rule changes`, () => {
      const other = ruleOf(off);
      let changed = 0;
      for (const i of inputs) {
        const on = rule(...i);
        expect(other(...i), `inputs ${i.join(', ')}`).toBe(on === gone ? 0 : on);
        if (on === gone) changed++;
      }
      expect(changed).toBeGreaterThan(0);
    });

    it(`${name} off: its ground alone no longer makes a window or a cell read the drawn ground`, () => {
      const types = name === 'rock' ? ROCK : SAND;
      for (const ty of types) {
        const data = new Float32Array(GRASS_VTX_VEC4 * 4).map((_, i) => (i % 4 === 3 ? 1 : 0));
        data[4 * 40 + 3] = ty;
        expect(coverExtraGround(data), `type ${ty}`).toBe(true);
        expect(coverExtraGround(data, off), `type ${ty}`).toBe(false);
        expect(count(coverMixedSource(), `ty == ${ty}.0`)).toBe(1);
        expect(count(coverMixedSource(off), `ty == ${ty}.0`)).toBe(0);
      }
    });
  }

  it('with both off the capture still compiles a cell test that says no to every type', () => {
    expect(coverMixedSource({ rock: false, sand: false })).toContain('return false;');
  });
});

describe('the window holds ground only today\'s grass can grow on, or not', () => {
  const green = (): Float32Array => new Float32Array(GRASS_VTX_VEC4 * 4).map((_, i) => (i % 4 === 3 ? 1 : 0));
  it('green, snow and marsh alone: no; one road vertex, one rock or one sand vertex: yes', () => {
    const data = green();
    data[4 * 3 + 3] = 15; data[4 * 4 + 3] = 4; data[4 * 5 + 3] = 14;
    expect(coverExtraGround(data)).toBe(false);
    for (const [v, comp, value] of [[80, 2, 1], [0, 3, 13], [80, 3, 12]] as const) {
      const one = green();
      one[v * 4 + comp] = value;
      expect(coverExtraGround(one), `vertex ${v} component ${comp} = ${value}`).toBe(true);
    }
  });
});

describe('heights', () => {
  const height = glslFunction(GLSL_COVER_HEIGHT) as unknown as (size: number, vary: number) => number;
  it('nothing is taller than 0.8 m, and a shorter plant keeps its height', () => {
    expect(COVER_MAX_HEIGHT_M).toBe(0.8);
    expect(height(0.38, 1)).toBeCloseTo(0.38, 9);
    expect(height(0.8, 1)).toBeCloseTo(0.8, 9);
    for (const size of [0.1, 0.38, 0.66, 0.82, 1.4, 5]) for (const vary of [0.5, 1, 1.3, 1.9]) expect(height(size, vary)).toBeLessThanOrEqual(0.8);
  });
  it('the capture puts both kinds of plant through it, today\'s tuft and the table\'s', () => {
    const v = coverPlaceSource(false).vertex;
    expect(count(v, 'H = coverHeight(H, 1.0)')).toBe(1);
    expect(count(v, 'H = coverHeight(size.x, vary) * grow')).toBe(1);
  });
});

describe('the drifts stand where the approved look had them, with no seam', () => {
  const at = glslFunction(GLSL_COVER_NOISE_AT) as unknown as (origin: number[], wl: number[]) => number[];
  /** The approved look's position: the window origin cell modulo 1024 (which cut every drift at cell 1024). */
  const approved = (cell: number[], wl: number[]): number[] => [(cell[0]! % 1024) * 24 + wl[0]!, (cell[1]! % 1024) * 24 + wl[1]!];
  it('at cell 1328, 1432 the noise is read where the approved formula read it', () => {
    for (const wl of [[0, 0], [13.25, 70.5], [287.9, 1]]) expect(at([1328, 1432], wl)).toEqual(approved([1328, 1432], wl));
  });
  it('cells 1023 and 1024 (and 2047 and 2048) are next to each other in the noise too', () => {
    for (const edge of [1024, 2048]) {
      const west = at([edge - 1, 1432], [23.999, 5]), east = at([edge, 1432], [0, 5]);
      expect(east[0]! - west[0]!).toBeCloseTo(0.001, 6);
      expect(east[1]).toBe(west[1]);
    }
  });
  it('the capture reads the drifts there', () => {
    // from the window's cell and the fraction in it, both of the stable place
    expect(count(coverPlaceSource(false).vertex, 'coverNoiseAt(vec2(u_gW.xy + cc), sf * 24.0)')).toBe(1);
  });
});

describe('the drawn ground is read with today\'s own text', () => {
  /** From the cell address to the end of the road's opacities: one text for the density read and the type read. */
  const cellRead = (src: string): string => {
    const a = src.indexOf('  int cxy = int(cellXY + 0.5);'), b = src.indexOf('rOp[i] = grassOverlayOpacity', a);
    if (a < 0 || b < 0) throw new Error('no cell read');
    return src.slice(a, src.indexOf('\n      }\n    }\n  }\n', b));
  };
  it('the cell read and the composite call are the same in grassGround and drawnGround', () => {
    const read = cellRead(GLSL_GRASS_GROUND);
    expect(read.length).toBeGreaterThan(600);
    expect(cellRead(GLSL_DRAWN_GROUND)).toBe(read);
    const call = /grassGroundBlend\(float\(h & 31u\)[^;]*;/.exec(GLSL_GRASS_GROUND)![0];
    expect(count(GLSL_DRAWN_GROUND, call)).toBe(1);
  });
  it('the capture reads the drawn ground in every cell that is not one type all over, not only where a new ground or a road shows', () => {
    const v = coverPlaceSource(false).vertex;
    expect(count(v, 'if (mixed || !plain) {')).toBe(1);
    expect(count(v, 'keep = grassGroundKeep(')).toBe(0);
    expect(count(v, 'if (!mixed) ro = 0.0;')).toBe(1); // and a cell without road vertices gets no road: today's density there
  });

  it('the move of a road point is cut back to its own cell, strictly inside it, before it is applied', () => {
    const v = coverPlaceSource(false).vertex, cut = v.indexOf('shove = (clamp(fr + shove'), moved = v.indexOf('relCam += shove');
    expect(cut).toBeGreaterThan(0);
    expect(moved).toBeGreaterThan(cut);
    expect(v.slice(cut, moved)).toContain('0.0005, 0.9995'); // so the point stays in the cell the window read found to be no house's
  });

  it('whatever the capture decides it reads at the place worked out from the lattice\'s own numbers (acgl2-smoke-cover-looks.ts walks the camera over it)', () => {
    const v = coverPlaceSource(false).vertex, main = v.slice(v.lastIndexOf('void main()'));
    expect(main).toContain('vec2 at = ((vec2(wt) + jit) * spacing + mv) / 24.0;');
    for (const read of ['ivec2 cc = clamp(ivec2(floor(at)) - u_gW.xy', 'float road = mix(mix(vSW.z, vSE.z, sf.x)', 'drawnGround(cell.z, cell.w, sf, ', 'grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, sf)', 'vec2 q = sf + o / 24.0;', 'vec4 vNear = sf.y < 0.5']) expect(count(main, read), read).toBe(1);
  });

  it('a window with a block that is not loaded holds no more ground of the cover\'s own than its blocks do: a missing vertex is of no type', () => {
    const snow = { heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(15 << 2) };
    const src = { grassTerrain: (bx: number) => (bx === 101 ? null : snow), grassBuildingCell: () => false, grassGeneration: () => 1 };
    const field = new GrassField();
    field.updateCell(100 * 8 + 7, 100 * 8 + 4, src);
    const types = new Set(Array.from({ length: GRASS_VTX_VEC4 }, (_, v) => field.data[v * 4 + 3]!));
    expect([...types].sort((p, q) => p - q)).toEqual([-1, 15]); // the control: the window does reach into the missing block
    expect(ALL).not.toContain(-1);
    expect(coverExtraGround(field.data)).toBe(false);
    expect(coverNothing(field.data, false)).toBe(true);
  });

  it('the capture reads it once a point, and the kinds of the table are COVER_KIND\'s', () => {
    const v = coverPlaceSource(false).vertex;
    expect(count(v, 'drawnGround(cell.z')).toBe(1);
    for (const [name, k] of Object.entries(COVER_KIND)) expect(count(v, `const float K_${name.toUpperCase()} = ${k}.0;`), name).toBe(1);
  });
});
