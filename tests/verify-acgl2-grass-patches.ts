/**
 * Passive grass, the cards in patches (style 8; the shipped look, 9, plants the same; docs/superpowers/specs/2026-12-24-grass-patches-design.md): the style 5 cards moved into patches and clumps by GLSL_GRASS_VARY in the card
 * vertex stage. What is run here: the pass's draw, the GLSL helper functions against their JS twins (tests/_harness/glslEval.ts), and the twins over large areas. The hashing and the clump loop of the shader
 * are not evaluable: they and the twin are built from the one GRASS_VARY table, and the real compile is tools/glsl-compile-check.ts.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_BLOCK_FLOATS, GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, GRASS_STYLES, grassInputForStyle, type GrassFieldApi, type GrassInput, type GrassTerrainSource } from '../packages/acgl2/src/grass/contract.js';
import { GrassPass } from '../packages/acgl2/src/grass/GrassPass.js';
import { GLSL_GRASS_GROW, GRASS_I, GRASS_U, grassHash, grassHash2, grassPlacement, grassU01 } from '../packages/acgl2/src/shaders/grass.js';
import {
  GLSL_GRASS_VARY, GRASS_S, GRASS_VARY, grassCardPlacement, grassCardVertex, grassVaryDist, grassVaryField, grassVaryHeight, grassVaryNoise, grassVaryNoiseR, grassVaryPoint, grassVaryTint,
} from '../packages/acgl2/src/shaders/grassStyles.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const PLAIN = GRASS_STYLES[5]!, VARIED = GRASS_STYLES[8]!;
const SPACING = 1 / Math.sqrt(VARIED.density);

const fnText = (src: string, name: string): string => {
  const m = new RegExp(`(?:float|vec2|vec3) ${name}\\([^{]*\\{[\\s\\S]*?\\n\\}`).exec(src.replace(/^\/\/.*$/gm, ''));
  if (!m) throw new Error(`no ${name}`);
  return m[0];
};
const glsl = (name: string, fns: Record<string, (...a: GVal[]) => GVal> = {}) => glslFunction(fnText(GLSL_GRASS_VARY, name), { fns });
const close = (got: GVal, want: readonly number[]): void => { (got as number[]).forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 9)); };
const spread = (i: number, k: number): number => (i * k) % 1;

describe('the table row and the draw', () => {
  it('style 8 is style 5 with a smaller colour jitter and the variation numbers, and the shipped look plants it', () => {
    expect(GRASS_DEFAULT_STYLE).toBe(9);
    expect(VARIED).toEqual({ ...PLAIN, name: 'cards in patches', summary: VARIED.summary, colorJitter: 0.1, varyHeight: 0.24, varyPeriodM: 11, varyShiftM: 11, varyPull: 0.35 });
    for (const d of GRASS_STYLES.slice(0, 8)) expect([d.varyHeight, d.varyPeriodM, d.varyShiftM, d.varyPull], d.name).toEqual([0, 0, 0, 0]);
  });

  /** One GrassPass; each call of the returned function stages and draws one frame of `style` on it. */
  function passRig() {
    const fake = createFakeGl();
    const draws: number[][] = [], vec4s: number[][] = [], asked: string[] = [];
    const data = new Float32Array(GRASS_BLOCK_FLOATS);
    const field: GrassFieldApi = { data, originVx: 5, originVz: 7, rebuilds: 0, update: () => true, updateCell: () => true };
    const gl = new Proxy(fake.gl as object, {
      get(t, k) {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => { if (k === 'uniform4fv') vec4s.push(Array.from(a[1] as ArrayLike<number>)); return (v as (...x: unknown[]) => unknown).apply(t, a); };
      },
    }) as unknown as WebGL2RenderingContext;
    const cache = { bindVertexArray() {}, bindBufferBase() {}, note() {}, setAlphaToCoverage() {}, drawArraysInstanced(...a: number[]) { draws.push(a); } } as never;
    const handle = {} as WebGLProgram;
    const p = new GrassPass({ gl, cache, executor: { applyPipeline() {} } as never, field, program: (n) => { asked.push(n ?? 'grass'); return { name: n, handle, uDraw: null, uMultiPart: null, uPass: null } as never; }, bindFrame() {} });
    return (style: number) => {
      draws.length = 0; vec4s.length = 0; asked.length = 0;
      const input: GrassInput = { ...GRASS_DEFAULTS, timeSec: 3 };
      grassInputForStyle(style, input);
      const instances = p.stage(input, [10, 5, 20], {} as GrassTerrainSource);
      const count = p.draw(4);
      return { instances, count, draws: [...draws], asked: [...asked], sty: vec4s[0]!, uni: vec4s[1]! };
    };
  }
  const drawn = (style: number) => passRig()(style);

  it('the same instances, vertices per instance, draws, program and lattice uniforms as style 5; only the style uniforms differ (colour jitter and the variation)', () => {
    const a = drawn(5), b = drawn(8);
    expect(a.instances).toBeGreaterThan(1000);
    expect([b.instances, b.count, b.draws, b.asked]).toEqual([a.instances, a.count, a.draws, a.asked]);
    expect(b.asked).toEqual(['grassCard']);
    expect(b.uni).toEqual(a.uni);
    const changed = b.sty.map((v, i) => (v === a.sty[i] ? -1 : i)).filter((i) => i >= 0);
    expect(changed).toEqual([GRASS_S.jitter, GRASS_S.varyHeight, GRASS_S.varyPeriod, GRASS_S.varyShift, GRASS_S.varyPull]);
    expect([b.sty[GRASS_S.varyHeight], b.sty[GRASS_S.varyPeriod], b.sty[GRASS_S.varyShift], b.sty[GRASS_S.varyPull]].map((x) => +x!.toFixed(4))).toEqual([0.24, 11, 11, 0.35]);
  });

  it('style 5 carries 0 variation, after a style 8 frame on the same pass too (the card program then takes the old path)', () => {
    const slots = (s: number[]): number[] => [s[GRASS_S.varyHeight]!, s[GRASS_S.varyPeriod]!, s[GRASS_S.varyShift]!, s[GRASS_S.varyPull]!];
    expect(slots(drawn(5).sty)).toEqual([0, 0, 0, 0]);
    const frame = passRig();
    expect(slots(frame(8).sty).every((x) => x > 0)).toBe(true); // control: the frame before did write them
    expect(slots(frame(5).sty)).toEqual([0, 0, 0, 0]);
    expect(grassCardVertex()).toContain('if (hv > 0.0) { // cards in patches');
  });
});

