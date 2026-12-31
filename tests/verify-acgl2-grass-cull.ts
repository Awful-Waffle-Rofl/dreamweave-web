/**
 * Grass cards nobody can see stop early in the vertex stage (shaders/grassStyles.ts GLSL_GRASS_OFFSCREEN and the early end distance): each of a card's 18 vertices works out the whole placement, so a card that is
 * thinned out or off screen must leave before the patches, the ground read and the shadow taps. The pictures must not change, so every bound here is checked from the safe side: a card that could show is never dropped.
 * The old and the new program were also compared vertex by vertex on 1.5 million cards (dreamweave-web #1043).
 */
import { describe, expect, it } from 'vitest';
import { GRASS_BLOCK_FLOATS, GRASS_DEFAULTS, GRASS_DENSITY_BY_TYPE, GRASS_STYLES, GRASS_WIN_BACK, grassInputForStyle, type GrassFieldApi, type GrassTerrainSource } from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../packages/acgl2/src/grass/GrassPass.js';
import { GLSL_SWAY_CORE } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_GRASS_GROW, GRASS_ROOT_SINK, GRASS_SWAY_SCALE } from '../packages/acgl2/src/shaders/grass.js';
import { GLSL_GRASS_OFFSCREEN, GRASS_CARD_REACH, GRASS_VARY, GRASS_VARY_REACH, GRASS_VIEW_K, GRASS_W, grassBladeVertex, grassCardVertex, grassVaryPoint } from '../packages/acgl2/src/shaders/grassStyles.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { FakeSrc, block } from './_harness/grassFixtures.ts';

const D = GRASS_STYLES[8]!, SPACING = 1 / Math.sqrt(D.density);
/** A repeatable random stream (mulberry32). */
function stream(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
type V3 = [number, number, number];
/** A camera at the origin: its clip transform (x, y, w; the test reads no z) and the plane length the shader takes. */
function camera(yaw: number, pitch: number, fov: number, aspect: number) {
  const fw: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)], rt: V3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const up: V3 = [fw[1] * rt[2] - fw[2] * rt[1], fw[2] * rt[0] - fw[0] * rt[2], fw[0] * rt[1] - fw[1] * rt[0]];
  const sy = 1 / Math.tan(fov / 2), sx = sy / aspect, dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return { clip: (p: V3): number[] => [sx * dot(rt, p), sy * dot(up, p), 0, dot(fw, p)], k: [sx + 1, sy + 1] };
}

describe('the view test', () => {
  const off = glslFunction(GLSL_GRASS_OFFSCREEN) as (...a: GVal[]) => GVal;
  it('never drops a ground point with anything of it on screen, at any height it can have; and it drops most of what is out of view', () => {
    const r = stream(7);
    let dropped = 0, out = 0, kept = 0;
    for (let c = 0; c < 60; c++) {
      const cam = camera(r() * 6.2832, (r() - 0.6) * 2.4, 0.6 + r() * 1.2, 0.8 + r() * 1.6);
      for (let i = 0; i < 250; i++) {
        const x = (r() - 0.5) * 128, z = (r() - 0.5) * 128, lo = -6 - r() * 8, hi = lo + r() * 12, reach = 0.5 + r() * 5;
        const gone = off(cam.clip([x, lo, z]), cam.clip([x, hi, z]), cam.k, reach) as unknown;
        let seen = false;
        for (let k = 0; k < 40 && !seen; k++) {
          const a = r() * 6.2832, b = Math.acos(2 * r() - 1), m = reach * Math.cbrt(r());
          const q = cam.clip([x + m * Math.sin(b) * Math.cos(a), lo + (hi - lo) * r() + m * Math.cos(b), z + m * Math.sin(b) * Math.sin(a)]);
          seen = Math.abs(q[0]!) <= q[3]! && Math.abs(q[1]!) <= q[3]!;
        }
        if (gone) { dropped++; expect(seen, `camera ${c} point ${i}`).toBe(false); }
        if (!seen) out++; else kept++;
      }
    }
    expect(kept).toBeGreaterThan(1000); // points on screen were really tried
    expect(dropped).toBeGreaterThan(0.7 * out);
  });
  it('a point just outside a side is kept for as long as its reach could show, and dropped past it', () => {
    const cam = camera(0, 0, Math.PI / 2, 1); // 45 degrees to each side, facing +z
    const at = (x: number, reach: number): unknown => off(cam.clip([x, 0, 20]), cam.clip([x, 0, 20]), cam.k, reach);
    expect(at(20.5, 1)).toBeFalsy(); expect(at(19.9, 0)).toBeFalsy(); expect(at(23, 1)).toBeTruthy(); expect(at(-23, 1)).toBeTruthy();
    expect(off(cam.clip([0, 0, -9]), cam.clip([0, 0, -9]), cam.k, 1)).toBeTruthy(); // behind
  });
});

