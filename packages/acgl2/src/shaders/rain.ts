/**
 * `rain` program (a trial, rain/contract.ts; NOT retail): falling streaks, ONE instanced attribute-less draw. `gl_InstanceID` names a drop and `gl_VertexID` (0..3) a corner of its
 * TRIANGLE_STRIP: 0, 1 at the head, 2, 3 at the tail, the low bit the side.
 *
 * World fixed: a drop's world position is `r * box + s * velocity * time` wrapped to the box, whatever the camera does; only which copy of the box it is shown in follows the camera.
 * No world coordinate reaches float32: the host wraps `velocity * time` (at 20 boxes, which no speed factor can see, as every factor is a multiple of 1/20) and the box's low corner
 * (`u_rainWrap`) in doubles.
 *
 *   u_rainFall    velocity * time, metres, wrapped per axis at RAIN_SPEED_STEPS boxes
 *   u_rainWrap    fract((camera + centre - box / 2) / box)
 *   u_rainCentre  the box centre relative to the camera
 *   u_rainStreak  velocity * shutter
 *   u_rainLook    x = brightness, y = the target's height in pixels
 *   u_rainCover   the roof cover map (rain/RainCover.ts), depth 0 at the top of its range
 *   u_rainCoverAt     x, y = added to a drop's sheared coordinate to get its map coordinate; z = the map depth at the camera's height
 *   u_rainCoverShear  x, y = the slant (wind / fall); z = 1 when the map is to be read
 */
import { RAIN_BOX_M, RAIN_COVER_DOWN_M, RAIN_COVER_SIDE_M, RAIN_COVER_TEXELS, RAIN_COVER_UP_M } from '../rain/contract.js';
import { GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_GLOW, GLSL_LIGHTS_BLOCK, GLSL_PRECISION, GLSL_VERSION } from './common.js';
import type { ProgramSource } from './index.js';

/** A drop's speed factor is a multiple of 1 / RAIN_SPEED_STEPS, so the fall offset wraps with no seam at that many boxes. */
export const RAIN_SPEED_STEPS = 20;
/** HALF a streak's width, metres, and the floors it is widened to on screen: pixels at 1080p (scaled by the target's height), and pixels. */
const WIDTH_M = 0.0045, WIDTH_PX_1080 = 0.75, WIDTH_PX_MIN = 0.8;
/** An end of a streak nearer than this (view depth, metres) drops the whole streak. */
export const RAIN_NEAR_CUT_M = 0.35;
/** A drop is covered only when something is this far above it, metres (the map's own surface is not under itself). */
export const RAIN_COVER_SLACK_M = 0.05;
const COVER_RANGE_M = RAIN_COVER_UP_M + RAIN_COVER_DOWN_M;

const f = (n: number): string => (Number.isInteger(n) ? `${n}.0` : String(n));

export const GLSL_RAIN_PCG = `uvec3 rainPcg(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}
`;
/** The helpers tests/_harness/glslEval.ts runs: a drop's speed factor, its camera-relative head position, its light, and the colour and alpha it writes. */
export const GLSL_RAIN_SPEED = `float rainSpeed(float qx) {
  return (17.0 + floor(qx * 7.0)) / ${f(RAIN_SPEED_STEPS)};
}
`;
export const GLSL_RAIN_POS = `vec3 rainDropPos(vec3 r, float s, vec3 fall, vec3 wrap, vec3 box, vec3 centre) {
  return fract(r + s * fall / box - wrap) * box - box * 0.5 + centre;
}
`;
/** Where a camera-relative position lands in the cover map, 0..1 across it: `k` is the slant, `at` the camera's place. */
export const GLSL_RAIN_COVER_ST = `vec2 rainCoverSt(vec3 p, vec2 k, vec2 at) {
  return (p.xz + k * p.y) / ${f(RAIN_COVER_SIDE_M)} + at;
}
`;
/** Whether the map holds something above a drop at map depth `depth`. Outside the map, and over a texel nothing was drawn to (1), it does not. */
export const GLSL_RAIN_COVERED = `bool rainCovered(vec2 st, float depth, float stored) {
  return st.x >= 0.0 && st.x < 1.0 && st.y >= 0.0 && st.y < 1.0 && stored < 1.0 && depth - stored > ${f(RAIN_COVER_SLACK_M / COVER_RANGE_M)};
}
`;
/** A drop shows the whole sky: all of the sun on the ambient, never darker than 0.3. */
export const GLSL_RAIN_LIGHT = `vec3 rainLight(vec3 ambient, vec3 sun) {
  return max(min(ambient + sun, 1.0), 0.3);
}
`;
/** Adds `light * k` and hides 0.75 k of what is behind; a light above 0.75 hides as much as it adds, or an 8-bit target would clip the colour. */
export const GLSL_RAIN_OUT = `vec4 rainOut(vec3 light, float k) {
  vec3 l = min(light, 1.0);
  float cover = max(0.75, max(l.x, max(l.y, l.z)));
  return vec4(l / cover, min(k * cover, 1.0));
}
`;