// vnoiseG and varyPoint hash and loop, so glslEval cannot run them, and the golden hashes drop GLSL_GRASS_VARY as a whole: their text is written out here. Change it only together with the JS twins.
const PINNED_VNOISE_G = `vec3 vnoiseG(vec2 p) {
  vec2 i = floor(p), fr = p - i;
  ivec2 c = ivec2(i);
  return vnoiseBlend(u01(gHash2(c)), u01(gHash2(c + ivec2(1, 0))), u01(gHash2(c + ivec2(0, 1))), u01(gHash2(c + ivec2(1, 1))), fr);
}`;
const PINNED_VARY_POINT = `vec2 varyPoint(ivec2 wt, vec2 jit, vec2 w, float sp, float period, float shift, float pull, out float patch01, out uint clump) {
  vec3 A = vnoiseR(w, vec2(0.8, 0.6), period, vec2(0.0, 0.0)), B = vnoiseR(w, vec2(0.28, -0.96), period * 0.62, vec2(17.3, 9.1));
  patch01 = varyPatch(A.x, B.x);
  vec2 g = 0.6 * A.yz + 0.4 / 0.62 * B.yz;
  ivec2 cc = wt / 3;
  float best = 1e9; vec2 to = vec2(0.0); clump = 0u;
  for (int a = -1; a <= 1; a++) for (int b = -1; b <= 1; b++) {
    ivec2 c = cc + ivec2(a, b);
    uint h = gHash2(c + ivec2(7919, -104729));
    vec2 d = varyClumpOffset(vec2(c * 3 - wt), vec2(u01(h), u01(gHash(h ^ 0x68bc21ebu))), jit);
    float q = dot(d, d);
    if (q < best) { best = q; to = d; clump = h; }
  }
  return varyMove(to, g, sp, period, shift, pull, u01(gHash(clump ^ 0x3c6ef372u)));
}`;

