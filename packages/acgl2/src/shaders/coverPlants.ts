/**
 * Ground cover: WHAT stands at a point (docs/superpowers/specs/2027-01-01-ground-cover-design.md). NOT retail.
 *
 * Two parts. The rule (`coverRule`, `coverHeight`) is pure arithmetic in the subset tests/_harness/glslEval.ts runs, so the tests evaluate the very text the capture compiles. The planting table
 * (`coverPlant`) says which plant, how big, what colour and which picture; its kinds are COVER_KIND (shaders/groundCover.ts), declared there as the constants K_BLADES ... K_PEBBLES.
 */
import { GRASS_VTX_VEC4 } from '../grass/contract.js';
import { f } from './grass.js';
import { PLANT_PICTURES, type PlantPicture } from './plantPictures.js';

/** The terrain types of each ground the rule names. Everything else (marsh 4, patchy dirt 8, mossy rock 14, water, lava, ...) keeps exactly the plants today's grass gives it. */
export const COVER_TYPES = Object.freeze({
  green: Object.freeze([1, 3, 9, 21, 28]),
  /** Snow and ice: nothing new, road or not. */
  bare: Object.freeze([15, 2, 27]),
  rock: Object.freeze([0, 13, 23, 24, 26, 30, 31]),
  sand: Object.freeze([10, 11, 12]),
});

/** The switches of the two looks that cost more than today's grass on their ground: false = rule 3 (rock) or rule 4 (sand) gives nothing and no other rule changes. */
export const COVER_GROUNDS: Readonly<{ rock: boolean; sand: boolean }> = Object.freeze({ rock: true, sand: true });

const anyOf = (types: readonly number[]): string => types.map((t) => `ty == ${f(t)}`).join(' || ');

/**
 * `coverRule(ty, ro, rnd, keep, a)`: 0 nothing, 1 green plant as today, 2 road, 3 rock, 4 sand. `ty` is the drawn ground's type at the point (before any road), `ro` the drawn road's opacity there, `rnd`
 * the point's own thinning number, `keep` today's density (after the ground gate and patch weight), `a` a second random number of the point.
 */
export function coverRuleSource(grounds: Readonly<{ rock: boolean; sand: boolean }> = COVER_GROUNDS): string {
  return `float coverRule(float ty, float ro, float rnd, float keep, float a) {
  bool green = ${anyOf(COVER_TYPES.green)};
  if (green && ro > 0.04 && ro <= 0.8 && a < 0.5) return 2.0;
  if (rnd < keep) return 1.0;
  if (${anyOf(COVER_TYPES.bare)}) return 0.0;
  if (ro > 0.8) return 2.0;
${grounds.rock ? `  if (${anyOf(COVER_TYPES.rock)}) return 3.0;\n` : ''}${grounds.sand ? `  if (${anyOf(COVER_TYPES.sand)}) return 4.0;\n` : ''}  return 0.0;
}
`;
}

/** The width of a patch of gravel, metres: `base + span * b`, `b` in 0..1. */
export const COVER_GRAVEL_WIDTH_M = Object.freeze({ base: 0.55, span: 0.4 });
/** Nothing stands taller than 0.8 m. */
export const COVER_MAX_HEIGHT_M = 0.8;
export const GLSL_COVER_HEIGHT = `float coverHeight(float size, float vary) {
  return min(size * vary, ${f(COVER_MAX_HEIGHT_M)});
}
`;

/** Whether the cell of the four window vertices can show anything but today's grass: a road bit, or a corner of a type whose rule is on. The drawn ground's types are among the corners'. */
export function coverMixedSource(grounds: Readonly<{ rock: boolean; sand: boolean }> = COVER_GROUNDS): string {
  const types = [...(grounds.rock ? COVER_TYPES.rock : []), ...(grounds.sand ? COVER_TYPES.sand : [])];
  return `bool coverBareType(float ty) {
  return ${types.length ? anyOf(types) : 'false'};
}
bool coverMixed(vec4 vSW, vec4 vSE, vec4 vNW, vec4 vNE) {
  return vSW.z + vSE.z + vNW.z + vNE.z > 0.0 || coverBareType(vSW.w) || coverBareType(vSE.w) || coverBareType(vNW.w) || coverBareType(vNE.w);
}
`;
}

/** The same question of the whole window block (GrassField.data): false = every point of it is planted exactly as today's grass, at today's cost. Allocates nothing. */
export function coverExtraGround(data: ArrayLike<number>, grounds: Readonly<{ rock: boolean; sand: boolean }> = COVER_GROUNDS): boolean {
  for (let v = 0; v < GRASS_VTX_VEC4; v++) {
    if (data[v * 4 + 2]! !== 0) return true;
    const ty = data[v * 4 + 3]!;
    if ((grounds.rock && COVER_TYPES.rock.includes(ty)) || (grounds.sand && COVER_TYPES.sand.includes(ty))) return true;
  }
  return false;
}