it('the plane length the program takes is never under the true one, off-centre views and any scale included', () => {
  const r = stream(3);
  for (let i = 0; i < 300; i++) {
    const cam = camera(r() * 6.2832, (r() - 0.5) * 3, 0.3 + r() * 1.8, 0.5 + r() * 2), s = 0.2 + r() * 3, ox = (r() - 0.5) * 1.5, oy = (r() - 0.5) * 1.5;
    const col = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((e) => { const c = cam.clip(e as V3); return [s * (c[0]! + ox * c[3]!), s * (c[1]! + oy * c[3]!), 0, s * c[3]!]; }); // columns 0 to 2: an off-centre projection adds a share of w
    const k = glslFunction(`vec2 k(float z) {\n  return ${GRASS_VIEW_K.replace(/u_viewProj\[(\d)\]\.([xyw])/g, (_m, c: string, a: string) => `(${col[+c]!['xyzw'.indexOf(a)]!.toFixed(9)})`)};\n}`, { fns: { length: (a: GVal): GVal => Math.hypot(...(a as readonly number[])) } })(0) as readonly number[];
    for (const [a, sign] of [[0, 1], [0, -1], [1, 1], [1, -1]] as const) expect(k[a]! + 1e-7).toBeGreaterThanOrEqual(Math.hypot(...col.map((c) => c[3]! + sign * c[a]!)));
  }
});

it('a card never draws further from its ground point than the reach: its width, height, lean, sway and sunk root, for every card look', () => {
  const sway = glslFunction(GLSL_SWAY_CORE) as (...a: number[]) => unknown, cards = GRASS_STYLES.filter((d) => d.program === 'grassCard');
  expect(cards.length).toBe(2);
  for (const d of cards) {
    const reach = new Function(`return ${GRASS_CARD_REACH.replace('u_gS[3].y', String(d.cardWidthM)).replace('u_g[2].x', String(d.heightM))}`)() as number;
    const hv = d.varyHeight, H = d.heightM * Math.max(1.2, (GRASS_VARY.cardBase + GRASS_VARY.cardSpan) * (1 + hv) * (1 + 0.5 * hv));
    let blow = 0;
    for (let p = 0; p < 1; p += 0.05) for (let t = 0; t < 20; t += 0.37) { const v = sway(H, H, p, t) as readonly number[]; blow = Math.max(blow, Math.hypot(v[0]!, v[2]!)); }
    expect(blow).toBeGreaterThan(0);
    const side = d.cardWidthM / 2 + H * hv * GRASS_VARY.lean + blow * GRASS_SWAY_SCALE * d.wind;
    expect(Math.hypot(side, H + GRASS_ROOT_SINK), d.name).toBeLessThan(reach);
  }
});

it('the reach covers the furthest the patches move a card (and is not idly wide)', () => {
  const bound = GRASS_VARY_REACH.tiles * D.varyPull * SPACING + GRASS_VARY_REACH.grad * D.varyShiftM / D.varyPeriodM;
  let worst = 0;
  for (let tx = -260; tx < 260; tx += 2) for (let tz = -260; tz < 260; tz += 3) { const m = grassVaryPoint(tx, tz, SPACING, D); worst = Math.max(worst, Math.hypot(m.dx, m.dz)); }
  expect(worst).toBeLessThan(bound);
  expect(worst).toBeGreaterThan(0.3 * bound);
});