describe('the GLSL text against the JS twins', () => {
  it('the text of vnoiseG and varyPoint is the pinned one', () => {
    expect(fnText(GLSL_GRASS_VARY, 'vnoiseG')).toBe(PINNED_VNOISE_G);
    expect(fnText(GLSL_GRASS_VARY, 'varyPoint')).toBe(PINNED_VARY_POINT);
  });
  it('value noise with its gradient (vnoiseBlend) on hashed corners, and the turned frame (vnoiseR)', () => {
    const blend = glsl('vnoiseBlend');
    const vnoiseR = glsl('vnoiseR', { vnoiseG: (p) => grassVaryNoise((p as number[])[0]!, (p as number[])[1]!) });
    for (let n = 0; n < 60; n++) {
      const x = 3000 + n * 1.731, y = 700 + n * 0.917;
      const ix = Math.floor(x), iy = Math.floor(y);
      const r = (a: number, b: number): number => grassU01(grassHash2(a, b));
      close(blend(r(ix, iy), r(ix + 1, iy), r(ix, iy + 1), r(ix + 1, iy + 1), [x - ix, y - iy]), grassVaryNoise(x, y));
      close(vnoiseR([x, y], [0.28, -0.96], 6.82, [17.3, 9.1]), grassVaryNoiseR(x, y, [0.28, -0.96], 6.82, [17.3, 9.1]));
    }
  });
  it('the twin\'s gradient is the slope of its value', () => {
    const e = 1e-5;
    for (let n = 0; n < 20; n++) {
      const x = 90.3 + n * 0.71, z = 41.7 + n * 1.13;
      const v = grassVaryNoise(x, z);
      expect((grassVaryNoise(x + e, z)[0] - v[0]) / e).toBeCloseTo(v[1], 3);
      expect((grassVaryNoise(x, z + e)[0] - v[0]) / e).toBeCloseTo(v[2], 3);
    }
  });
  it('the patch strength, the drawn distance, the height factor and the tint', () => {
    const patch = glsl('varyPatch'), dist = glsl('varyDist'), height = glsl('varyHeightFactor'), tint = glsl('varyTint');
    for (let n = 0; n < 80; n++) {
      const a = spread(n, 0.6180339), b = spread(n, 0.7548776);
      const t = Math.min(1, Math.max(0, (0.55 * a + 0.45 * b - 0.28) / 0.44));
      expect(patch(a, b)).toBeCloseTo(t * t * (3 - 2 * t), 9);
      expect(dist(a * 40, b * 40)).toBe(grassVaryDist(a * 40, b * 40));
      const h0 = grassHash2(n, 5), clump = grassHash2(7, n), patch01 = a;
      const u = (s: number, k: number): number => grassU01(grassHash((s ^ k) >>> 0));
      expect(height(0.24, patch01, u(h0, 0x1b873593), u(clump, 0x51ed270b))).toBeCloseTo(grassVaryHeight(0.24, patch01, h0, clump), 9);
      close(tint(0.24, patch01, u(clump, 0x12345678), u(clump, 0x7a1c55e3)), grassVaryTint(0.24, patch01, clump));
    }
  });
  it('the move of one point (varyClumpOffset over the clump cells, then varyMove) gives the twin\'s move', () => {
    const offset = glsl('varyClumpOffset'), move = glsl('varyMove');
    for (let n = 0; n < 40; n++) {
      const tx = 31000 + n * 7, tz = 18000 + n * 3;
      const h0 = grassHash2(tx, tz), jit = [grassU01(h0), grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0))];
      let best = 1e9, to = [0, 0], clump = 0;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const cx = Math.trunc(tx / 3) + a, cz = Math.trunc(tz / 3) + b;
        const h = grassHash2(cx + 7919, cz - 104729);
        const d = offset([cx * 3 - tx, cz * 3 - tz], [grassU01(h), grassU01(grassHash((h ^ 0x68bc21eb) >>> 0))], jit) as number[];
        const q = d[0]! * d[0]! + d[1]! * d[1]!;
        if (q < best) { best = q; to = d; clump = h; }
      }
      const f = grassVaryField((tx + jit[0]!) * SPACING, (tz + jit[1]!) * SPACING, 11);
      const m = move(to, [f.gx, f.gz], SPACING, 11, 11, 0.35, grassU01(grassHash((clump ^ 0x3c6ef372) >>> 0))) as number[];
      const twin = grassVaryPoint(tx, tz, SPACING, VARIED);
      expect(twin.clump).toBe(clump);
      expect(m[0]).toBeCloseTo(twin.dx, 9);
      expect(m[1]).toBeCloseTo(twin.dz, 9);
    }
  });
  it('the card vertex hands the move the point\'s own world position and tile', () => {
    expect(grassCardVertex()).toContain('rel += varyPoint(wt, jit, (vec2(wt) + jit) * spacing, spacing, u_gS[2].y, u_gS[2].z, u_gS[2].w, patch01, clump);');
    expect(grassCardVertex()).toContain('dist = varyDist(dist, length(rel));');
  });
});