/**
 * Whether nothing at all can stand in the window: no ground of the cover's own (`extra`, coverExtraGround) and no vertex of any grass density. The types a cell draws are among its corners', so every
 * point of such a window is empty. Allocates nothing.
 */
export function coverNothing(data: ArrayLike<number>, extra: boolean): boolean {
  if (extra) return false;
  for (let v = 0; v < GRASS_VTX_VEC4; v++) if (data[v * 4 + 1]! > 0) return false;
  return true;
}

/** A picture's first layer and variant count, as the table hands them to the draw. */
const pic = (name: PlantPicture): string => `vec2(${f(PLANT_PICTURES[name].first)}, ${f(PLANT_PICTURES[name].count)})`;

/**
 * Where a point stands in the noise of the drifts: metres, from the window's origin cell (`origin`, u_gW.xy) and the point in the window (`wl`). Counted from cell 1024 so that the numbers stay small
 * for float precision; no modulo, so no drift is cut anywhere. The approved look read the noise of cells 1024 to 2047 at the same places.
 */
export const GLSL_COVER_NOISE_AT = `vec2 coverNoiseAt(vec2 origin, vec2 wl) {
  return (origin - 1024.0) * 24.0 + wl;
}
`;

/** `coverDrift(w, period, off)`: 0..1, needs vnoise. */
export const GLSL_COVER_DRIFT = `// Two turned layers of value noise: where drifts of flowers, clover and seed heads gather, and the sparse grounds' cover.
float coverDrift(vec2 w, float period, vec2 off) {
  return 0.65 * vnoise(vec2(0.8 * w.x + 0.6 * w.y, -0.6 * w.x + 0.8 * w.y) / period + off) + 0.35 * vnoise(vec2(0.28 * w.x - 0.96 * w.y, 0.96 * w.x + 0.28 * w.y) / (period * 0.41) + off.yx);
}
`;

/**
 * `coverPlant(rule, ty, at, ro, a, b, c, tone, ...)`: the planting table of rules 1 (green ground's swaps), 2 (road), 3 (rock) and 4 (sand). `at` is the point in metres counted from world cell 1024 (coverNoiseAt; the noise of the drifts),
 * `a`, `b`, `c` the point's own random numbers, `tone` the ground texture's mean colour (rock). Out: `kind` (K_TUFT = today's tuft, whose size and colour the shared card text gives), `dens` (the density of
 * rules 2 to 4), `size` (height, width; gravel: width of the patch; stones: height, radius), `col`, `acc`, `pics` (first layer, count; 0 count = a solid). Needs vnoise and groundTone.
 */
