/**
 * The DEV look family of the passive grass (grass/contract.ts GRASS_STYLES, `?acgl2grassstyle=N`): three programs next to today's `grass` program, which is left exactly as it was (style 0).
 * NOT retail, NOT a decision: these exist so the owner can compare looks before one is built for real. Compiled lazily, in the grass ProgramSet, only when a frame carries `GrassInput.style`.
 *
 *   grassBlade   styles 1 thin blades, 2 tufts, 3 wispy, 4 patches. One lattice point = one clump of `tuftMin..tuftMax` blades (1 = a single blade). A blade is a TRIANGLE_STRIP of 2 * pairs + 1
 *                vertices (pairs of left / right vertices and one tip); blades of a clump are joined by two repeated vertices (degenerate triangles), `GRASS_BLADE_STRIDE`. The blade curves
 *                (quadratic bend along its facing), and its normal is bent across the width (a vertex on the left edge lights as if it faced left, the right edge right, the middle straight up) so a
 *                blade does not light as a flat slab. Colour = the ground tone of the nearest terrain vertex with a per-blade value / hue jitter, darker and cooler at the root, lighter and yellower at the tip.
 *   grassCard    style 5. One lattice point = `cardQuads` vertical quads crossed at equal angles; the FRAGMENT shader draws `cardBlades` thin blades per quad analytically (no texture: all 16 units are
 *                taken), alpha tested. Style 8 is style 5's cards moved into patches and clumps (GLSL_GRASS_VARY, behind `u_gS` varyHeight > 0); style 9, the shipped look, is 8's plants through shaders/groundCover.ts.
 *   grassShell   styles 6 and 7. `shells` copies of the terrain, shell k lifted k * shellStepM over the ground. One instance = one shell, the vertex id walks a world-snapped grid of quads (24 / gridM
 *                per terrain cell, so every quad lies inside one cell and its diagonal is the cell's own), heights from the same exact triangle function as the blades. A hashed per-pixel strand mask
 *                thins with shell height; the shells fade out earlier with height and distance.
 *
 * Soft edges (wispy tips, card edges): `u_gS[0].x` = 0 hard alpha test, 1 alpha-to-coverage (the pass chose it because the target is multisampled; the pipeline has SAMPLE_ALPHA_TO_COVERAGE on and a
 * ONE / ZERO colour blend, like the foliage clip draw), 2 bayer dither (no multisample). There is NO real blending: 100k blades cannot be sorted.
 *
 * Uniforms (set per draw by GrassPass; the window block `Grass` is the same one the `grass` program reads):
 *   u_gI  ivec4  tileX, tileZ, side, half     as in the `grass` program (a shell draw's lattice is its grid: side x side quads)
 *   u_gW  ivec4  window origin vertex (world cell x, z) (the integer the strand hash and the patch noise key on), then the lowest and highest ground of the window, whole metres (the card program's view test)
 *   u_g[4] vec4  as in the `grass` program (GRASS_U), the radius and spacing of THIS draw
 *   u_gS[4] vec4 GRASS_S below
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_DETAIL_FADE, GLSL_FOG_COLOR_HAZE, GLSL_PRECISION, GLSL_SWAY_CORE, GLSL_VERTEX_FOG, GLSL_FRAGMENT_FOG, GLSL_VERSION, vertexLight,
} from './common.js';
import { GRASS_CELL_M, GRASS_CELL_VEC4, GRASS_GROUND_TONES, GRASS_GROUND_TONE_DEFAULT, GRASS_ROAD_CUTOFF, GRASS_VTX_VEC4, GRASS_WIN_CELLS, GRASS_WIN_VERTS, type GrassStyleDef } from '../grass/contract.js';
import { GLSL_SHADOW_RECEIVE_GRASS, GLSL_SHADOW_RECEIVE_GRASS_CARD, GRASS_CARD_SHADOW_PAD_M } from './shadow.js';
import { GLSL_GRASS_GROUND } from './grassGround.js';
import { COMP, GLSL_GRASS_GLOW, GLSL_GRASS_GROW, GLSL_GRASS_HASH, GLSL_GRASS_HEIGHT, GLSL_GRASS_SLOPE, GRASS_FADE_SOLID, GRASS_ROOT_SINK, GRASS_I, GRASS_SWAY_SCALE, GRASS_U, f, grassHash, grassHash2, grassPlacement, grassSlot, grassSlot2, grassU01 } from './grass.js';

/** The float slots of `uniform vec4 u_gS[4]` (slot = 4 * vec4 index + component): GrassPass writes by this table and the shader reads by it. */
export const GRASS_S = {
  alphaMode: 0, pairs: 1, tuftMin: 2, tuftMax: 3,
  curve: 4, tipFade: 5, heightVar: 6, jitter: 7,
  patchPeriod: 8, patchLow: 9, patchHigh: 10, edgeSpare: 11,
  /** cards in patches (GLSL_GRASS_VARY). The card program reads no patch slot, so these share the indices the blade program's patch slots (and the spare) use. */
  varyHeight: 8, varyPeriod: 9, varyShift: 10, varyPull: 11,
  /** cards: quads, width m, blades per quad; shells: shell count, lift per shell m, strand edge m. */
  k0: 12, k1: 13, k2: 14, k3: 15,
  /** ground cover: the distance in metres past which a plant's second and third card narrow away (0 = never). The card program reads no k3, so they share the index. */
  coverFar: 15,
  /** ground cover: 1 while the window holds road, bare rock or sand (shaders/coverPlants.ts coverExtraGround). The card program reads no k2 in its vertex stage, so they share the index. */
  coverExtra: 14,
} as const;
/** The components of `uniform ivec4 u_gW`. */
export const GRASS_W = { originVx: 0, originVz: 1, minY: 2, maxY: 3 } as const;

/** The share of strand cells that grow a strand at full grass density (the rest show the ground). */
export const GRASS_SHELL_PRESENCE = 0.65;

/** Per-instance vertices of a clump: `tuftMax` blades of `2 * pairs + 1` vertices plus two joining vertices each (one blade needs no join). */
export function grassBladeVerts(d: Pick<GrassStyleDef, 'pairs' | 'tuftMax'>): number {
  const v = 2 * d.pairs + 1;
  return d.tuftMax <= 1 ? v : d.tuftMax * (v + 2);
}
/** Per-instance vertices of a card: `cardQuads` quads of 4 vertices plus two joining vertices each. */
export function grassCardVerts(d: Pick<GrassStyleDef, 'cardQuads'>): number { return d.cardQuads * 6; }
/** Per-instance vertices of a shell: the grid's `side` x `side` quads of 6 vertices (two triangles). */
export function grassShellVerts(side: number): number { return side * side * 6; }

const gs = (slot: number): string => `u_gS[${slot >> 2}].${COMP[slot & 3]}`;
const gu = grassSlot;