// ---- over a large area ----------------------------------------------------------------------------------------------------------------------------------------------------------

const X0 = 30000, Z0 = 18000, SIDE = 200, BOX = 6, BOXES = Math.floor(SIDE / BOX);

/** Every card of a SIDE x SIDE m square away from the origin (the lattice is walked a margin wider, so cards moved across the edge are counted on both sides). */
function field(style: 5 | 8): { n: number; height: number; boxes: number[] } {
  const margin = 8, boxes = new Array<number>(BOXES * BOXES).fill(0);
  let n = 0, height = 0;
  for (let tx = Math.floor((X0 - margin) / SPACING); tx * SPACING < X0 + SIDE + margin; tx++) {
    for (let tz = Math.floor((Z0 - margin) / SPACING); tz * SPACING < Z0 + SIDE + margin; tz++) {
      const h0 = grassHash2(tx, tz);
      let x = (tx + grassU01(h0)) * SPACING, z = (tz + grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0))) * SPACING;
      let factor = 0.8 + 0.4 * grassU01(grassHash((h0 ^ 0x1b873593) >>> 0)); // style 5's height line
      if (style === 8) {
        const m = grassVaryPoint(tx, tz, SPACING, VARIED);
        x += m.dx; z += m.dz; factor = grassVaryHeight(VARIED.varyHeight, m.patch01, h0, m.clump);
      }
      const u = x - X0, v = z - Z0;
      if (u < 0 || v < 0 || u >= SIDE || v >= SIDE) continue;
      n++; height += factor;
      const bi = Math.floor(u / BOX), bj = Math.floor(v / BOX);
      if (bi < BOXES && bj < BOXES) boxes[bj * BOXES + bi]!++;
    }
  }
  return { n, height: height / n, boxes };
}
const mean = (a: readonly number[]): number => a.reduce((s, x) => s + x, 0) / a.length;
const variance = (a: readonly number[]): number => { const m = mean(a); return mean(a.map((x) => (x - m) ** 2)); };

describe('density and height over 200 x 200 m: redistributed, not thinned', () => {
  const plain = field(5), varied = field(8);
  it('the mean card density is within 3 percent and the mean height factor within 5 percent of style 5', () => {
    const density = varied.n / plain.n, height = varied.height / plain.height;
    console.log(`[grass-patches] cards ${plain.n} -> ${varied.n} (x${density.toFixed(4)}), mean height ${plain.height.toFixed(4)} -> ${varied.height.toFixed(4)} (x${height.toFixed(4)})`);
    expect(plain.n).toBeGreaterThan(40000);
    expect(Math.abs(density - 1)).toBeLessThan(0.03);
    expect(Math.abs(height - 1)).toBeLessThan(0.05);
  });
  it('the density over 6 m boxes spreads clearly more than style 5\'s (the control: one card per tile)', () => {
    const sd = (f: { boxes: number[] }): number => Math.sqrt(variance(f.boxes)) / mean(f.boxes);
    console.log(`[grass-patches] 6 m box density, sd / mean: style 5 ${sd(plain).toFixed(4)}, style 8 ${sd(varied).toFixed(4)}`);
    expect(sd(plain)).toBeLessThan(0.08);
    expect(sd(varied)).toBeGreaterThan(0.12);
    expect(sd(varied)).toBeGreaterThan(2 * sd(plain));
  });
});

