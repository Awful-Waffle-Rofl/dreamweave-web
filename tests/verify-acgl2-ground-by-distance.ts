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
const sampler = (out: Sample[]) => (_l: GVal, ab: GVal, gx: GVal, gy: GVal, crop: GVal): GVal => { const [a, b] = ab as V, c = crop as number; out.push({ u: a * c, v: (1 - b) * c, gx: (gx as V).map((n) => n * c), gy: (gy as V).map((n) => n * c) }); const len = 1 / Math.hypot(...out[out.length - 1].gx); return [len, len, len]; };
/** What a land fragment at block-local metres (x, z) hands a layer sampler: the cell fractions and their gradients for one metre a pixel. */
const frag = (q: At): { ab: V; gx: V; gy: V; crop: number; cell: number } => { const cell = 192 / q.side; return { ab: [(q.x / cell) % 1, (q.z / cell) % 1], gx: [1 / cell, 0], gy: [0, -1 / cell], crop: cropOf(q.side, q.scale), cell }; };

/** Runs a shipped `dwWaPrepare` and answers the globals it leaves: its assignments become locals, handed to `keep` at the end. */
function prepare(src: string, q: At, rel: V, anchor: V = [0, 0, 0]): Record<string, GVal> {
  const text = cut(src, 'dwWaPrepare'), names = [...text.matchAll(/^ {2}(g_\w+) = /gm)].map((m) => m[1]);
  const run = text.replace('void ', 'float ').replace(/^ {2}(g_\w+) = /gm, '  vec4 $1 = ').replace(/\n\}$/, `\n  return keep( ${names.join(', ')} );\n}`);
  let got: GVal[] = [];
  glslFunction(run, {
    names: { u_waMisc: [q.t, 2, 0, 0], u_waAnchor: [...anchor, 0], DW_WA_PERIOD: 384 },
    fns: { ...maths, mod: (a, b) => (a as V).map((x) => x - (b as number) * Math.floor(x / (b as number))), dwWaNoised: () => [q.w ?? 0.5, 0, 0], dwWaFlowAxis: () => q.axis ?? [1, 0], dwWaDrift: drift, dwWaWarp: warp, dwWaPace: pace, dwWaFarWeight: farWeight, keep: (...a) => { got = a; return 0; } },
  })(rel, cropOf(q.side, q.scale), q.side);
  return Object.fromEntries(names.map((n, i) => [n, got[i]]));
}

/** Level 2's sampler at a given weight of the broad pattern; `.color` = what it answers, each sample's colour being the metres its pattern repeats over. */
function level2(q: At, far: number): Sample[] & { color?: V } {
  const got: Sample[] & { color?: V } = [], { ab, gx, gy, crop } = frag(q), cell = prepare(GLSL_WATER_FRAGMENT_L2, q, [0, 0, 0]).g_waCell;
  const names: Record<string, GVal> = { u_waMisc: [q.t, 2, 0, 0], u_sunDir: [0, 1, 0, q.scale], v_local: [q.x, q.z], g_waCell: cell, g_waFar: far, g_waW: q.w ?? 0.5, g_waAxis: q.axis ?? [1, 0] };
  const fns = { ...maths, terrainTexel: sampler(got), groundTexel: sampler(got), dwWaIsWater: (t: GVal): GVal => ((t as number) >= 16 && (t as number) <= 20 ? 1 : 0), dwWaDrift: drift, dwWaWarp: warp, dwWaFlowScale: flowScale };
  const pattern = glslFunction(cut(GLSL_WATER_FRAGMENT_L2, 'waPattern'), { names, fns });
  got.color = glslFunction(cut(GLSL_WATER_FRAGMENT_L2, 'waLayerRaw'), { names, fns: { ...fns, waPattern: pattern } })(1, q.type, ab, gx, gy, crop) as V;
  return got;
}
/** Level 1's sampler: the shipped text with the state its own dwWaPrepare leaves, or the text of before the change. */
function level1(q: At, src = GLSL_WATER_FRAGMENT, broad = 0): Sample[] & { color?: V } {
  const got: Sample[] & { color?: V } = [], { ab, gx, gy, crop } = frag(q);
  const names: Record<string, GVal> = { u_waMisc: [q.t, 1, 0, 0], u_sunDir: [0, 1, 0, -q.scale], v_local: [q.x, q.z], v_side: q.side, g_broad: broad, ...prepare(src, q, [0, 0, 0]) };
  const fns: Record<string, (...a: GVal[]) => GVal> = { ...maths, terrainTexel: sampler(got), groundTexel: sampler(got), dwWaIsWater: () => 1, dwWaFlowScale: flowScale };
  if (src.includes('vec3 waTexel(')) fns.waTexel = glslFunction(cut(src, 'waTexel'), { names, fns });
  got.color = glslFunction(cut(src, 'waLayer'), { names, fns })(1, q.type, ab, gx, gy, crop) as V;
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
    const q: At = { side: 8, scale: 2, x: 60.4, z: 100.9, t: 9, type: STILL };
    for (const [d, w] of [[0, 0], [a, 0], [(a + b) / 2, 0.5], [b, 1], [5000, 1]]) expect(prepare(GLSL_WATER_FRAGMENT_L2, q, [30 + d, -2, 7], [30, -2, 7]).g_waFar, `${d} m`).toBeCloseTo(w, 9);
  });
  it('the weight is the BROAD pattern\'s: the small one alone up close, the broad one alone far off, their mix between', () => {
    for (const type of [RUNNING, STILL]) for (const [w, want] of [[0, 12], [0.25, 12 * 0.75 + 96 * 0.25], [1, 96]]) for (const c of level2({ side: 4, scale: 2, x: 60.4, z: 100.9, t: 9, type }, w).color!) expect(c).toBeCloseTo(want, 6);
  });
  it('at a landTexScale below 1 the broad pattern is held to the block, and still flows at a speed the eye can follow', () => {
    for (const scale of [0.5, 0.125]) { const q = { side: 8, scale, x: 60.4, z: 100.9, type: RUNNING } as const; expect(1 / level2({ ...q, t: 40 }, 1)[0].gx[0]).toBeCloseTo(192, 6); expect(speed((t) => level2({ ...q, t }, 1))).toBeCloseTo(8.21, 1); }
  });
});