/** The ground tone chain, generated from GRASS_GROUND_TONES so the shader and the table cannot drift apart. */
function toneFunction(): string {
  const lines = Object.entries(GRASS_GROUND_TONES).map(([t, c]) => `  if (ty == ${t}) return vec3(${f(c[0])}, ${f(c[1])}, ${f(c[2])});`);
  const d = GRASS_GROUND_TONE_DEFAULT;
  return `vec3 groundTone(int ty) {
${lines.join('\n')}
  return vec3(${f(d[0])}, ${f(d[1])}, ${f(d[2])});
}
`;
}

/** Value noise on the hash lattice, the patch field and the per-blade colour jitter. */
export const GLSL_STYLE_HELPERS = `float vnoise(vec2 p) {
  vec2 i = floor(p), fr = fract(p);
  fr = fr * fr * (3.0 - 2.0 * fr);
  ivec2 c = ivec2(i);
  return mix(mix(u01(gHash2(c)), u01(gHash2(c + ivec2(1, 0))), fr.x), mix(u01(gHash2(c + ivec2(0, 1))), u01(gHash2(c + ivec2(1, 1))), fr.x), fr.y);
}
float patchField(vec2 w, float period) { return 0.65 * vnoise(w / period) + 0.35 * vnoise(w / (period * 0.37) + vec2(17.3, 9.1)); }
vec3 colorJitter(vec3 base, uint h, float jit) {
  float v = u01(h) - 0.5, hs = u01(gHash(h ^ 0x51ed270bu)) - 0.5;
  return base * (1.0 + jit * 2.0 * v) * vec3(1.0 + 0.6 * jit * hs, 1.0, 1.0 - 0.9 * jit * hs);
}
`;

/** The constants of the cards in patches: the ONE table both GLSL_GRASS_VARY / the card vertex and their JS twins below are built from. */
export const GRASS_VARY = Object.freeze({
  /** The two noise layers of the patch field: each in a frame turned by (cos, sin), so no band lines up with the map grid. B's period is `periodB` times A's. */
  rotA: [0.8, 0.6], offA: [0, 0], rotB: [0.28, -0.96], periodB: 0.62, offB: [17.3, 9.1],
  /** The field's weights for the patch strength (smoothstepped between the two edges) and for its gradient. */
  weightA: 0.55, weightB: 0.45, edgeLo: 0.28, edgeHi: 0.72, gradA: 0.6, gradB: 0.4,
  /** Clumps: one jittered centre per `clumpTiles` x `clumpTiles` lattice tiles; how far a card goes to it is the style's pull times pullBase .. pullBase + pullSpan, drawn per clump. */
  clumpTiles: 3, clumpJitter: 0.9, clumpSeed: [7919, -104729], clumpJitterHash: 0x68bc21eb, pullBase: 0.25, pullSpan: 0.75, pullHash: 0x3c6ef372,
  /** Card height factor: (cardBase + cardSpan * u) * patch factor * clump factor. */
  cardBase: 0.86, cardSpan: 0.28, cardHash: 0x1b873593, clumpHeightHash: 0x51ed270b,
  /** A clump leans one way. */
  lean: 1.1, leanAngleHash: 0x2d9f13ab, leanAmountHash: 0x6b43a9b5,
  /** A slight drier / greener cast per clump and value drift per patch. */
  tintDry: 0.8, tintPatch: 0.3, tintValue: 0.5, tintRgb: [0.8, 0.1, -0.9], tintDryHash: 0x12345678, tintValueHash: 0x7a1c55e3,
});
const V = GRASS_VARY;
const hex = (n: number): string => `0x${n.toString(16)}u`;
const v2 = (a: readonly number[]): string => `vec2(${f(a[0]!)}, ${f(a[1]!)})`;

/**
 * The cards in patches, the CARD vertex stage only (every other program's text is as before): value noise with its gradient, the two-layer patch field, and the move of a lattice point toward its patch
 * and its clump. The arithmetic is in small functions tests/_harness/glslEval.ts can run against the JS twins.
 */
export const GLSL_GRASS_VARY = `vec3 vnoiseBlend(float a, float b, float d, float e, vec2 fr) {
  vec2 u = fr * fr * (3.0 - 2.0 * fr);
  vec2 du = 6.0 * fr * (1.0 - fr);
  float k1 = b - a;
  float k2 = d - a;
  float k4 = a - b - d + e;
  vec2 grad = du * vec2(k1 + k4 * u.y, k2 + k4 * u.x);
  return vec3(a + k1 * u.x + k2 * u.y + k4 * u.x * u.y, grad.x, grad.y);
}
vec3 vnoiseG(vec2 p) {
  vec2 i = floor(p), fr = p - i;
  ivec2 c = ivec2(i);
  return vnoiseBlend(u01(gHash2(c)), u01(gHash2(c + ivec2(1, 0))), u01(gHash2(c + ivec2(0, 1))), u01(gHash2(c + ivec2(1, 1))), fr);
}
// Noise in a frame turned by (c, s), so its cells never line up with the map grid: value, then the gradient times the period, back in world axes.
vec3 vnoiseR(vec2 w, vec2 cs, float period, vec2 off) {
  vec3 n = vnoiseG(vec2(cs.x * w.x + cs.y * w.y, -cs.y * w.x + cs.x * w.y) / period + off);
  return vec3(n.x, cs.x * n.y - cs.y * n.z, cs.y * n.y + cs.x * n.z);
}
float varyPatch(float a, float b) {
  return smoothstep(${f(V.edgeLo)}, ${f(V.edgeHi)}, ${f(V.weightA)} * a + ${f(V.weightB)} * b);
}
vec2 varyClumpOffset(vec2 cell, vec2 rnd, vec2 jit) {
  return cell + ${f(V.clumpTiles)} * (0.5 + ${f(V.clumpJitter)} * (rnd - 0.5)) - jit;
}
vec2 varyMove(vec2 to, vec2 g, float sp, float period, float shift, float pull, float rnd) {
  return to * sp * (pull * (${f(V.pullBase)} + ${f(V.pullSpan)} * rnd)) + g * (shift / period);
}
// The move of a lattice point (metres) toward its patch and its clump. Out: the patch strength 0..1 and the clump's hash.
vec2 varyPoint(ivec2 wt, vec2 jit, vec2 w, float sp, float period, float shift, float pull, out float patch01, out uint clump) {
  vec3 A = vnoiseR(w, ${v2(V.rotA)}, period, ${v2(V.offA)}), B = vnoiseR(w, ${v2(V.rotB)}, period * ${f(V.periodB)}, ${v2(V.offB)});
  patch01 = varyPatch(A.x, B.x);
  vec2 g = ${f(V.gradA)} * A.yz + ${f(V.gradB)} / ${f(V.periodB)} * B.yz;
  ivec2 cc = wt / ${V.clumpTiles};
  float best = 1e9; vec2 to = vec2(0.0); clump = 0u;
  for (int a = -1; a <= 1; a++) for (int b = -1; b <= 1; b++) {
    ivec2 c = cc + ivec2(a, b);
    uint h = gHash2(c + ivec2(${V.clumpSeed[0]}, ${V.clumpSeed[1]}));
    vec2 d = varyClumpOffset(vec2(c * ${V.clumpTiles} - wt), vec2(u01(h), u01(gHash(h ^ ${hex(V.clumpJitterHash)}))), jit);
    float q = dot(d, d);
    if (q < best) { best = q; to = d; clump = h; }
  }
  return varyMove(to, g, sp, period, shift, pull, u01(gHash(clump ^ ${hex(V.pullHash)})));
}
// The distance a moved point is drawn by (radius, end distance, rise): the larger of its own and the moved one. A lattice point enters at the radius with height 0, so nothing pops.
float varyDist(float own, float moved) {
  return max(own, moved);
}
float varyHeightFactor(float hv, float patch01, float card, float clump) {
  return (${f(V.cardBase)} + ${f(V.cardSpan)} * card) * (1.0 - hv + 2.0 * hv * patch01) * (1.0 - 0.5 * hv + hv * clump);
}
vec3 varyTint(float hv, float patch01, float dry, float value) {
  float t = ${f(V.tintDry)} * hv * (dry - 0.5) + ${f(V.tintPatch)} * hv * (patch01 - 0.5);
  return (1.0 + ${f(V.tintValue)} * hv * (value - 0.5)) * vec3(1.0 + ${f(V.tintRgb[0]!)} * t, 1.0 + ${f(V.tintRgb[1]!)} * t, 1.0 + ${f(V.tintRgb[2]!)} * t);
}
`;