/** The variance of the means along parallel lines, lines running across direction `deg`, averaged over several discs (equal line lengths at every angle). */
function lineMeanVariance(strength: (x: number, z: number) => number, deg: number): number {
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  const R = 110, step = 1.1, out: number[] = [];
  const discs = [[30000, 18000], [30900, 18700], [31800, 17300], [29100, 19400], [28200, 16100], [32700, 20500]] as const;
  for (const [ox, oz] of [...discs, ...discs.map(([x, z]) => [x + 2003, z + 1301] as const)]) {
    const lines: number[] = [];
    for (let t = -R / 2; t <= R / 2; t += step) {
      const half = Math.sqrt(R * R - t * t);
      let sum = 0, n = 0;
      for (let q = -half; q <= half; q += step) { sum += strength(ox + t * c - q * s, oz + t * s + q * c); n++; }
      lines.push(sum / n);
    }
    out.push(variance(lines));
  }
  return mean(out);
}

describe('the patch field has no bands along the map axes', () => {
  // Line means of the field ITSELF over many cells are the same at every angle for any value noise, so they cannot see a band. What the eye saw is where the field bends: its second derivative jumps at the
  // noise's cell edges, along the lattice's own lines. So the row / column check runs on the Laplacian of the patch strength.
  // This covers the patch STRENGTH, which drives height and tint. The card density follows the divergence of the gradient field the cards move up, which uses the same two rotations and is not measured
  // here (a review probe of it: axis / turned ratio 1.053 shipped, 1.267 for one unrotated layer).
  const bend = (f: (x: number, z: number) => number) => (x: number, z: number): number => {
    const e = 0.05;
    return (f(x + e, z) + f(x - e, z) + f(x, z + e) + f(x, z - e) - 4 * f(x, z)) / (e * e);
  };
  /** The larger of the column and row variance over the median variance of turned directions (none of them a layer's own axis). */
  const banding = (strength: (x: number, z: number) => number): number => {
    const f = bend(strength);
    const axis = Math.max(lineMeanVariance(f, 0), lineMeanVariance(f, 90));
    const turned = [11, 27, 52, 64, 101, 118, 143, 158].map((d) => lineMeanVariance(f, d)).sort((a, b) => a - b);
    return axis / ((turned[3]! + turned[4]!) / 2);
  };
  const smooth = (v: number): number => { const t = Math.min(1, Math.max(0, (v - 0.28) / 0.44)); return t * t * (3 - 2 * t); };
  it('the field, and each of its two turned layers alone, pass; ONE unrotated value-noise layer (the control) fails the same check', () => {
    const shipped = banding((x, z) => grassVaryField(x, z, 11).patch01);
    const control = banding((x, z) => smooth(grassVaryNoise(x / 11, z / 11)[0]));
    const layers = [[GRASS_VARY.rotA, 11, GRASS_VARY.offA], [GRASS_VARY.rotB, 11 * GRASS_VARY.periodB, GRASS_VARY.offB]] as const;
    for (const [rot, period, off] of layers) expect(banding((x, z) => smooth(grassVaryNoiseR(x, z, rot, period, off)[0])), `layer ${rot.join(', ')}`).toBeLessThan(1.35);
    console.log(`[grass-patches] axis / turned line-mean variance: shipped ${shipped.toFixed(3)}, one unrotated layer ${control.toFixed(3)}`);
    expect(shipped).toBeLessThan(1.2);
    expect(control).toBeGreaterThan(1.5);
  });
});