describe('level 1 water: one speed', () => {
  it('running water moves as many metres a second on every block; a full block is untouched', () => {
    for (const scale of SCALES) {
      const flow = (side: number): number => (flowScale(1 / cropOf(side, scale)) as number) * (pace(side) as number) * (192 / side);
      for (const side of SIDES) expect(flow(side) / flow(8), `side ${side}`).toBeCloseTo(1, 9);
    }
    const run = (side: number, type: number) => speed((t) => level1({ side, scale: 2, x: 60.4, z: 100.9, t, type }));
    expect(run(8, RUNNING)).toBeGreaterThan(1.3); expect(run(4, RUNNING) / run(8, RUNNING)).toBeCloseTo(1, 6);
    // the noise warp shifts the pattern as many metres on a reduced block as on a full one
    const warpM = (side: number): number => { const g = (w: number): number => (prepare(GLSL_WATER_FRAGMENT, { side, scale: 2, x: 60, z: 90, t: 0, type: STILL, w }, [0, 0, 0]).g_waDrift as V)[0]; return (g(1) - g(0)) * 192 / side; };
    for (const side of [4, 2, 1]) expect(warpM(side)).toBeCloseTo(warpM(8), 9);
    // still water: the same on 8 and 4 cells a side; its rate cannot go lower on the water clock, so 2 and 1 cells drift 2 and 4 times as fast
    for (const [side, k] of [[4, 1], [2, 2], [1, 4]]) expect(run(side, STILL) / run(8, STILL), `still, side ${side}`).toBeCloseTo(k, 6);
    level1({ side: 8, scale: 2, x: 60, z: 90, t: 12, type: RUNNING }).forEach((s, i) => same(s, level1({ side: 8, scale: 2, x: 60, z: 90, t: 12, type: RUNNING }, OLD_WATER_LAYER)[i]));
  });
});

describe('level 1 water under a ground that goes by distance (Low water with the High ground row)', () => {
  const q = { side: 8, x: 60.4, z: 100.9, axis: [0.6, -0.8] } as const;
  it('far off it repeats over the ground\'s own broad size and moves as many metres a second as up close; between, the two mix by the ground\'s weight', () => {
    for (const type of [RUNNING, STILL]) for (const scale of [1, 2]) {
      const near = level1({ ...q, scale, t: 40, type }), far = level1({ ...q, scale, t: 40, type }, undefined, 1);
      expect(far.length).toBe(near.length);
      expect(near[0].gx[0] / far[0].gx[0]).toBeCloseTo(8, 9);
      expect(1 / far[0].gx[0]).toBeCloseTo(192 / scale, 6); // what groundTexel draws the ground with (the test below)
      const v = (broad: number): number => speed((t) => level1({ ...q, scale, t, type }, undefined, broad));
      expect(v(1)).toBeCloseTo(v(0), 6);
      // a reduced block, on screen until High's plan reaches it, keeps its own speed too
      for (const side of [4, 2, 1]) { const r = (broad: number): number => speed((t) => level1({ ...q, side, scale, t, type }, undefined, broad)); expect(r(1) / r(0), `side ${side}, type ${type}`).toBeCloseTo(1, 6); }
    }
    for (const type of [RUNNING, STILL]) for (const [w, want] of [[0, 12], [0.25, 12 * 0.75 + 96 * 0.25], [1, 96]]) for (const c of level1({ ...q, scale: 2, t: 9, type }, undefined, w).color!) expect(c).toBeCloseTo(want, 6);
  });
  it('the broad pattern does not jump when the small one\'s drift starts over, and runs on across blocks', () => {
    const at = 1 / WATER_LOOK.drift[0], s = (t: number, x = 60.4): Sample => level1({ ...q, scale: 2, t, x, type: STILL }, undefined, 1)[0];
    const a = s(at - 0.01), b = s(at + 0.01); expect(Math.hypot(wrap(b.u - a.u), wrap(b.v - a.v)) * 96).toBeLessThan(0.01);
    same(s(9, 0), s(9, 192));
  });
});

