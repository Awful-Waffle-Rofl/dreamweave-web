/**
 * `shadow` program (M6 sun shadows): depth-only caster draw into the host's near cascade map, plus the receiver GLSL the `land` and `mesh` programs share.
 *
 * Caster draw: the same part / block vertex path as `punch` (a shadow draw list is a mesh draw list), the position projected by `u_lightVP` instead of the
 * Frame block's camera matrix. `u_lightVP` is the host's near-cascade light matrix (world -> clip) times the translation by the camera, because every
 * position the part fetch returns is camera-relative. `u_pass` 1 is the clip variant (alpha test against the surface record's reference, texture
 * sampled with the frame's mip bias); pass 0 draws every texel and samples nothing. No cull, no colour.
 *
 * Receiver (`GLSL_SHADOW_*`): per VERTEX the map coordinate of the position moved `u_shA.z` metres along the normal toward the sun (the host's normal
 * offset), per FRAGMENT one hardware-compare tap (`sampler2DShadow` on a LINEAR sampler object: the 2x2 PCF the hardware does for free), the host's depth bias
 * subtracted, lit outside the map. `u_shA` = (on, strength, normal offset m, depth bias); `on` 0 returns the light untouched (so a frame with shadows off is
 * byte-identical). The shadow scales only the SUN share of the per-vertex light (`v_sunShare`, the vertex light's own sun term), `max(light - share * (1 - f), 0)`:
 * where the vertex light had clamped at 1 the subtraction darkens a little more than the exact `clamp(ambient + share * f)` would.
 */
import { SH_EDGE_FADE_START } from '@ac/world-geom';
import {
  GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION, multiDrawHeader, partFetch, partSwayFetch, surfaceFetch, type ShaderParams,
} from './common.js';

export function shadowVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${partFetch(p)}${p.sway ? partSwayFetch(p, true) : ''}uniform mat4 u_lightVP;
out vec2 v_uv;
flat out int v_slot;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
${p.sway ? '  rel += partSway(); // V5: the SAME foliage sway the mesh program applies (shaders/common.ts partSwayFetch), so a swaying crown\'s shadow moves with it\n' : ''}  gl_Position = u_lightVP * vec4(rel, 1.0);
  v_uv = a_uv;
  v_slot = u_draw.y;
}
`;
}

export function shadowFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
flat in int v_slot;
out vec4 o_color;
void main() {
  if (u_pass == 1) {
    vec4 s0 = texelFetch(u_surfaces, surfaceTexel(v_slot), 0);
    if (texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w).a < s0.z) discard;
  }
  o_color = vec4(0.0);
}
`;
}

/** Vertex-stage receiver declarations and helpers (`land`, `mesh`). */
export const GLSL_SHADOW_VERTEX = `uniform mat4 u_shMat;
uniform vec4 u_shA;
uniform vec3 u_shSun;
out vec3 v_sh;
out vec3 v_sunShare;
vec3 shadowCoord(vec3 rel, vec3 n) {
  vec3 nn = dot(n, u_shSun) >= 0.0 ? n : -n;
  return (u_shMat * vec4(rel + nn * u_shA.z, 1.0)).xyz;
}
vec3 sunShareD(vec3 n, float diffuse) { return u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * diffuse; }
`;

/** Fragment-stage receiver: `shadedLight(v_light)` is `v_light` itself while `u_shA.x` is 0. */
export const GLSL_SHADOW_FRAGMENT = `precision highp sampler2DShadow;
uniform vec4 u_shA;
uniform sampler2DShadow u_shMap;
in vec3 v_sh;
in vec3 v_sunShare;
// The strength eases to 0 over the outer part of the map (world-geom shadowFit.ts shadowEdgeFade, the same constant): the end of the map is a fade, never a cut.
float shadowEdgeFade(vec2 uv) { vec2 d = abs(uv - 0.5) * 2.0; return 1.0 - smoothstep(${SH_EDGE_FADE_START.toFixed(4)}, 1.0, max(d.x, d.y)); }
vec3 shadedLight(vec3 light) {
  if (u_shA.x < 0.5) return light;
  vec3 c = v_sh;
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;
  float f = mix(1.0, texture(u_shMap, c), u_shA.y * shadowEdgeFade(c.xy));
  return max(light - v_sunShare * (1.0 - f), vec3(0.0));
}
`;