describe('stability and the edge of the lattice', () => {
  const lattice = (tileX: number, tileZ: number, fx: number, fz: number): { ints: number[]; uni: number[] } => {
    const uni = new Array<number>(16).fill(0);
    uni[GRASS_U.spacing] = SPACING; uni[GRASS_U.radius] = 32; uni[GRASS_U.fracX] = fx; uni[GRASS_U.fracZ] = fz;
    const ints = [0, 0, 0, 0];
    ints[GRASS_I.tileX] = tileX; ints[GRASS_I.tileZ] = tileZ;
    return { ints, uni };
  };

  it('a world tile has the same moved world position, height and tint from two different lattice centres', () => {
    const a = lattice(31500, 18900, 0.2, 0.7), b = lattice(31507, 18896, 0.9, 0.1);
    let n = 0, moved = 0;
    for (let tx = 31495; tx < 31512; tx++) for (let tz = 18890; tz < 18906; tz++) {
      const got = [a, b].map((l) => {
        const di = tx - l.ints[GRASS_I.tileX]!, dj = tz - l.ints[GRASS_I.tileZ]!;
        const p = grassCardPlacement(l.ints, l.uni, di, dj, VARIED)!;
        const h0 = grassHash2(tx, tz), own = grassPlacement(l.ints, l.uni, di, dj, [0, 0]);
        return {
          x: (l.ints[GRASS_I.tileX]! + l.uni[GRASS_U.fracX]!) * SPACING + p.x, z: (l.ints[GRASS_I.tileZ]! + l.uni[GRASS_U.fracZ]!) * SPACING + p.z,
          height: grassVaryHeight(VARIED.varyHeight, p.patch01, h0, p.clump), tint: grassVaryTint(VARIED.varyHeight, p.patch01, p.clump), move: Math.hypot(p.x - own[0], p.z - own[1]),
        };
      });
      expect(got[1]!.x).toBeCloseTo(got[0]!.x, 6);
      expect(got[1]!.z).toBeCloseTo(got[0]!.z, 6);
      expect(got[1]!.height).toBeCloseTo(got[0]!.height, 9);
      close(got[1]!.tint, got[0]!.tint);
      if (got[0]!.move > 0.1) moved++;
      n++;
    }
    expect(n).toBe(272);
    expect(moved).toBeGreaterThan(n / 2); // control: the cards of this check really are moved
  });

  it('a point whose own distance is at the radius has rise 0 wherever it moves; by the moved distance alone some would rise', () => {
    const grow = glslFunction(fnText(GLSL_GRASS_GROW, 'grassGrow')), radius = 32, band = 4;
    const l = lattice(31500, 18900, 0.5, 0.5);
    const half = Math.ceil(radius / SPACING) + 1;
    let rim = 0, inward = 0, movedOnly = 0;
    for (let di = -half; di <= half; di++) for (let dj = -half; dj <= half; dj++) {
      const own = grassPlacement(l.ints, l.uni, di, dj, [0, 0]);
      const d0 = Math.hypot(own[0], own[1]);
      if (Math.abs(d0 - radius) > 1) continue;
      const m = grassVaryPoint(l.ints[GRASS_I.tileX]! + di, l.ints[GRASS_I.tileZ]! + dj, SPACING, VARIED);
      const d1 = Math.hypot(own[0] + m.dx, own[1] + m.dz);
      // the rise of a point AT the radius (its own distance), with the longest end a card can have: the radius
      rim++;
      expect(grow(grassVaryDist(radius, d1), radius, band)).toBe(0);
      if (d1 < radius - 1e-6) inward++;
      if ((grow(d1, radius, band) as number) > 0) movedOnly++;
      if (d0 >= radius) expect(grassCardPlacement(l.ints, l.uni, di, dj, VARIED)).toBeNull();
      else expect(grassCardPlacement(l.ints, l.uni, di, dj, VARIED)!.dist).toBeGreaterThanOrEqual(d0);
    }
    expect(rim).toBeGreaterThan(100);
    expect(inward).toBeGreaterThan(0);
    expect(movedOnly).toBeGreaterThan(0); // control: the moved distance alone would draw them part grown
  });

  it('the card vertex rejects on the own distance before any noise work', () => {
    const v = grassCardVertex();
    const reject = v.indexOf('if (dist >= radius) { emitNothing(); return; }'), move = v.indexOf('rel += varyPoint(');
    expect(reject).toBeGreaterThan(0);
    expect(move).toBeGreaterThan(reject);
  });
});