/**
 * The furthest `varyPoint` moves a lattice point: `tiles` lattice tiles per unit of pull (the nearest clump centre is at most one in the point's own clump square away) and `grad` metres per metre of `varyShiftM / varyPeriodM` (a
 * value noise's gradient times its period is at most 1.5 on each axis). tests/verify-acgl2-grass-cull.ts samples the move against it.
 */
export const GRASS_VARY_REACH = Object.freeze({ tiles: V.clumpTiles * (0.5 + 0.5 * V.clumpJitter) * Math.SQRT2 + 0.05, grad: (V.gradA + V.gradB / V.periodB) * 1.5 * Math.SQRT2 + 0.05 });

/**
 * Cards nobody can see stop here (the card vertex stage only): every one of a card's 18 vertices works out the whole placement, so a point that is thinned out at its distance or lies outside the view leaves BEFORE the
 * patches, the ground read and the shadow taps. `lo` and `hi` are the clip coordinates of one ground point at the lowest and the highest height it can have, `r` the metres around it the card can reach, `k` the
 * length of a view side's plane (GRASS_VIEW_K, never too small, so the test never drops a card that could show). True = wholly outside one side of the view. The point behind the camera is outside left or right.
 */
export const GLSL_GRASS_OFFSCREEN = `bool grassOffScreen(vec4 lo, vec4 hi, vec2 k, float r) {
  return max(lo.w + lo.x, hi.w + hi.x) < -r * k.x || max(lo.w - lo.x, hi.w - hi.x) < -r * k.x || max(lo.w + lo.y, hi.w + hi.y) < -r * k.y || max(lo.w - lo.y, hi.w - hi.y) < -r * k.y;
}
`;
/** The length of the view's side planes, never too small: |row 0| + |row 3| and |row 1| + |row 3| of the clip transform (a side plane is row 3 plus or minus row 0 or row 1). */
export const GRASS_VIEW_K = `vec2(length(vec3(u_viewProj[0].x, u_viewProj[1].x, u_viewProj[2].x)), length(vec3(u_viewProj[0].y, u_viewProj[1].y, u_viewProj[2].y))) + length(vec3(u_viewProj[0].w, u_viewProj[1].w, u_viewProj[2].w))`;
/**
 * How far from its ground point a card can draw, metres: its width plus three heights (the tallest card is 1.6 heights, and lean and sway stay under one), 1.54 m with the shipped card (0.4 + 3 x 0.38).
 * Ground cover's view test uses it too, before a road patch moves: the largest move (0.68 m) and half the largest patch's diagonal (0.67 m) make 1.35 m (tests/verify-acgl2-ground-cover.ts).
 */
export const GRASS_CARD_REACH = `${gs(GRASS_S.k1)} + 3.0 * ${gu(GRASS_U.height)}`;

// ---- the JS twins of GLSL_GRASS_VARY (for the tests; doubles where the shader has float32) ---------------------------------------------------------------------------------

/** `vnoiseG`: [value, d/dx, d/dy] of the hash value noise at (px, py). */
export function grassVaryNoise(px: number, py: number): [number, number, number] {
  const ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy;
  const r = (x: number, y: number): number => grassU01(grassHash2(x, y));
  const a = r(ix, iy), b = r(ix + 1, iy), d = r(ix, iy + 1), e = r(ix + 1, iy + 1);
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), k1 = b - a, k2 = d - a, k4 = a - b - d + e;
  return [a + k1 * ux + k2 * uy + k4 * ux * uy, 6 * fx * (1 - fx) * (k1 + k4 * uy), 6 * fy * (1 - fy) * (k2 + k4 * ux)];
}
/** `vnoiseR`: the noise in a frame turned by (c, s), the gradient (times the period) back in world axes. */
export function grassVaryNoiseR(x: number, z: number, cs: readonly number[], period: number, off: readonly number[]): [number, number, number] {
  const c = cs[0]!, s = cs[1]!;
  const n = grassVaryNoise((c * x + s * z) / period + off[0]!, (-s * x + c * z) / period + off[1]!);
  return [n[0], c * n[1] - s * n[2], s * n[1] + c * n[2]];
}

/** The patch field at world (x, z): the strength 0..1 and the gradient the cards move up. */
export function grassVaryField(x: number, z: number, period: number): { patch01: number; gx: number; gz: number } {
  const A = grassVaryNoiseR(x, z, V.rotA, period, V.offA), B = grassVaryNoiseR(x, z, V.rotB, period * V.periodB, V.offB);
  const t = Math.min(1, Math.max(0, (V.weightA * A[0] + V.weightB * B[0] - V.edgeLo) / (V.edgeHi - V.edgeLo)));
  return { patch01: t * t * (3 - 2 * t), gx: V.gradA * A[1] + (V.gradB / V.periodB) * B[1], gz: V.gradA * A[2] + (V.gradB / V.periodB) * B[2] };
}