it('every drift ends the water clock on a whole texture repeat, so none jumps when the clock wraps', () => {
  for (const r of WATER_LOOK.drift) for (const k of [1, WATER_DRIFT_PACE_MIN, WATER_LOOK2.farPace / WATER_LOOK2.farPattern]) expect(wrap(r * k * WATER_TIME_PERIOD_S), `${r} x ${k}`).toBeLessThan(1e-6);
});

describe('the ground by distance (landTexScale negative)', () => {
  const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((s) => s.name === 'land')!.fragment;
  const ground = (q: { side: number; scale: number; x: number; z: number }, broad: number): Sample[] & { color?: V } => {
    const got: Sample[] & { color?: V } = [], { ab, gx, gy, crop } = frag({ ...q, t: 0, type: 1 });
    got.color = glslFunction(cut(land, 'groundTexel'), { names: { g_broad: broad, u_sunDir: [0, 1, 0, -q.scale], v_local: [q.x, q.z], v_side: q.side }, fns: { terrainTexel: sampler(got) } })(1, ab, gx, gy, crop) as V;
    return got;
  };
  it('off, it samples exactly what the land always did: one sample, the same arguments', () => {
    for (const side of SIDES) { const q = { side, scale: 2, x: 60.4, z: 100.9 }, { ab, crop } = frag({ ...q, t: 0, type: 1 }), s = ground(q, 0); expect(s.length).toBe(1); expect(s[0].u).toBe(ab[0] * crop); expect(s[0].v).toBe((1 - ab[1]) * crop); }
    expect(land).toContain('float g_broad = 0.0;');
    expect(land).toContain('if (u_sunDir.w < 0.0) g_broad = groundBroad(side, length(v_rel - u_fogOrigin.xyz * u_fogOrigin.w));');
  });
  it('far off, a full block and a reduced one sample the same broad texture, which runs on across cells; a second sample only inside the cross fade', () => {
    for (const scale of [1, 2]) for (const [x, z] of PLACES) for (const side of [4, 2]) same(ground({ side, scale, x, z }, 1)[0], ground({ side: 8, scale, x, z }, 1)[0]);
    expect(1 / ground({ side: 8, scale: 2, x: 1, z: 1 }, 1)[0].gx[0]).toBeCloseTo(96, 9); // the size retail draws a block of 4 cells a side with
    expect(ground({ side: 8, scale: 2, x: 1, z: 1 }, 1).length).toBe(1); expect(ground({ side: 8, scale: 2, x: 1, z: 1 }, 0.5).length).toBe(2);
  });
  it('the weight is the broad texture\'s, none up close and whole past the fade; a reduced block is broad at any distance', () => {
    const w = glslFunction(cut(land, 'groundBroad')), [a, b] = LAND_BROAD_FADE_M;
    expect([0, a, (a + b) / 2, b, 9000].map((d) => w(8, d))).toEqual([0, 0, 0.5, 1, 1]);
    for (const side of [4, 2, 1]) expect(w(side, 0)).toBe(1);
    for (const [k, want] of [[0, 12], [0.25, 12 * 0.75 + 96 * 0.25], [1, 96]]) for (const c of ground({ side: 8, scale: 2, x: 60.4, z: 100.9 }, k).color!) expect(c).toBeCloseTo(want, 6);
  });
  it('the fade is over by the distance the ring stands at now (3 blocks), and only High uses it', () => {
    expect(LAND_BROAD_FADE_M[0]).toBeGreaterThan(100); expect(LAND_BROAD_FADE_M[1]).toBeLessThanOrEqual(3 * 192);
    expect((['retail', 'medium', 'high'] as const).map(farLodByDistance)).toEqual([false, false, true]);
  });
});
