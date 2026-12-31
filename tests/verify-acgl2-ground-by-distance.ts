/**
 * The pattern of the water, and (with the far-terrain schemes that keep full cells far out) of the ground, goes by the distance from the character, not by a block's cell count.
 *
 * Retail draws the terrain textures 8 times as large from the first reduced block on. The water's motion is in texture repeats, so the same river ran 8 times as fast past that ring and its pattern jumped in size there.
 * Everything here runs the SHIPPED GLSL text (glslEval) and reads where it samples the texture; the water text of before the change (OLD_WATER_LAYER) is the control that must show the ring.
 */
import { describe, expect, it } from 'vitest';
import { GLSL_WATER_FRAGMENT, GLSL_WATER_FRAGMENT_L2, GLSL_WA_DRIFT, GLSL_WA_FAR_WEIGHT, GLSL_WA_FLOW_SCALE, GLSL_WA_PACE, GLSL_WA_WARP, WATER_DRIFT_PACE_MIN } from '../packages/acgl2/src/shaders/water.js';
import { LAND_BROAD_FADE_M } from '../packages/acgl2/src/shaders/land.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { WATER_LOOK, WATER_LOOK2, WATER_TIME_PERIOD_S } from '../packages/acgl2/src/water/contract.js';
import { farLodByDistance } from '../packages/world-geom/src/farLod.js';
import { acgl2FarDetail, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { OLD_WATER_LAYER } from './_harness/preGroundPattern.ts';

type V = readonly number[];
const SIDES = [8, 4, 2, 1] as const, SCALES = [0.5, 1, 2] as const, RUNNING = 16, STILL = 17;
/** The text of one GLSL function, its `16u` literals as the evaluator reads them. */
const cut = (src: string, name: string): string => { const m = new RegExp(`(?:float|vec3|void) ${name}\\([\\s\\S]*?\\n\\}`).exec(src); expect(m, `${name} is in the text`).not.toBeNull(); return m![0].replace(/(\d)u\b/g, '$1').replace(/\buint\b/g, 'float'); };
const maths = { fract: (a: GVal): GVal => (a as number) - Math.floor(a as number) };
const drift = glslFunction(GLSL_WA_DRIFT, { fns: maths }), warp = glslFunction(GLSL_WA_WARP), flowScale = glslFunction(GLSL_WA_FLOW_SCALE), pace = glslFunction(GLSL_WA_PACE), farWeight = glslFunction(GLSL_WA_FAR_WEIGHT);
const cropOf = (side: number, scale: number): number => (side < 8 ? 0.25 : 1) * scale;

/** Every texture coordinate a layer sampler asks for, in repeats (east, south), in order. */
interface Sample { u: number; v: number; gx: V; gy: V }
interface At { side: number; scale: number; x: number; z: number; t: number; type: number; axis?: V; w?: number }
const sampler = (out: Sample[]) => (_l: GVal, ab: GVal, gx: GVal, gy: GVal, crop: GVal): GVal => { const [a, b] = ab as V, c = crop as number; out.push({ u: a * c, v: (1 - b) * c, gx: (gx as V).map((n) => n * c), gy: (gy as V).map((n) => n * c) }); return [1, 1, 1]; };
/** What a land fragment at block-local metres (x, z) hands a layer sampler: the cell fractions and their gradients for one metre a pixel. */
const frag = (q: At): { ab: V; gx: V; gy: V; crop: number; cell: number } => { const cell = 192 / q.side; return { ab: [(q.x / cell) % 1, (q.z / cell) % 1], gx: [1 / cell, 0], gy: [0, -1 / cell], crop: cropOf(q.side, q.scale), cell }; };

/** Level 2's sampler at a given weight of the broad pattern. */
function level2(q: At, far: number): Sample[] {
  const got: Sample[] = [], { ab, gx, gy, crop, cell } = frag(q);
  const names: Record<string, GVal> = { u_waMisc: [q.t, 2, 0, 0], u_sunDir: [0, 1, 0, q.scale], v_local: [q.x, q.z], g_waCell: cell, g_waFar: far, g_waW: q.w ?? 0.5, g_waAxis: q.axis ?? [1, 0] };
  const fns = { ...maths, terrainTexel: sampler(got), groundTexel: sampler(got), dwWaIsWater: (t: GVal): GVal => ((t as number) >= 16 && (t as number) <= 20 ? 1 : 0), dwWaDrift: drift, dwWaWarp: warp, dwWaFlowScale: flowScale };
  const pattern = glslFunction(cut(GLSL_WATER_FRAGMENT_L2, 'waPattern'), { names, fns });
  glslFunction(cut(GLSL_WATER_FRAGMENT_L2, 'waLayerRaw'), { names, fns: { ...fns, waPattern: pattern } })(1, q.type, ab, gx, gy, crop);
  return got;
}
/** Level 1's sampler: the shipped text, or the text of before the change. `drift + warp` is worked out as the text's dwWaPrepare does. */
function level1(q: At, src = GLSL_WATER_FRAGMENT): Sample[] {
  const got: Sample[] = [], { ab, gx, gy, crop } = frag(q), old = src === OLD_WATER_LAYER, period = 1 / crop;
  const p = old ? 1 : pace(q.side) as number, dp = old ? 1 : Math.max(p, WATER_DRIFT_PACE_MIN), wp = (warp(q.w ?? 0.5, period) as number) * p;
  const names: Record<string, GVal> = { u_waMisc: [q.t, 1, 0, 0], g_waDrift: WATER_LOOK.drift.map((r) => (drift(q.t, r * dp, period) as number) + wp), g_waPace: p, g_waW: q.w ?? 0.5, g_waAxis: q.axis ?? [1, 0] };
  glslFunction(cut(src, 'waLayer'), { names, fns: { ...maths, terrainTexel: sampler(got), groundTexel: sampler(got), dwWaIsWater: () => 1, dwWaFlowScale: flowScale } })(1, q.type, ab, gx, gy, crop);
  return got;
}
/** Distance between two texture coordinates on the repeating texture. */
const wrap = (a: number): number => Math.abs(a - Math.round(a));
const same = (a: Sample, b: Sample): void => { expect(wrap(a.u - b.u)).toBeLessThan(1e-6); expect(wrap(a.v - b.v)).toBeLessThan(1e-6); for (const k of ['gx', 'gy'] as const) a[k].forEach((n, i) => expect(n).toBeCloseTo(b[k][i], 9)); };
/** Metres a sample's pattern moves over a small time, the texture's size taken from its own gradient. */
const speed = (f: (t: number) => Sample[], t = 40.2, dt = 0.01): number => { const a = f(t)[0], b = f(t + dt)[0], len = 1 / Math.hypot(...a.gx); return Math.hypot(wrap(b.u - a.u), wrap(b.v - a.v)) * len / dt; };
const PLACES: Array<readonly [number, number]> = [[3.7, 11.2], [60.4, 100.9], [150.3, 47.6], [191.2, 2.3]];

describe('level 2 water: no ring', () => {
  it('a point of water samples the same texture whatever the cell count of its block, near, far and in the cross fade', () => {
    for (const type of [RUNNING, STILL]) for (const scale of SCALES) for (const far of [0, 0.4, 1]) for (const [x, z] of PLACES) {
      const full = level2({ side: 8, scale, x, z, t: 77.3, type, axis: [0.6, -0.8] }, far);
      expect(full.length).toBe((type === RUNNING ? 2 : 1) * (far > 0 && far < 1 ? 2 : 1)); // the second pattern costs samples only inside the cross fade
      for (const side of [4, 2, 1]) { const r = level2({ side, scale, x, z, t: 77.3, type, axis: [0.6, -0.8] }, far); expect(r.length).toBe(full.length); r.forEach((s, i) => same(s, full[i])); }
    }
  });
  it('control: the water of before ran 8 times as fast, and 8 times as large, from the first reduced block on', () => {
    const run = (side: number) => speed((t) => level1({ side, scale: 2, x: 60.4, z: 100.9, t, type: RUNNING }, OLD_WATER_LAYER));
    expect(run(8)).toBeCloseTo(1.44 - 0.072, 2); expect(run(4) / run(8)).toBeCloseTo(8, 6);
  });
  it('up close, on a full block, it is the water of before', () => {
    for (const type of [RUNNING, STILL]) for (const scale of [1, 2]) for (const [x, z] of PLACES) {
      const q: At = { side: 8, scale, x, z, t: 401.7, type, axis: [0.3, 0.9], w: 0.8 };
      const now = level2(q, 0), was = level1(q, OLD_WATER_LAYER);
      expect(now.length).toBe(was.length); now.forEach((s, i) => same(s, was[i]));
    }
  });
  it('the broad pattern is farPattern times as large and moves farPace times as fast in metres; both run on across cells and blocks', () => {
    const q = { side: 8, scale: 2, x: 60.4, z: 100.9, type: RUNNING } as const;
    const near = level2({ ...q, t: 40 }, 0)[0], far = level2({ ...q, t: 40 }, 1)[0];
    expect(near.gx[0] / far.gx[0]).toBeCloseTo(WATER_LOOK2.farPattern, 9);
    expect(speed((t) => level2({ ...q, t }, 1)) / speed((t) => level2({ ...q, t }, 0))).toBeCloseTo(WATER_LOOK2.farPace, 6);
    for (const w of [0, 1]) for (const scale of [1, 2]) { const p = { side: 4, scale, z: 31, t: 9, type: STILL }; same(level2({ ...p, x: 0 }, w)[0], level2({ ...p, x: 192 }, w)[0]); }
  });
  it('the cross fade goes by the distance from the character: none up close, whole far off, smooth between', () => {
    const [a, b] = WATER_LOOK2.farBlend;
    expect(farWeight(a)).toBe(0); expect(farWeight(b)).toBe(1); expect(farWeight((a + b) / 2)).toBeCloseTo(0.5, 9);
    expect(GLSL_WATER_FRAGMENT_L2).toContain('g_waFar = dwWaFarWeight( length( rel - u_waAnchor.xyz ) );');
  });
});

describe('level 1 water: one speed', () => {
  it('running water moves as many metres a second on every block; a full block is untouched', () => {
    for (const scale of SCALES) {
      const flow = (side: number): number => (flowScale(1 / cropOf(side, scale)) as number) * (pace(side) as number) * (192 / side);
      for (const side of SIDES) expect(flow(side) / flow(8), `side ${side}`).toBeCloseTo(1, 9);
    }
    const run = (side: number, src?: string) => speed((t) => level1({ side, scale: 2, x: 60.4, z: 100.9, t, type: RUNNING }, src));
    expect(run(4) / run(8)).toBeCloseTo(1, 6);
    level1({ side: 8, scale: 2, x: 60, z: 90, t: 12, type: RUNNING }).forEach((s, i) => same(s, level1({ side: 8, scale: 2, x: 60, z: 90, t: 12, type: RUNNING }, OLD_WATER_LAYER)[i]));
  });
});

it('every drift ends the water clock on a whole texture repeat, so none jumps when the clock wraps', () => {
  for (const r of WATER_LOOK.drift) for (const k of [1, WATER_DRIFT_PACE_MIN, WATER_LOOK2.farPace / WATER_LOOK2.farPattern]) expect(wrap(r * k * WATER_TIME_PERIOD_S), `${r} x ${k}`).toBeLessThan(1e-6);
});

describe('the ground by distance (landTexScale negative)', () => {
  const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((s) => s.name === 'land')!.fragment;
  const ground = (q: { side: number; scale: number; x: number; z: number }, broad: number): Sample[] => {
    const got: Sample[] = [], { ab, gx, gy, crop } = frag({ ...q, t: 0, type: 1 });
    glslFunction(cut(land, 'groundTexel'), { names: { g_broad: broad, u_sunDir: [0, 1, 0, -q.scale], v_local: [q.x, q.z], v_side: q.side }, fns: { terrainTexel: sampler(got) } })(1, ab, gx, gy, crop);
    return got;
  };
  it('off, it samples exactly what the land always did: one sample, the same arguments', () => {
    for (const side of SIDES) { const q = { side, scale: 2, x: 60.4, z: 100.9 }, { ab, crop } = frag({ ...q, t: 0, type: 1 }), s = ground(q, 0); expect(s.length).toBe(1); expect(s[0].u).toBe(ab[0] * crop); expect(s[0].v).toBe((1 - ab[1]) * crop); }
    expect(land).toContain('float g_broad = 0.0;');
    expect(land).toContain('if (u_sunDir.w < 0.0) g_broad =');
  });
  it('far off, a full block and a reduced one sample the same broad texture, which runs on across cells; a second sample only inside the cross fade', () => {
    for (const scale of [1, 2]) for (const [x, z] of PLACES) for (const side of [4, 2]) same(ground({ side, scale, x, z }, 1)[0], ground({ side: 8, scale, x, z }, 1)[0]);
    expect(1 / ground({ side: 8, scale: 2, x: 1, z: 1 }, 1)[0].gx[0]).toBeCloseTo(96, 9); // the size retail draws a block of 4 cells a side with
    expect(ground({ side: 8, scale: 2, x: 1, z: 1 }, 1).length).toBe(1); expect(ground({ side: 8, scale: 2, x: 1, z: 1 }, 0.5).length).toBe(2);
  });
  it('the fade is over by the distance the ring stands at now (3 blocks), and only the trial schemes use it', () => {
    expect(LAND_BROAD_FADE_M[0]).toBeGreaterThan(100); expect(LAND_BROAD_FADE_M[1]).toBeLessThanOrEqual(3 * 192);
    expect((['retail', 'medium', 'high', 'ultra', 'full'] as const).map(farLodByDistance)).toEqual([false, false, false, true, true]);
  });
});

it('the far detail knob takes a scheme name and nothing else', () => {
  expect(['ultra', 'full', 'high', 'x', '', null, undefined, 2].map(acgl2FarDetail)).toEqual(['ultra', 'full', 'high', null, null, null, null, null]);
  expect(createAcgl2Handle('?acgl2fardetail=full').knobs.farDetail).toBe('full');
  expect(createAcgl2Handle('').knobs.farDetail).toBeNull();
});