export interface GrassVaried { dx: number; dz: number; patch01: number; clump: number }
/** `varyPoint` for world lattice tile (tx, tz): the move in metres, the patch strength and the clump's hash. `d` is the style's table row. */
export function grassVaryPoint(tx: number, tz: number, spacing: number, d: Pick<GrassStyleDef, 'varyPeriodM' | 'varyShiftM' | 'varyPull'>): GrassVaried {
  const h0 = grassHash2(tx, tz), jx = grassU01(h0), jz = grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0));
  const x = (tx + jx) * spacing, z = (tz + jz) * spacing;
  const { patch01, gx, gz } = grassVaryField(x, z, d.varyPeriodM);
  const cx = Math.trunc(tx / V.clumpTiles), cz = Math.trunc(tz / V.clumpTiles); // GLSL integer division
  let best = 1e9, ox = 0, oz = 0, clump = 0;
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
    const h = grassHash2(cx + a + V.clumpSeed[0]!, cz + b + V.clumpSeed[1]!);
    const ex = (cx + a) * V.clumpTiles - tx + V.clumpTiles * (0.5 + V.clumpJitter * (grassU01(h) - 0.5)) - jx;
    const ez = (cz + b) * V.clumpTiles - tz + V.clumpTiles * (0.5 + V.clumpJitter * (grassU01(grassHash((h ^ V.clumpJitterHash) >>> 0)) - 0.5)) - jz;
    const q = ex * ex + ez * ez;
    if (q < best) { best = q; ox = ex; oz = ez; clump = h; }
  }
  const pull = d.varyPull * (V.pullBase + V.pullSpan * grassU01(grassHash((clump ^ V.pullHash) >>> 0)));
  const k = d.varyShiftM / d.varyPeriodM;
  return { dx: ox * spacing * pull + gx * k, dz: oz * spacing * pull + gz * k, patch01, clump };
}
/** `varyDist`: the distance a moved card is drawn by. */
export function grassVaryDist(own: number, moved: number): number { return Math.max(own, moved); }
/**
 * The card vertex's placement in doubles: `grassPlacement` for lattice point (di, dj), then the move when the row's `varyHeight` is above 0. `x`, `z` are metres from the lattice centre; `dist` is what the
 * radius, the end distance and the rise read; null where the point's OWN distance is already at the radius (the early reject).
 */
export function grassCardPlacement(ints: ArrayLike<number>, uni: ArrayLike<number>, di: number, dj: number, d: Pick<GrassStyleDef, 'varyHeight' | 'varyPeriodM' | 'varyShiftM' | 'varyPull'>): (GrassVaried & { x: number; z: number; dist: number }) | null {
  const p = grassPlacement(ints, uni, di, dj, [0, 0]);
  const own = Math.hypot(p[0], p[1]);
  if (own >= uni[GRASS_U.radius]!) return null;
  const m = d.varyHeight > 0 ? grassVaryPoint(ints[GRASS_I.tileX]! + di, ints[GRASS_I.tileZ]! + dj, uni[GRASS_U.spacing]!, d) : { dx: 0, dz: 0, patch01: 0.5, clump: 0 };
  const x = p[0] + m.dx, z = p[1] + m.dz;
  return { ...m, x, z, dist: grassVaryDist(own, Math.hypot(x, z)) };
}
/** `varyHeightFactor` for the card of tile hash `h0` (style 5's factor is 0.8 + 0.4 * the same draw). */
export function grassVaryHeight(hv: number, patch01: number, h0: number, clump: number): number {
  const card = grassU01(grassHash((h0 ^ V.cardHash) >>> 0)), c = grassU01(grassHash((clump ^ V.clumpHeightHash) >>> 0));
  return (V.cardBase + V.cardSpan * card) * (1 - hv + 2 * hv * patch01) * (1 - 0.5 * hv + hv * c);
}
/** `varyTint`: the factor on the card's colour. */
export function grassVaryTint(hv: number, patch01: number, clump: number): [number, number, number] {
  const dry = grassU01(grassHash((clump ^ V.tintDryHash) >>> 0)), value = grassU01(grassHash((clump ^ V.tintValueHash) >>> 0));
  const t = V.tintDry * hv * (dry - 0.5) + V.tintPatch * hv * (patch01 - 0.5), k = 1 + V.tintValue * hv * (value - 0.5);
  return [k * (1 + V.tintRgb[0]! * t), k * (1 + V.tintRgb[1]! * t), k * (1 + V.tintRgb[2]! * t)];
}

/** The vertex header; `receive` adds the shadow receiver (one tap at the instance's root, shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS; the card stage adds its own footprint average). Without it the text carries nothing of the receiver. */
const headerVs = (receive: boolean, ground = true): string => `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}layout(std140) uniform Grass {
  vec4 g_vtx[${GRASS_VTX_VEC4}];
  vec4 g_cell[${GRASS_CELL_VEC4}];
};
uniform ivec4 u_gI;
uniform ivec4 u_gW;
uniform vec4 u_g[4];
uniform vec4 u_gS[4];
${GLSL_VERTEX_FOG}${vertexLight('1.0', true, true)}${receive ? GLSL_SHADOW_RECEIVE_GRASS : ''}${GLSL_GRASS_GLOW}${GLSL_SWAY_CORE}${GLSL_GRASS_HEIGHT}${GLSL_GRASS_SLOPE}${GLSL_GRASS_HASH}${GLSL_STYLE_HELPERS}${toneFunction()}${ground ? GLSL_GRASS_GROW + GLSL_GRASS_GROUND : ''}`;

const EMIT_NOTHING = `// A point that draws nothing: a position outside the clip volume (every vertex of the instance is the same point, so no triangle survives clipping).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  v_col = vec3(0.0); v_light = vec3(0.0); v_rel = vec3(0.0); v_fog = vec2(0.0, 1.0); v_fade = 0.0;
}
`;

/** The cell of the window a point is in and the fraction in it, from `cf` (window position in cells). */
const CARD_CELL = `  ivec2 cc = ivec2(cf);
  vec2 fr = cf - vec2(cc);
`;
/**
 * The same for the ground-cover capture. `rel` is rebuilt every frame from the character's position and flickers in its last bits, so whatever the capture DECIDES (the cell, which texel is read, which
 * ground is drawn there, which place is darkest) is taken from the lattice's own whole numbers and the plant's move, the same every frame and in every window: `at` is that place in world cells, `cc`
 * its cell of the window and `sf` the fraction in it. `fr`, from `rel` and held inside the same cell, is for where the geometry goes. The two are a few millimetres apart at most.
 */
const COVER_CELL = `  vec2 at = ((vec2(wt) + jit) * spacing + mv) / ${f(GRASS_CELL_M)};
  ivec2 cc = clamp(ivec2(floor(at)) - u_gW.xy, ivec2(0), ivec2(${GRASS_WIN_CELLS - 1}));
  vec2 fr = clamp(cf - vec2(cc), 0.0, 1.0);
  vec2 sf = fract(at);
`;

/** The window read of a point `rel` (metres relative to the lattice centre, the window offset's own origin): the cell (`cellAt`), the fraction in it and the four corner vertices. Rejects (returns from main) outside the window or on a building cell. */
const windowRead = (cellAt: string): string => `  vec2 wl = rel - ${grassSlot2(GRASS_U.winX)};
  if (wl.x < 0.0 || wl.y < 0.0 || wl.x >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)} || wl.y >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)}) { emitNothing(); return; }
  vec2 cf = wl / ${f(GRASS_CELL_M)};
${cellAt}  vec4 cell = g_cell[cc.x + cc.y * ${GRASS_WIN_CELLS}];
  if (cell.y > 0.5) { emitNothing(); return; }
  int vi = cc.x + cc.y * ${GRASS_WIN_VERTS};
  vec4 vSW = g_vtx[vi], vSE = g_vtx[vi + 1], vNW = g_vtx[vi + ${GRASS_WIN_VERTS}], vNE = g_vtx[vi + ${GRASS_WIN_VERTS + 1}];
`;
const WINDOW_READ = windowRead(CARD_CELL);

