/**
 * Ground cover, what stands at a point (shaders/coverPlants.ts; docs/superpowers/specs/2027-01-01-ground-cover-design.md): the rule and the height cap, evaluated as the very GLSL the capture compiles
 * (tests/_harness/glslEval.ts), the per-ground switches, and the read of the drawn ground it shares with today's grass. What the planting table puts on each ground, and in which picture, is read back
 * from a real context (tools/lib/acgl2-smoke-cover-looks.ts, run by tools/acgl2-gl-smoke.ts): the hashing and the ground read are not evaluable.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_STYLES, GRASS_VTX_VEC4 } from '../packages/acgl2/src/grass/contract.js';
import {
  COVER_GROUNDS, COVER_MAX_HEIGHT_M, COVER_TYPES, GLSL_COVER_HEIGHT, coverExtraGround, coverMixedSource, coverRuleSource,
} from '../packages/acgl2/src/shaders/coverPlants.js';
import { grassHash, grassHash2, grassU01 } from '../packages/acgl2/src/shaders/grass.js';
import { GLSL_DRAWN_GROUND, GLSL_GRASS_GROUND } from '../packages/acgl2/src/shaders/grassGround.js';
import { COVER_KIND, coverPlaceSource } from '../packages/acgl2/src/shaders/groundCover.js';
import { grassVaryPoint } from '../packages/acgl2/src/shaders/grassStyles.js';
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

describe('green ground has no more plants than today', () => {
  it('over 200 x 200 m, as many points of the moved lattice carry a plant as style 8\'s, within 3 percent', () => {
    const varied = GRASS_STYLES[8]!, spacing = 1 / Math.sqrt(varied.density), SIDE = 200, X0 = 30000, Z0 = 18000, margin = 8;
    let eight = 0, cover = 0, swappedBase = 0;
    for (let tx = Math.floor((X0 - margin) / spacing); tx * spacing < X0 + SIDE + margin; tx++) {
      for (let tz = Math.floor((Z0 - margin) / spacing); tz * spacing < Z0 + SIDE + margin; tz++) {
        const h0 = grassHash2(tx, tz), m = grassVaryPoint(tx, tz, spacing, varied);
        const u = (tx + grassU01(h0)) * spacing + m.dx - X0, v = (tz + grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0))) * spacing + m.dz - Z0;
        if (u < 0 || v < 0 || u >= SIDE || v >= SIDE) continue;
        const rnd = grassU01(grassHash((h0 ^ 0xa511e9b3) >>> 0)), a = grassU01(grassHash((h0 ^ 0x1f83d9ab) >>> 0)), ty = GREEN[(tx & 0x7fff) % GREEN.length]!;
        if (rnd < 1) eight++; // green: today's density is 1
        const r = rule(ty, 0, rnd, 1, a);
        if (r !== 0) cover++;
        if (r === 1) swappedBase++;
      }
    }
    expect(eight).toBeGreaterThan(40000);
    expect(Math.abs(cover / eight - 1)).toBeLessThan(0.03);
    expect(swappedBase).toBe(cover); // with no road nothing but today's plants is planted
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
  it('the capture reads it once a point, and the kinds of the table are COVER_KIND\'s', () => {
    const v = coverPlaceSource(false).vertex;
    expect(count(v, 'drawnGround(cell.z')).toBe(1);
    for (const [name, k] of Object.entries(COVER_KIND)) expect(count(v, `const float K_${name.toUpperCase()} = ${k}.0;`), name).toBe(1);
  });
});