it('the early end distance is the latest a card can have: no ground is denser than 1, and a thinner one ends sooner', () => {
  for (const v of Object.values(GRASS_DENSITY_BY_TYPE)) expect(v).toBeLessThanOrEqual(1);
  const end = glslFunction(/float grassEndDist\([\s\S]*?\n\}/.exec(GLSL_GRASS_GROW)![0]) as (...a: number[]) => number;
  for (const rnd of [0, 0.2, 0.5, 0.9, 0.999]) for (const radius of [32, 64]) for (const keep of [0, 0.15, 0.45, 0.8, 1]) expect(end(rnd, keep, D.farDensity, radius, D.fadeBandM)).toBeLessThanOrEqual(end(rnd, 1, D.farDensity, radius, D.fadeBandM));
});

describe('the card program', () => {
  it('leaves in this order: thinned out, out of view wherever it moves, [the move], out of view where it stands, [the ground read, the shadow taps]', () => {
    for (const receive of [false, true]) {
      const t = grassCardVertex(receive), main = t.slice(t.lastIndexOf('void main()'));
      const at = ['grassEndDist(rnd, 1.0, farD, radius, band)', 'viewK, reach + moveM)', 'rel += varyPoint(', 'grassOffScreen(root, root, viewK, reach)', 'grassGroundKeep(', ...(receive ? ['grassShadowVisCard('] : [])].map((s) => { expect(main.split(s).length, s).toBe(2); return main.indexOf(s); });
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(main).toMatch(/float moveM = hv > 0\.0 \? /);
    }
  });
  it('is the only one with the test: the blade program is as it was', () => { expect(grassBladeVertex(true)).not.toContain('grassOffScreen'); });
});

describe('the height range the test takes', () => {
  it('GrassField: whole metres rounded outwards over the loaded vertices, 0 and 0 with nothing loaded', () => {
    const src = new FakeSrc(), f = new GrassField(), at = (40 + GRASS_WIN_BACK) * 24;
    f.update(at, at, src); expect([f.minY, f.maxY]).toEqual([0, 0]);
    src.put(5, 5, block((c, r) => (c === 3 && r === 4 ? 9 : c === 1 && r === 1 ? 2 : 5), () => 1 << 2, Float32Array.from({ length: 256 }, (_, i) => 50 + i * 1.3)));
    f.update(at, at, src); expect([f.minY, f.maxY]).toEqual([52, 62]); // 52.6 and 61.7; the unloaded blocks' zeroes do not count
  });
  it('GrassPass hands it to the program, and a field without one gets a range nothing is outside of', () => {
    const run = (extra: Partial<GrassFieldApi>): number[] => {
      const fake = createFakeGl(), seen: number[][] = [];
      const gl = new Proxy(fake.gl as object, { get(t, k) { const v = (t as Record<string | symbol, unknown>)[k]; if (typeof v !== 'function') return v; return (...a: unknown[]) => { if (k === 'uniform4iv') seen.push(Array.from(a[1] as ArrayLike<number>)); return (v as (...x: unknown[]) => unknown).apply(t, a); }; } }) as unknown as WebGL2RenderingContext;
      const field: GrassFieldApi = { data: new Float32Array(GRASS_BLOCK_FLOATS), originVx: 5, originVz: 7, rebuilds: 0, update: () => true, updateCell: () => true, ...extra };
      const cache = { bindVertexArray() {}, bindBufferBase() {}, note() {}, drawArraysInstanced() {}, setAlphaToCoverage() {} } as never;
      const p = new GrassPass({ gl, cache, executor: { applyPipeline() {} } as never, field, program: (n) => ({ name: n, handle: {}, uDraw: null, uMultiPart: null, uPass: null }) as never, bindFrame() {} });
      p.stage(grassInputForStyle(8, { ...GRASS_DEFAULTS, timeSec: 1 }), [10, 5, 20], {} as GrassTerrainSource); p.draw(4);
      return seen[0]!;
    };
    expect([GRASS_W.minY, GRASS_W.maxY]).toEqual([2, 3]);
    expect(run({ minY: -3, maxY: 41 })).toEqual([5, 7, -3, 41]);
    const [, , lo, hi] = run({}); expect(lo).toBeLessThan(-10_000); expect(hi).toBeGreaterThan(10_000);
  });
});