/** The lattice point from its number `index`: hash, jitter, distance from the lattice centre, and the radius reject. */
const latticeText = (index: string): string => `  int side = u_gI.z;
  int di = ${index} % side - u_gI.w;
  int dj = ${index} / side - u_gI.w;
  float spacing = ${gu(GRASS_U.spacing)}, radius = ${gu(GRASS_U.radius)};
  ivec2 wt = u_gI.xy + ivec2(di, dj);
  uint h0 = gHash2(wt);
  vec2 jit = vec2(u01(h0), u01(gHash(h0 ^ 0x68bc21ebu)));
  vec2 rel = (vec2(float(di), float(dj)) + jit - u_g[0].xy) * spacing;
  float dist = length(rel);
  if (dist >= radius) { emitNothing(); return; }
`;

/** The cards' early rejects and their move into patches and clumps. `gate` is the thinning number the first reject reads (`rnd`, or less of it and another); `pre` is put in front of that reject. */
const varyMoveText = (gate: string, pre = '', keepMove = false): string => `  float patch01 = 0.5; uint clump = 0u; float hv = ${gs(GRASS_S.varyHeight)};
  // Out early: past the distance this point ends at on the densest ground, or out of view wherever the patches move it (GLSL_GRASS_OFFSCREEN).
  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));
${pre}  float farD = ${gu(GRASS_U.farDensity)}, band = ${gu(GRASS_U.band)};
  if (dist >= grassEndDist(${gate}, 1.0, farD, radius, band)) { emitNothing(); return; }
  vec2 viewK = ${GRASS_VIEW_K};
  float reach = ${GRASS_CARD_REACH}, camY = ${gu(GRASS_U.camY)};
  float moveM = hv > 0.0 ? ${f(+GRASS_VARY_REACH.tiles.toFixed(3))} * ${gs(GRASS_S.varyPull)} * spacing + ${f(+GRASS_VARY_REACH.grad.toFixed(3))} * ${gs(GRASS_S.varyShift)} / ${gs(GRASS_S.varyPeriod)} : 0.0;
  vec2 own = rel + ${grassSlot2(GRASS_U.anchorX)};
  if (grassOffScreen(u_viewProj * vec4(own.x, float(u_gW.${COMP[GRASS_W.minY]}) - camY, own.y, 1.0), u_viewProj * vec4(own.x, float(u_gW.${COMP[GRASS_W.maxY]}) - camY, own.y, 1.0), viewK, reach + moveM)) { emitNothing(); return; }
${keepMove ? '  vec2 mv = vec2(0.0); // the move into the patch, kept: the decisions read the place from it and the lattice\'s own numbers\n' : ''}  if (hv > 0.0) { // cards in patches: every gate below reads the moved point; its distance is never less than its own
    ${keepMove ? 'mv = ' : 'rel += '}varyPoint(wt, jit, (vec2(wt) + jit) * spacing, spacing, ${gs(GRASS_S.varyPeriod)}, ${gs(GRASS_S.varyShift)}, ${gs(GRASS_S.varyPull)}, patch01, clump);
${keepMove ? '    rel += mv;\n' : ''}    dist = varyDist(dist, length(rel));
    if (dist >= radius) { emitNothing(); return; }
  }
`;

const RELCAM = `  vec2 relCam = rel + ${grassSlot2(GRASS_U.anchorX)}; // relative to the camera, where the geometry is drawn
`;
const ROAD_READ = `  float road = mix(mix(vSW.z, vSE.z, fr.x), mix(vNW.z, vNE.z, fr.x), fr.y);
`;
/** The ground height under the moved point and the view test where it really stands. */
export const GLSL_CARD_ROOT = `  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);
  vec4 root = u_viewProj * vec4(relCam.x, gy - camY, relCam.y, 1.0);
  if (grassOffScreen(root, root, viewK, reach)) { emitNothing(); return; } // where it really stands
`;
/** The ground's slope (per metre) and normal under the point. */
export const GLSL_CARD_SLOPE = `  vec2 slope = grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr) / ${f(GRASS_CELL_M)};
  vec3 nrm = normalize(vec3(-slope.x, 1.0, -slope.y));
`;
/** The window vertex nearest the point. */
export const GLSL_CARD_NEAR = `  vec4 vNear = fr.y < 0.5 ? (fr.x < 0.5 ? vSW : vSE) : (fr.x < 0.5 ? vNW : vNE);
`;

/** The lattice point of a blade / card instance: jittered position, window, ground, density and road gates. Declares h0, jit, wt, rel, dist, cc, fr, cell, v** corners, road, patch. `vary` (the card program) also moves the point into its patch and clump and declares patch01, clump, hv. */
function placement(patchOn: boolean, vary = false, index = 'gl_InstanceID'): string {
  return `${latticeText(index)}${vary ? varyMoveText('rnd') : ''}${RELCAM}${WINDOW_READ}${ROAD_READ}  vec2 wpos = (vec2(wt) + jit) * spacing; // stable world metres (camera independent; float32 is plenty for a noise of metres)
  float patchW = 1.0;
${patchOn ? `  float period = ${gs(GRASS_S.patchPeriod)};
  if (period > 0.0) patchW = smoothstep(${gs(GRASS_S.patchLow)}, ${gs(GRASS_S.patchHigh)}, patchField(wpos, period));` : ''}
${vary ? '' : `  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));
  float farD = ${gu(GRASS_U.farDensity)}, band = ${gu(GRASS_U.band)};
`}  if (road > ${f(GRASS_ROAD_CUTOFF)} || dist >= grassEndDist(rnd, max(max(vSW.y, vSE.y), max(vNW.y, vNE.y)) * patchW, farD, radius, band)) { emitNothing(); return; }
${vary ? GLSL_CARD_ROOT : ''}  float endD = grassEndDist(rnd, grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr) * patchW, farD, radius, band);
  if (dist >= endD) { emitNothing(); return; }
  float grow = grassGrow(dist, endD, band);
${vary ? '' : `  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);
`}${GLSL_CARD_SLOPE}${GLSL_CARD_NEAR}`;
}

// ---- grassBlade -----------------------------------------------------------------------------------------------------------------------------------------------------------

