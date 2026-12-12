/**
 * The JS mirror of three.js's `envcell` vertex term, written from the GLSL in `packages/renderer/src/models/RetailLighting.ts` (`GLSL_AC_POINT_LIGHT_FN`'s
 * static branch, `GLSL_VERTEX_SUM`) and NOT from `@ac/world-geom` lightingMath or from acgl2's bake: the golden the acgl2 bake is pinned to.
 *
 * three.js holds a DAT static light as a `PointLight` with `color` = raw colour bytes / 255 * intensity, `distance` = falloff * 1.5 (the D3D hardware Range) and
 * `decay` = -intensity (the "static" tag). The shader recovers the raw colour as `color / intensity`, the static range as `distance * 1.3 / 1.5` and evaluates
 * `calc_point_light` @ 0059c8b0. The constants are written as literals on purpose: 1.3 (`static_light_factor`, .data 0x820e24), 1.5 (`rangeAdjust`, .data 0x820cc4),
 * 0.75 (`LIGHT_POINT_RANGE`, .rdata 0x7e5430).
 */
export type V3 = [number, number, number];

export interface ThreeStaticLight {
  /** World position (f64). */
  position: V3;
  /** Raw colour bytes / 255 times the intensity. */
  color: V3;
  /** falloff * 1.5. */
  distance: number;
  /** -intensity. */
  decay: number;
}

/** A DAT static light as the three.js scene holds it. */
export function toThreeLight(pos: V3, rawColour: V3, intensity: number, falloff: number): ThreeStaticLight {
  return { position: pos, color: [rawColour[0] * intensity, rawColour[1] * intensity, rawColour[2] * intensity], distance: falloff * 1.5, decay: -intensity };
}

/** `acPointLight` for a static light (decay < 0): the contribution at one vertex before any clamp. */
export function threeStaticTerm(light: ThreeStaticLight, p: V3, n: V3): V3 {
  if (light.distance <= 0) return [0, 0, 0];
  const lv: V3 = [light.position[0] - p[0], light.position[1] - p[1], light.position[2] - p[2]];
  const d = Math.max(Math.hypot(lv[0], lv[1], lv[2]), 1e-4);
  if (d >= light.distance) return [0, 0, 0];
  const intensity = -light.decay;
  const range = light.distance * (1.3 / 1.5);
  if (d >= range) return [0, 0, 0];
  const wrap = ((n[0] * lv[0] + n[1] * lv[1] + n[2] * lv[2]) / d + (2 * 0.75 - 1)) / (2 * 0.75);
  if (wrap <= 0) return [0, 0, 0];
  const f = (1 - d / range) * intensity * wrap / (d > 1 ? d * d : 1);
  const k = Math.min(f, 1) / intensity;
  return [light.color[0] * k, light.color[1] * k, light.color[2] * k];
}

/**
 * The vertex-stage sum of an `envcell` material for a vertex that sees only static lights: `clamp(ambient + sum, 0, 1)`
 * (`vAcLight = clamp( acSum, 0.0, 1.0 )`). `back` lights with -N (the reversed copy of a double-sided polygon, `AC_BACK_LIGHT`).
 */
export function threeEnvcellTerm(lights: readonly ThreeStaticLight[], p: V3, n: V3, ambient: V3, back = false): V3 {
  const nn: V3 = back ? [-n[0], -n[1], -n[2]] : n;
  const sum: V3 = [ambient[0], ambient[1], ambient[2]];
  for (const l of lights) {
    const t = threeStaticTerm(l, p, nn);
    sum[0] += t[0]; sum[1] += t[1]; sum[2] += t[2];
  }
  return [Math.min(1, Math.max(0, sum[0])), Math.min(1, Math.max(0, sum[1])), Math.min(1, Math.max(0, sum[2]))];
}

/** A packed RGBA8 word (R lowest byte) to its three bytes. */
export function unpackRgb(word: number): V3 {
  return [word & 255, (word >>> 8) & 255, (word >>> 16) & 255];
}

/**
 * Does stored byte `b` (the truncation of float32(v) * 255) agree with the exact value `v` of the three mirror? The stored byte is in (v * 255 - 1, v * 255],
 * so it is within one step of the float, whichever way the last bit of the f32 / f64 arithmetic fell.
 */
export function byteMatches(b: number, v: number): boolean {
  const x = v * 255;
  return b <= x + 1e-4 && b > x - 1 - 1e-4; // 1e-4: float32 rounds a value by up to 6e-8 relative, 1.5e-5 of a byte step
}