export function rainVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}${GLSL_LIGHTS_BLOCK}${GLSL_GLOW}uniform vec3 u_rainFall;
uniform vec3 u_rainWrap;
uniform vec3 u_rainCentre;
uniform vec3 u_rainStreak;
uniform vec2 u_rainLook;
uniform highp sampler2D u_rainCover;
uniform vec3 u_rainCoverAt;
uniform vec3 u_rainCoverShear;
out vec2 v_e; // x across the streak, -1..1; y along it, 0 head to 1 tail
out float v_alpha;
out vec3 v_light;
${GLSL_RAIN_PCG}${GLSL_RAIN_SPEED}${GLSL_RAIN_POS}${GLSL_RAIN_COVER_ST}${GLSL_RAIN_COVERED}${GLSL_RAIN_LIGHT}void main() {
  uvec3 hr = rainPcg(uvec3(uint(gl_InstanceID), 7u, 91u));
  uvec3 hq = rainPcg(uvec3(uint(gl_InstanceID), 53u, 13u));
  vec3 r = vec3(hr >> 8u) * (1.0 / 16777216.0);
  vec3 q = vec3(hq >> 8u) * (1.0 / 16777216.0);
  vec3 box = vec3(${f(RAIN_BOX_M[0])}, ${f(RAIN_BOX_M[1])}, ${f(RAIN_BOX_M[2])});
  float s = rainSpeed(q.x);
  vec3 head = rainDropPos(r, s, u_rainFall, u_rainWrap, box, u_rainCentre);
  vec3 tail = head - u_rainStreak * (s * (0.75 + 0.5 * q.y));
  if (u_rainCoverShear.z > 0.5) { // the tail is on the same path as the head, so one texel answers for the streak
    vec2 st = rainCoverSt(head, u_rainCoverShear.xy, u_rainCoverAt.xy);
    float stored = texelFetch(u_rainCover, ivec2(clamp(st, 0.0, 0.99999) * ${f(RAIN_COVER_TEXELS)}), 0).r;
    if (rainCovered(st, u_rainCoverAt.z - head.y / ${f(COVER_RANGE_M)}, stored)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      v_e = vec2(0.0); v_alpha = 0.0; v_light = vec3(0.0);
      return;
    }
  }
  vec4 ch = u_viewProj * vec4(head, 1.0);
  vec4 ct = u_viewProj * vec4(tail, 1.0);
  if (ch.w < ${f(RAIN_NEAR_CUT_M)} || ct.w < ${f(RAIN_NEAR_CUT_M)}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_e = vec2(0.0); v_alpha = 0.0; v_light = vec3(0.0);
    return;
  }
  // The projection's focal lengths, off the rows of viewProj (the view's rotation has unit rows), give the target's width from its height.
  vec2 focal = vec2(length(vec3(u_viewProj[0][0], u_viewProj[1][0], u_viewProj[2][0])), length(vec3(u_viewProj[0][1], u_viewProj[1][1], u_viewProj[2][1])));
  float h = u_rainLook.y;
  vec2 size = vec2(h * focal.y / focal.x, h);
  vec2 along = (ct.xy / ct.w - ch.xy / ch.w) * size;
  vec2 side = dot(along, along) > 1e-8 ? normalize(vec2(-along.y, along.x)) : vec2(1.0, 0.0);
  bool atTail = gl_VertexID >= 2;
  float sideSign = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  vec4 clip = atTail ? ct : ch;
  float truePx = ${f(WIDTH_M)} * focal.y * 0.5 * h / clip.w;
  float drawPx = max(truePx, max(${f(WIDTH_PX_1080)} * h / 1080.0, ${f(WIDTH_PX_MIN)}));
  clip.xy += side * (sideSign * 2.0 * drawPx / size) * clip.w; // the target is 2 wide in clip space
  gl_Position = clip;
  v_e = vec2(sideSign, atTail ? 1.0 : 0.0);
  vec3 d = abs(head - u_rainCentre) / (box * 0.5);
  float a = (1.0 - smoothstep(0.75, 1.0, max(d.x, max(d.y, d.z)))) * smoothstep(0.5, 1.8, length(head)) * (0.5 + 0.5 * q.z);
  v_alpha = a * clamp(truePx / drawPx, 0.3, 1.0) * u_rainLook.x;
  v_light = rainLight(u_ambient.rgb, u_sunColor.rgb);
  if (u_lightCount.z != 0) v_light += glowLight(head, vec3(0.0, 1.0, 0.0));
}
`;
}

export function rainFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}in vec2 v_e;
in float v_alpha;
in vec3 v_light;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${GLSL_RAIN_OUT}void main() {
  float k = v_alpha * (1.0 - v_e.x * v_e.x) * smoothstep(0.0, 0.25, v_e.y) * (1.0 - smoothstep(0.35, 1.0, v_e.y));
  vec4 c = rainOut(v_light, k);
  o_color = vec4(u_fogParams.z > 0.5 ? c.rgb : acSRGBToLinear(c.rgb), c.a);
}
`;
}