export function grassBladeVertex(receive = false): string {
  return `${headerVs(receive)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
flat out float v_fade;
out float v_t;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_t = 0.0;')}void main() {
${placement(true)}  // The clump: which blade of how many this vertex belongs to (blades are joined by two repeated vertices; a vertex past the last blade repeats its tip).
  int pairs = int(${gs(GRASS_S.pairs)} + 0.5);
  int V = 2 * pairs + 1;
  int tmin = int(${gs(GRASS_S.tuftMin)} + 0.5), tmax = int(${gs(GRASS_S.tuftMax)} + 0.5);
  float uN = u01(gHash(h0 ^ 0x3c6ef372u));
  if (${gs(GRASS_S.patchPeriod)} > 0.0) uN = mix(uN, 1.0, 0.7 * patchW); // inside a patch the clumps are fuller
  int n = min(tmax, tmin + int(uN * float(tmax - tmin + 1)));
  int stride = V + 2;
  int b = gl_VertexID / stride;
  int lv = gl_VertexID % stride;
  if (lv == V + 1) { b += 1; lv = 0; } else if (lv == V) { lv = V - 1; }
  if (b >= n) { b = n - 1; lv = V - 1; }
  uint hc = gHash(h0 ^ 0x1b873593u);
  uint hb = gHash(h0 ^ (0x9e3779b9u * uint(b + 1)));
  float hv = ${gs(GRASS_S.heightVar)};
  float clumpH = ${gu(GRASS_U.height)} * (1.0 - hv + 2.0 * hv * u01(hc));
  float clumpYaw = 6.2831853 * u01(gHash(h0 ^ 0x2c1b3c6du));
  float mid = 0.5 * float(n - 1);
  float outward = n > 1 ? abs(float(b) - mid) / mid : 0.0;
  float ang = clumpYaw + (float(b) - mid) * 0.5 + (u01(hb) - 0.5) * 0.3;
  vec2 bendDir = vec2(cos(ang), sin(ang));
  vec2 right = vec2(-bendDir.y, bendDir.x);
  float bladeH = clumpH * (0.78 + 0.4 * u01(gHash(hb ^ 0x85ebca6bu))) * grow;
  float bladeW = ${gu(GRASS_U.width)} * (0.85 + 0.3 * u01(gHash(hb ^ 0x297a2d39u)));
  float bend = bladeH * ${gs(GRASS_S.curve)} * (0.75 + 0.5 * outward + 0.3 * u01(gHash(hb ^ 0xc2b2ae35u)));
  vec2 rootOff = n > 1 ? bendDir * (0.02 * u01(gHash(hb ^ 0x7f4a7c15u))) : vec2(0.0);
  float phase = u01(gHash(hc ^ 0x9e3779b9u));
  // This vertex: pair (lv >> 1) at t = p / pairs of the height; left or right by the low bit; the width tapers to nothing at t = 1.
  float t = float(lv >> 1) / float(pairs);
  float sideSign = (lv & 1) == 0 ? -1.0 : 1.0;
  float widthAt = bladeW * (1.0 - t * t);
  vec2 horiz = relCam + rootOff + right * (sideSign * 0.5 * widthAt) + bendDir * (bend * t * t);
  vec3 pos = vec3(horiz.x, gy - ${gu(GRASS_U.camY)} - ${f(GRASS_ROOT_SINK)} + t * bladeH, horiz.y);
  pos += swayCore(t * bladeH, bladeH, phase, ${gu(GRASS_U.time)}) * (${f(GRASS_SWAY_SCALE)} * ${gu(GRASS_U.wind)});
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  // Rounded normal: tilted along the facing by the blade's bend, then across the width (left edge faces left, right edge right, the middle none), so the strip lights like a half cylinder.
  vec3 nCurve = normalize(nrm + vec3(bendDir.x, 0.0, bendDir.y) * 0.45);
  vec3 nRound = normalize(nCurve + vec3(right.x, 0.0, right.y) * (sideSign * 0.75 * (1.0 - t)));
  v_light = ${receive ? `grassShadowLight(vertexLight(nRound), nRound, grassShadowVis(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm))` : 'vertexLight(nRound)'};
  v_light += grassGlow(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm);
  v_rel = pos;
  v_t = t;
  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
  vec3 base = colorJitter(groundTone(int(vNear.w + 0.5)), hb, ${gs(GRASS_S.jitter)});
  if (${gs(GRASS_S.patchPeriod)} > 0.0) { // per-patch colour: a drier / greener cast chosen by the patch cell
    float pc = u01(gHash2(ivec2(floor(wpos / ${gs(GRASS_S.patchPeriod)})) + ivec2(31, 57))) - 0.5;
    base *= vec3(1.0 + 0.5 * pc, 1.0 + 0.1 * pc, 1.0 - 0.7 * pc);
  }
  v_col = base * mix(vec3(0.64, 0.7, 0.56), vec3(1.22, 1.16, 0.88), t);
}
`;
}

/** The fragment stage's soft-edge resolve, shared: `a` is the coverage this pixel wants. */
const RESOLVE_ALPHA = `  float mode = ${gs(GRASS_S.alphaMode)};
  if (mode > 1.5) { if (a <= bayer8(ivec2(gl_FragCoord.xy))) discard; a = 1.0; }
  else if (mode < 0.5) { if (a < 0.5) discard; a = 1.0; }
  else if (a <= 0.0) discard;
`;

/** The card fragment's soft-edge resolve of the coverage `a` by `u_gS` alphaMode; the declarations before its `in`s; and the colour, haze and fog functions after them. */
export { RESOLVE_ALPHA as GLSL_CARD_RESOLVE, FRAG_HEADER as GLSL_CARD_FRAGMENT_HEAD, FRAG_LIB as GLSL_CARD_FRAGMENT_LIB };

const FRAG_HEADER = `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform vec4 u_gS[4];
`;
const FRAG_LIB = `${GLSL_COLOR_FUNCS}${GLSL_FOG_COLOR_HAZE}${GLSL_COLOR_PATH}${GLSL_DETAIL_FADE}`;