export const GLSL_COVER_PLANT = `const float K_TUFT = -1.0;
${GLSL_COVER_DRIFT}vec3 coverFlower(float pick) {
  return pick < 0.34 ? vec3(0.86, 0.85, 0.78) : pick < 0.6 ? vec3(0.87, 0.72, 0.2) : pick < 0.82 ? vec3(0.53, 0.42, 0.72) : vec3(0.74, 0.28, 0.22);
}
// A patch of gravel lying on the ground, or a single loose stone.
void coverGravel(float b, float c, vec3 dark, vec3 light, out float kind, out vec2 size, out vec3 col, out vec3 acc, out vec2 pics) {
  kind = K_GRAVEL; size = vec2(0.1, ${f(COVER_GRAVEL_WIDTH_M.base)} + ${f(COVER_GRAVEL_WIDTH_M.span)} * b); col = mix(dark, light, 0.25 * c); acc = light; pics = ${pic('gravel')};
}
void coverStone(float kindIn, float radius, float c, vec3 shade, out float kind, out vec2 size, out vec3 col, out vec3 acc, out vec2 pics) {
  kind = kindIn; col = shade * (0.9 + 0.3 * c); acc = vec3(1.0); pics = vec2(0.0);
  size = vec2(radius * (kindIn == K_PEBBLES ? 0.7 : 0.4 + 0.45 * c), radius);
}
void coverPlant(float rule, float ty, vec2 at, float ro, float a, float b, float c, vec3 tone, out float kind, out float dens, out vec2 size, out vec3 col, out vec3 acc, out vec2 pics) {
  kind = K_TUFT; dens = 1.0; size = vec2(0.0); col = vec3(0.0); acc = vec3(1.0); pics = ${pic('short')};
  if (rule == 1.0) { // green ground: some tufts are swapped for another green plant, everything else keeps today's tuft
    if (!(${anyOf(COVER_TYPES.green)})) return;
    col = groundTone(int(ty + 0.5));
    bool wood = ty == 21.0 || ty == 28.0;
    if (a < 0.012) { kind = K_BROAD; size = vec2(0.42 + 0.2 * b, 0.62 + 0.2 * b); col = mix(vec3(0.2, 0.33, 0.13), vec3(0.3, 0.38, 0.16), c); pics = ${pic('broad')}; return; }
    if (a < (wood ? 0.05 : 0.016)) { kind = K_FERN; size = vec2(0.45 + 0.2 * b, 0.9 + 0.25 * b); col = mix(vec3(0.2, 0.34, 0.11), vec3(0.3, 0.42, 0.14), c); pics = ${pic('fern')}; return; }
    float fl = coverDrift(at, 17.0, vec2(3.1, 8.7));
    if (fl > 0.56 && a < 0.05 + 1.9 * (fl - 0.56)) { // one drift, one flower, with a few strangers
      kind = K_FLOWER; size = vec2(0.36 + 0.14 * b, 0.42); pics = ${pic('flower')};
      float sp = vnoise(at / 31.0 + vec2(5.5, 71.0));
      acc = coverFlower(fract(clamp((sp - 0.2) * 1.6, 0.0, 0.999) + (c < 0.12 ? 0.37 : 0.0)));
      return;
    }
    float cl = coverDrift(at, 11.0, vec2(21.3, 4.9));
    if (cl > 0.58 && b < 3.0 * (cl - 0.55)) {
      kind = K_CLOVER; size = vec2(0.17 + 0.07 * c, 0.5); col = mix(vec3(0.2, 0.37, 0.14), vec3(0.28, 0.43, 0.17), c); acc = vec3(0.8, 0.74, 0.78);
      pics = c < 0.3 ? ${pic('cloverHead')} : ${pic('clover')};
      return;
    }
    float sd = coverDrift(at, 23.0, vec2(9.7, 31.1));
    if (sd > 0.57 && a > 0.72 - 1.2 * (sd - 0.57)) { kind = K_BLADES; size = vec2(0.66 + 0.16 * b, 0.45); col = mix(vec3(0.38, 0.41, 0.22), vec3(0.47, 0.44, 0.28), c); pics = ${pic('seed')}; }
    return;
  }
  if (rule == 2.0) {
    if (ro <= 0.8) { // the soft edge of a road on green ground
      dens = 0.9;
      if (b < 0.6) coverGravel(b, c, vec3(0.34, 0.31, 0.27), vec3(0.72, 0.66, 0.56), kind, size, col, acc, pics);
      else coverStone(K_STONE, 0.05 + 0.1 * c * c, c, mix(vec3(0.95, 0.9, 0.82), vec3(1.45, 1.35, 1.2), fract(c * 7.0)), kind, size, col, acc, pics);
    } else if (a < 0.6) coverGravel(b, c, vec3(0.34, 0.32, 0.29), vec3(0.95, 0.88, 0.77), kind, size, col, acc, pics); // the road: gravel in its joints
    else coverStone(K_STONE, 0.045 + 0.08 * b * b, c, mix(vec3(0.95, 0.9, 0.82), vec3(1.5, 1.42, 1.28), c), kind, size, col, acc, pics); // and a few loose chips
    return;
  }
  float pat = coverDrift(at, 13.0, vec2(41.0, 13.5)); // where the sparse grounds gather their cover
  float near = smoothstep(0.42, 0.68, pat);
  if (rule == 3.0) { // bare rock: dry tufts, twigs, small loose stones
    if (a < 0.16) { dens = 0.15 + 0.85 * near; kind = K_BLADES; size = vec2(0.3 + 0.1 * b, 0.36); col = mix(tone, vec3(0.56, 0.5, 0.28), 0.65); pics = ${pic('dry')}; }
    else if (a < 0.2) { dens = 0.9; kind = K_TWIG; size = vec2(0.34, 0.5); col = tone * vec3(0.62, 0.55, 0.48); pics = ${pic('twig')}; }
    else {
      dens = 0.24 + 0.55 * near;
      float big = (b - 0.5) * 2.0;
      coverStone(b < 0.5 ? K_PEBBLES : K_STONE, b < 0.5 ? 0.045 + 0.04 * c : 0.07 + 0.18 * big * big * big, c, mix(vec3(0.7, 0.69, 0.7), vec3(1.02, 1.0, 0.97), c), kind, size, col, acc, pics);
    }
    return;
  }
  // sand: a low dry bush here and there, a few gravel patches and stones
  if (a > 0.95) { dens = 0.1 + 0.5 * near; kind = K_BRUSH; size = vec2(0.2 + 0.12 * b, 0.42 + 0.14 * b); col = mix(vec3(0.44, 0.34, 0.24), vec3(0.58, 0.47, 0.32), c); pics = ${pic('brush')}; return; }
  dens = a < 0.3 ? 0.02 + 0.2 * smoothstep(0.5, 0.66, pat) : 0.0;
  if (b < 0.7) coverGravel(b * 1.4, c, vec3(0.4, 0.3, 0.23), vec3(0.72, 0.58, 0.46), kind, size, col, acc, pics);
  else coverStone(K_STONE, 0.05 + 0.09 * c * c, c, mix(vec3(0.85, 0.8, 0.76), vec3(1.05, 1.0, 0.95), fract(c * 7.0)), kind, size, col, acc, pics);
}
`;