export function rainProgramSources(): ProgramSource[] {
  return [{ name: 'rain', vertex: rainVertex(), fragment: rainFragment() }];
}

// ---- the CPU twin, for tests only ---------------------------------------------------------------------------------------------

/** The JS twin of `rainPcg` (GLSL uint arithmetic is mod 2^32). */
export function rainPcg(x: number, y: number, z: number): [number, number, number] {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
  y = (Math.imul(y, 1664525) + 1013904223) >>> 0;
  z = (Math.imul(z, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0; y = (y + Math.imul(z, x)) >>> 0; z = (z + Math.imul(x, y)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0; z = (z ^ (z >>> 16)) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0; y = (y + Math.imul(z, x)) >>> 0; z = (z + Math.imul(x, y)) >>> 0;
  return [x, y, z];
}
const unit = (h: number): number => (h >>> 8) / 16777216;

/** The JS twin of `rainCoverSt`. */
export function rainCoverSt(p: ArrayLike<number>, k: ArrayLike<number>, at: ArrayLike<number>): [number, number] {
  return [(p[0]! + k[0]! * p[1]!) / RAIN_COVER_SIDE_M + at[0]!, (p[2]! + k[1]! * p[1]!) / RAIN_COVER_SIDE_M + at[1]!];
}
/** The JS twin of `rainCovered`. */
export function rainCovered(st: ArrayLike<number>, depth: number, stored: number): boolean {
  return st[0]! >= 0 && st[0]! < 1 && st[1]! >= 0 && st[1]! < 1 && stored < 1 && depth - stored > RAIN_COVER_SLACK_M / COVER_RANGE_M;
}

/** The uniforms a drop's position reads. */
export interface RainUniforms { fall: ArrayLike<number>; wrap: ArrayLike<number>; centre: ArrayLike<number> }

/** The JS twin of the vertex shader's head position for drop `i`, metres from the camera; `out[3]`, when there is room, takes the drop's speed factor. */
export function rainDropRel(i: number, u: RainUniforms, out: Float64Array): void {
  const r = rainPcg(i, 7, 91);
  const s = (17 + Math.floor(unit(rainPcg(i, 53, 13)[0]) * 7)) / RAIN_SPEED_STEPS;
  for (let k = 0; k < 3; k++) {
    const box = RAIN_BOX_M[k]!;
    const t = unit(r[k]!) + (s * u.fall[k]!) / box - u.wrap[k]!;
    out[k] = (t - Math.floor(t)) * box - box / 2 + u.centre[k]!;
  }
  if (out.length > 3) out[3] = s;
}