export function grassBladeFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in float v_fade;
in float v_t;
out vec4 o_color;
${FRAG_LIB}void main() {
  g_hazeRel = v_rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float a = 1.0;
  float tf = ${gs(GRASS_S.tipFade)};
  if (tf > 0.0) {
    a = 1.0 - smoothstep(1.0 - tf, 1.0, v_t);
${RESOLVE_ALPHA}  }
  o_color = vec4(retailColorCeil(v_col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

// ---- grassCard -------------------------------------------------------------------------------------------------------------------------------------------------------------

// ---- the card's per-PLANT text --------------------------------------------------------------------------------------------------------------------------------------------
// Everything about a plant that its 18 vertices share, as text both the card program and the ground-cover capture (shaders/groundCover.ts, one vertex per plant) are built from, so the two work
// out the same plant: same hashes, same rejections in the same order, same numbers.

/** The declarations and functions in front of the card's `main`: the window block, the uniforms, the helpers and, with `receive`, the five-tap receiver. */
export function grassCardHeader(receive: boolean): string {
  return `${headerVs(receive)}${receive ? GLSL_SHADOW_RECEIVE_GRASS_CARD : ''}`;
}

/**
 * From the lattice point to the ground under its plant: hash, every rejection (each calls `emitNothing()` and returns), the move into its patch and clump, the window read, the gates, `grow`, the
 * height of the ground, its normal and its nearest vertex. `index` is the built-in that numbers the lattice point: the instance in the card program, the vertex in the capture.
 */
export function grassCardPlant(index: 'gl_InstanceID' | 'gl_VertexID'): string { return placement(false, true, index); }

/**
 * The card's placement as far as the window read, for the ground-cover capture, whose gates differ: road, rock and sand points have their own thinning number `rr`, and survive the first reject by it where
 * the window holds such ground (`extra`). Declares what `grassCardPlant` does up to `road`.
 */
export function grassCoverPlace(): string {
  return `${latticeText('gl_VertexID')}${varyMoveText('(extra ? min(rnd, rr) : rnd)', `  float rr = u01(gHash(h0 ^ 0x6d2b79f5u));
  bool extra = ${gs(GRASS_S.coverExtra)} > 0.5;
`, true)}${RELCAM}${windowRead(COVER_CELL)}${ROAD_READ.replace(/\bfr\./g, 'sf.')}`;
}

/** The card's width `W`, metres (the size pair's second half). */
export const GLSL_CARD_WIDTH = `  float W = ${gs(GRASS_S.k1)};
`;
/** A plant's height factor where `hv` is above 0, and its clump's and patch's tint. */
export const GLSL_CARD_VARY_FACTOR = `varyHeightFactor(hv, patch01, u01(gHash(h0 ^ ${hex(V.cardHash)})), u01(gHash(clump ^ ${hex(V.clumpHeightHash)})))`;
export const GLSL_CARD_TINT = `varyTint(hv, patch01, u01(gHash(clump ^ ${hex(V.tintDryHash)})), u01(gHash(clump ^ ${hex(V.tintValueHash)})))`;
/** The colour jitter of a plant, from the style. */
export const GLSL_CARD_JITTER = gs(GRASS_S.jitter);

/** The plant's height `H`, metres (needs `grow`). */
export const GLSL_CARD_HEIGHT = `  float H = ${gu(GRASS_U.height)} * (0.8 + 0.4 * u01(gHash(h0 ^ 0x1b873593u))) * grow;
  if (hv > 0.0) H = ${gu(GRASS_U.height)} * grow * ${GLSL_CARD_VARY_FACTOR};
`;
/** A clump leans one way: the angle, and how far its top goes per metre of height (both only where `hv` is above 0). */
export const GLSL_CARD_LEAN_ANGLE = `6.2831853 * u01(gHash(clump ^ ${hex(V.leanAngleHash)}))`;
export const GLSL_CARD_LEAN_SHARE = `hv * ${f(V.lean)} * u01(gHash(clump ^ ${hex(V.leanAmountHash)}))`;

/** The plant's light into `out`: sun and ambient from the ground's side, the five-tap shadow over its footprint (`receive`; needs `W`), then the lamps. */
export function grassCardLight(receive: boolean, out: string): string {
  return `  ${receive ? `vec3 nCard = normalize(nrm + vec3(0.0, 0.7, 0.0)); // a card is not a slab: light it from the ground's side, tilted up
  ${out} = grassShadowLight(vertexLight(nCard), nCard, grassShadowVisCard(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm, 0.5 * W + ${f(GRASS_CARD_SHADOW_PAD_M)}));` : `${out} = vertexLight(normalize(nrm + vec3(0.0, 0.7, 0.0))); // a card is not a slab: light it from the ground's side, tilted up`}
  ${out} += grassGlow(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm);
`;
}

/** The plant's colour into `out`: the ground tone with the card's own jitter, then the clump's and patch's tint. */
export function grassCardColour(out: string): string {
  return `  ${out} = colorJitter(groundTone(int(vNear.w + 0.5)), h0, ${gs(GRASS_S.jitter)});
  if (hv > 0.0) ${out} *= ${GLSL_CARD_TINT};
`;
}

// ---- the card's per-CORNER text: how a card is walked, turned, swayed and seeded, shared with the ground-cover draw (shaders/groundCover.ts) --------------------------------

/** Which of the crossed quads (`q`) and which of its corners (`lv`) a vertex of the strip is, and the quad's facing `right` (needs `h0`). */
export const GLSL_CARD_YAW = '6.2831853 * u01(gHash(h0 ^ 0x2c1b3c6du))';
export const GLSL_CARD_CORNER = `  int quads = int(${gs(GRASS_S.k0)} + 0.5);
  int stride = 6;
  int q = gl_VertexID / stride;
  int lv = gl_VertexID % stride;
  if (lv == 5) { q += 1; lv = 0; } else if (lv == 4) { lv = 3; }
  if (q >= quads) { q = quads - 1; lv = 3; }
  float yaw = ${GLSL_CARD_YAW} + float(q) * 3.14159265 / float(quads);
  vec2 right = vec2(cos(yaw), sin(yaw));
`;
/** The corner across (`uu`) and up (`vv`) the quad. */
export const GLSL_CARD_ACROSS = `  float uu = float(lv & 1), vv = float(lv >> 1);
`;
/** The wind on `pos` (needs `vv`, `H`, `h0`). */
export const GLSL_CARD_SWAY = `  pos += swayCore(vv * H, H, u01(gHash(h0 ^ 0x9e3779b9u)), ${gu(GRASS_U.time)}) * (${f(GRASS_SWAY_SCALE)} * ${gu(GRASS_U.wind)});
`;
/** The quad's own seed into `v_seed` (needs `h0`, `q`). */
export const GLSL_CARD_SEED = `  v_seed = gHash(h0 ^ (0x7f4a7c15u * uint(q + 1)));
`;

export function grassCardVertex(receive = false): string {
  return `${grassCardHeader(receive)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
flat out float v_fade;
out vec2 v_uv;
flat out uint v_seed;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_uv = vec2(0.0); v_seed = 0u;')}${GLSL_GRASS_VARY}${GLSL_GRASS_OFFSCREEN}void main() {
${grassCardPlant('gl_InstanceID')}${GLSL_CARD_CORNER}${GLSL_CARD_HEIGHT}${GLSL_CARD_WIDTH}${GLSL_CARD_ACROSS}  vec2 horiz = relCam + right * ((uu - 0.5) * W);
  if (hv > 0.0) { // a clump leans one way
    float la = ${GLSL_CARD_LEAN_ANGLE};
    horiz += vec2(cos(la), sin(la)) * (vv * H * ${GLSL_CARD_LEAN_SHARE});
  }
  vec3 pos = vec3(horiz.x, gy - ${gu(GRASS_U.camY)} - ${f(GRASS_ROOT_SINK)} + vv * H, horiz.y);
${GLSL_CARD_SWAY}  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
${grassCardLight(receive, 'v_light')}  v_rel = pos;
  v_uv = vec2(uu, vv);
${GLSL_CARD_SEED}  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
${grassCardColour('v_col')}}
`;
}

export function grassCardFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in float v_fade;
in vec2 v_uv;
flat in uint v_seed;
out vec4 o_color;
${FRAG_LIB}${GLSL_GRASS_HASH}void main() {
  g_hazeRel = v_rel;
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float u = v_uv.x, v = v_uv.y;
  float fw = max(fwidth(u), 1e-4); // one pixel in card-width units
  float cov = 0.0, shade = 1.0, tone = 0.5;
  int nb = int(${gs(GRASS_S.k2)} + 0.5);
  for (int i = 0; i < 12; i++) {
    if (i >= nb) break;
    uint h = gHash(v_seed + uint(i) * 0x9e3779b1u);
    float x0 = 0.1 + 0.8 * u01(h);
    float hh = 0.5 + 0.5 * u01(gHash(h ^ 0x1u));
    float lean = (u01(gHash(h ^ 0x2u)) - 0.5) * ${gs(GRASS_S.curve)} * 1.6;
    float wr = 0.05 + 0.04 * u01(gHash(h ^ 0x3u));
    float cx = x0 + lean * v * v;
    float hw = max(0.5 * wr * (1.0 - v / hh), 0.5 * fw);
    float c = v < hh ? clamp((hw - abs(u - cx)) / fw + 0.5, 0.0, 1.0) : 0.0;
    if (c > cov) { cov = c; shade = mix(0.5, 1.15, v / hh); tone = u01(gHash(h ^ 0x4u)); }
  }
  float a = cov;
${RESOLVE_ALPHA}  vec3 col = v_col * shade * (0.85 + 0.3 * tone) * vec3(1.0, 1.0, 1.0 - 0.15 * v);
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

// ---- grassShell ------------------------------------------------------------------------------------------------------------------------------------------------------------

export function grassShellVertex(receive = false): string {
  return `${headerVs(receive, false)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
out float v_fade;
out vec2 v_loc;
out float v_dens;
out float v_road;
flat out ivec2 v_cell;
flat out float v_k;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_loc = vec2(0.0); v_dens = 0.0; v_road = 0.0; v_cell = ivec2(0); v_k = 0.0;')}void main() {
  int side = u_gI.z;
  int qid = gl_VertexID / 6;
  int cv = gl_VertexID % 6;
  int qi = qid % side, qj = qid / side;
  if (qj >= side) { emitNothing(); return; }
  float gridM = ${gu(GRASS_U.spacing)}, radius = ${gu(GRASS_U.radius)};
  vec2 cen = (vec2(float(qi - u_gI.w), float(qj - u_gI.w)) + 0.5 - u_g[0].xy) * gridM;
  if (length(cen) >= radius) { emitNothing(); return; }
  vec2 rel = cen;
  vec2 aRel = ${grassSlot2(GRASS_U.anchorX)}; // the centre minus the camera: a position relative to the camera is p + aRel
${WINDOW_READ}  float densC = mix(mix(vSW.y, vSE.y, fr.x), mix(vNW.y, vNE.y, fr.x), fr.y);
  if (densC < 0.02) { emitNothing(); return; }
  // The quad's two triangles follow the cell's own diagonal (NW-SE: sw-nw-se, se-nw-ne; SW-NE: sw-nw-ne, sw-ne-se): the corner order per vertex.
  int cor = cell.x > 0.5 ? (cv == 0 ? 0 : cv == 1 ? 1 : cv == 2 ? 2 : cv == 3 ? 2 : cv == 4 ? 1 : 3) : (cv == 0 ? 0 : cv == 1 ? 1 : cv == 2 ? 3 : cv == 3 ? 0 : cv == 4 ? 3 : 2);
  vec2 p = cen + (vec2(float(cor >> 1), float(cor & 1)) - 0.5) * gridM;
  vec2 frp = clamp((p - ${grassSlot2(GRASS_U.winX)}) / ${f(GRASS_CELL_M)} - vec2(cc), 0.0, 1.0);
  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, frp);
  float shell = float(gl_InstanceID + 1);
  float nShells = ${gs(GRASS_S.k0)};
  float kf = shell / nShells;
  vec3 pos = vec3(p.x + aRel.x, gy - ${gu(GRASS_U.camY)} + shell * ${gs(GRASS_S.k1)}, p.y + aRel.y);
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  vec2 slope = grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr) / ${f(GRASS_CELL_M)};
  ${receive ? `vec3 nShell = normalize(vec3(-slope.x, 1.0, -slope.y));
  v_light = grassShadowLight(vertexLight(nShell), nShell, grassShadowVis(vec3(p.x + aRel.x, gy - ${gu(GRASS_U.camY)}, p.y + aRel.y), nShell));` : `v_light = vertexLight(normalize(vec3(-slope.x, 1.0, -slope.y)));`}
  v_light += grassGlow(vec3(p.x + aRel.x, gy - ${gu(GRASS_U.camY)}, p.y + aRel.y), normalize(vec3(-slope.x, 1.0, -slope.y)));
  v_rel = pos;
  v_loc = frp * ${f(GRASS_CELL_M)};
  v_cell = u_gW.xy + cc;
  v_k = kf;
  v_dens = mix(mix(vSW.y, vSE.y, frp.x), mix(vNW.y, vNE.y, frp.x), frp.y);
  v_road = mix(mix(vSW.z, vSE.z, frp.x), mix(vNW.z, vNE.z, frp.x), frp.y);
  float rk = radius * (1.0 - 0.45 * kf);
  v_fade = clamp((rk - length(p)) / max(rk * ${gu(GRASS_U.fade)}, 0.0001), 0.0, 1.0);
  vec4 vNear = fr.y < 0.5 ? (fr.x < 0.5 ? vSW : vSE) : (fr.x < 0.5 ? vNW : vNE);
  v_col = groundTone(int(vNear.w + 0.5));
}
`;
}

export function grassShellFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}in float v_fade;
in vec2 v_loc;
in float v_dens;
in float v_road;
flat in ivec2 v_cell;
flat in float v_k;
out vec4 o_color;
${FRAG_LIB}${GLSL_GRASS_HASH}${GLSL_STYLE_HELPERS}void main() {
  g_hazeRel = v_rel;
  if (v_road > ${f(GRASS_ROAD_CUTOFF)}) discard;
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float strand = ${gs(GRASS_S.k2)};
  vec2 sc = v_loc / strand;
  ivec2 id = ivec2(floor(sc));
  vec2 lp = fract(sc) - 0.5;
  uint h = gHash2(v_cell * 1024 + id); // 24 m / 0.028 m = 857 strands a cell side: 1024 keeps every strand of the world distinct
  if (u01(gHash(h ^ 0x68bc21ebu)) >= v_dens * ${f(GRASS_SHELL_PRESENCE)}) discard; // sparse: the ground shows between strands, and a regular grid of discs does not
  float len = mix(0.3, 1.0, u01(h));
  if (v_k > len) discard;
  float la = 6.2831853 * u01(gHash(h ^ 0x4u));
  // the strand's centre: jittered inside its cell, and leaning with height (a shell stack of straight discs reads as a polka-dot grid from above)
  vec2 off = (vec2(u01(gHash(h ^ 0x1u)), u01(gHash(h ^ 0x2u))) - 0.5) * 0.3 + vec2(cos(la), sin(la)) * (0.2 * v_k);
  float rad = 0.3 * (1.0 - 0.7 * v_k / len);
  if (length(lp - off) > rad) discard;
  vec3 col = colorJitter(v_col, gHash(h ^ 0x3u), ${gs(GRASS_S.jitter)}) * mix(0.75, 1.3, v_k);
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), 1.0);
}
`;
}
