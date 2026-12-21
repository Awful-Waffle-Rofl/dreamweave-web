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
vec3 shadedLight(vec3 light) {
  if (u_shA.x < 0.5) return light;
  vec3 c = v_sh;
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;
  float f = mix(1.0, texture(u_shMap, c), u_shA.y);
  return max(light - v_sunShare * (1.0 - f), vec3(0.0));
}
`;

/**
 * Vertex-stage receiver for the passive grass (`grass`, `grassBlade`, `grassCard`, `grassShell`; grass/contract.ts GrassInput.receiveShadow): ONE hardware-compare tap per vertex, taken at the
 * blade's ROOT (the ground under it, moved `u_shA.z` metres along the ground normal toward the sun exactly as the `land` receiver does), so the whole blade carries one shadow factor and a blade in
 * the shade of a caster matches the shadowed ground beneath it. Every vertex of one blade computes the same coordinate and taps the same texel (the draw has no index buffer, so there is no
 * sharing to be had): the cost is one coherent tap per vertex. The tap is the `land` one: `sampler2DShadow` on the LINEAR compare sampler object, a 2x2 hardware PCF (one fetch, softer than a single
 * tap, no extra cost), so a blade's factor steps from 0 to 1 over about one map texel at a shadow edge.
 *
 * `u_shA.x` < 0.5 (shadows off this frame, or an indoor frame: ShadowPass writes the off state) returns 1 before any matrix or fetch: a uniform branch, no divergence. The pieces are split so tests
 * run the arithmetic on known inputs (`grassShadowCoord`, `grassShadowFactor`, `grassShadowLight`) and only the one `texture` call needs a GL context.
 *
 * `grassShadowLight` is `shadedLight` of the land fragment (`max(light - sunShare * (1 - f), 0)`) with the sun share computed at the blade's own light normal `n`, so a fully shadowed blade
 * keeps exactly its ambient (and hemisphere) term and nothing else, like the ground under it.
 */
export const GLSL_SHADOW_RECEIVE_GRASS = `precision highp sampler2DShadow;
uniform mat4 u_shMat;
uniform vec4 u_shA;
uniform vec3 u_shSun;
uniform sampler2DShadow u_shMap;
// xyz = the map coordinate (depth bias applied) of the camera-relative ground point \`rel\` with ground normal \`n\`; w = 1 inside the map, 0 outside it.
vec4 grassShadowCoord(vec3 rel, vec3 n) {
  vec3 nn = dot(n, u_shSun) >= 0.0 ? n : -n;
  vec3 c = (u_shMat * vec4(rel + nn * u_shA.z, 1.0)).xyz;
  c.z -= u_shA.w;
  bool inside = !(any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0))));
  return vec4(c, inside ? 1.0 : 0.0);
}
// The lit fraction after the tap \`t\` (1 lit, 0 shadowed) and the strength: 1 = no shadow.
float grassShadowFactor(float t, float strength) { return mix(1.0, t, strength); }
// The blade's light with the sun share removed by the shadow: the land's shadedLight at light normal \`n\`.
vec3 grassShadowLight(vec3 light, vec3 n, float f) {
  return max(light - u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * (1.0 - f), vec3(0.0));
}
float grassShadowVis(vec3 rel, vec3 n) {
  if (u_shA.x < 0.5) return 1.0;
  vec4 c = grassShadowCoord(rel, n);
  if (c.w < 0.5) return 1.0;
  return grassShadowFactor(texture(u_shMap, c.xyz), u_shA.y);
}
`;
