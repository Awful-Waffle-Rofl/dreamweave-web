/**
 * `shadow` program (M6 sun shadows): depth-only caster draw into the host's near cascade map, plus the receiver GLSL the `land` and `mesh` programs share.
 *
 * Caster draw: the same part / block vertex path as `punch` (a shadow draw list is a mesh draw list), the position projected by `u_lightVP` instead of the
 * Frame block's camera matrix. `u_lightVP` is the host's near-cascade light matrix (world -> clip) times the translation by the camera, because every
 * position the part fetch returns is camera-relative. `u_pass` 1 is the clip variant (alpha test against the surface record's reference, texture
 * sampled with the frame's mip bias); pass 0 draws every texel and samples nothing. No cull, no colour.
 *
 * Receiver (`GLSL_SHADOW_*`): per VERTEX the map coordinate of the position moved `u_shA.z` metres along the normal toward the sun (the host's normal
 * offset), per FRAGMENT one hardware-compare tap (`sampler2DShadow` on a LINEAR sampler object: the 2x2 PCF the hardware does for free) or, when `u_shB.x` is above 0, the soft filter
 * (`GLSL_SHADOW_SOFT`: 4 or 9 such taps), the host's depth bias subtracted, lit outside the map. `u_shA` = (on, strength, normal offset m, depth bias); `on` 0 returns the light untouched (so a frame with shadows off is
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

/**
 * The soft receiver's filter: a percentage-closer filter whose edge response is a tent of half width `h` TEXELS (penumbra, fully lit to fully shadowed: `2 h` texels; the host turns a width in
 * metres into `h`, world-geom shadowFit.ts `shadowSoftTexels`), built from 2x2 (h <= 1.5) or 3x3 (h <= 2.5) hardware-compare taps. Each tap is a LINEAR compare fetch placed between two texels
 * so that the hardware's own bilinear weights give both texels their exact weight (`shTentCdf` integrates the tent over each texel), so the result moves continuously with the sample position,
 * the weights sum to 1 and a fully lit or fully shadowed region reads exactly as with one tap. Each tap compares against the receiver's OWN plane at the tap's position (`grad`, map depth per
 * texel from the screen derivatives of the map coordinate, clamped to `maxSlope`), so a wider filter does not need a larger constant bias to keep sloped ground free of acne.
 */
export const GLSL_SHADOW_SOFT = `uniform vec2 u_shB; // x = the tent's half width in texels (0 = one hardware tap), y = the largest receiver slope (map depth per texel)
// The share of a tent of half width h lying below each of t.
vec3 shTentCdf(vec3 t, float h) { vec3 a = clamp(t / h, -1.0, 1.0); return vec3(0.5) + a * (vec3(1.0) - 0.5 * abs(a)); }
// One axis, taps k = 0..2 covering texels i0 + 2k and i0 + 2k + 1; d = i0 - p (p = the sample position in texel units, centres on integers). Each tap's weight is its two texels' share of the tent.
vec3 shWeights(float d, float h) { vec3 t = vec3(d) + vec3(0.0, 2.0, 4.0); return shTentCdf(t + 1.5, h) - shTentCdf(t - 0.5, h); }
// Each tap's place past i0 (texels): between its two texels by the second one's share of the weight w.
vec3 shPlaces(float d, float h, vec3 w) { vec3 t = vec3(d) + vec3(0.0, 2.0, 4.0); return vec3(0.0, 2.0, 4.0) + (shTentCdf(t + 1.5, h) - shTentCdf(t + 0.5, h)) / max(w, vec3(0.00001)); }
// The first texel the tent at p reaches, and the taps per axis that cover it (2 texels a tap).
float shFirst(float p, float h) { return floor(p - h + 0.5); }
float shTaps(float h) { return h > 1.5 ? 3.0 : 2.0; }
float shSoft(vec3 c, vec2 grad) {
  float size = float(textureSize(u_shMap, 0).x), h = u_shB.x;
  vec2 p = c.xy * size - 0.5;
  vec2 i0 = vec2(shFirst(p.x, h), shFirst(p.y, h));
  vec3 wx = shWeights(i0.x - p.x, h), wy = shWeights(i0.y - p.y, h);
  vec3 ax = vec3(i0.x) + shPlaces(i0.x - p.x, h, wx), ay = vec3(i0.y) + shPlaces(i0.y - p.y, h, wy);
  int n = int(shTaps(h));
  float sum = 0.0;
  for (int j = 0; j < n; j++) {
    for (int i = 0; i < n; i++) {
      vec2 at = vec2(ax[i], ay[j]);
      float z = c.z + dot(grad, at - p);
      sum += wx[i] * wy[j] * texture(u_shMap, vec3((at + 0.5) / size, z));
    }
  }
  return sum;
}
// Map depth per texel of the receiver's plane, from the screen derivatives of the map coordinate (0 where they are degenerate).
vec2 shPlane(vec3 dx, vec3 dy) {
  float det = dx.x * dy.y - dx.y * dy.x;
  if (abs(det) < 1e-16) return vec2(0.0);
  vec2 g = vec2(dy.y * dx.z - dx.y * dy.z, dx.x * dy.z - dy.x * dx.z) / det;
  return clamp(g / float(textureSize(u_shMap, 0).x), vec2(-u_shB.y), vec2(u_shB.y));
}
`;

/** Fragment-stage receiver: `shadedLight(v_light)` is `v_light` itself while `u_shA.x` is 0. */
export const GLSL_SHADOW_FRAGMENT = `precision highp sampler2DShadow;
uniform vec4 u_shA;
uniform sampler2DShadow u_shMap;
in vec3 v_sh;
in vec3 v_sunShare;
${GLSL_SHADOW_SOFT}vec3 shadedLight(vec3 light) {
  if (u_shA.x < 0.5) return light;
  // The receiver plane's derivatives, taken while the control flow is still uniform (the returns below depend on the pixel).
  vec3 dx = dFdx(v_sh);
  vec3 dy = dFdy(v_sh);
  if (all(equal(v_sunShare, vec3(0.0)))) return light; // no sun on this surface: nothing to take away, no taps
  vec3 c = v_sh;
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;
  float t = u_shB.x > 0.0 ? shSoft(c, shPlane(dx, dy)) : texture(u_shMap, c);
  float f = mix(1.0, t, u_shA.y);
  return max(light - v_sunShare * (1.0 - f), vec3(0.0));
}
`;

/**
 * Vertex-stage receiver for the passive grass (`grass`, `grassBlade`, `grassCard`, `grassShell`; grass/contract.ts GrassInput.receiveShadow): ONE hardware-compare tap per vertex, taken at the
 * blade's ROOT (the ground under it, moved `u_shA.z` metres along the ground normal toward the sun exactly as the `land` receiver does), so the whole blade carries one shadow factor and a blade in
 * the shade of a caster matches the shadowed ground beneath it. Every vertex of one blade computes the same coordinate and taps the same texel (the draw has no index buffer, so there is no
 * sharing to be had): the cost is one coherent tap per vertex. The tap is the `land` receiver's ONE-TAP form: `sampler2DShadow` on the LINEAR compare sampler object, a 2x2 hardware PCF (one
 * fetch), so a blade's factor steps from 0 to 1 over about one map texel at a shadow edge. With the soft filter on, the ground fades over up to 0.14 m instead, so inside that penumbra a blade and
 * the ground under it can differ (the blade programs keep one tap per vertex). `grassCard` averages several taps over the tuft instead, in its own constant built on this one
 * (GLSL_SHADOW_RECEIVE_GRASS_CARD below).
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

/** How far past the card's half width the card receiver's taps reach (metres): the half width of the penumbra the `land` receiver draws at its shipped soft setting (0.14 m wide, world-geom shadowFit.ts SH_SOFT_WIDTHS_M). */
export const GRASS_CARD_SHADOW_PAD_M = 0.07;

/**
 * The `grassCard` receiver, added after GLSL_SHADOW_RECEIVE_GRASS in that one vertex stage (receiver on only). A card is a tuft about 0.4 m wide and all 18 of its vertices carry one shadow factor, so
 * one tap at the root (about one map texel, 3 to 4 cm) let a fleck of light that size, under a swaying tree, switch the whole tuft between lit and shadowed in one frame. `grassShadowVisCard` averages
 * FIVE taps over the card's footprint on the ground instead: the root and four at `r` metres from it (the card passes half its width plus GRASS_CARD_SHADOW_PAD_M), so a fleck moves one tap, a fifth of
 * the way, and a shadow edge crossing the tuft fades it in steps.
 *
 * The four are the corners of a square turned by atan(1/2), so with the root the five offsets are evenly spaced along x and along z, and all distinct along both diagonals: a straight edge in those directions
 * reaches one tap at a time. Each offset lies in the ground's plane (it rises with the slope of `n`), so on a slope the taps follow the root triangle's plane and sample the map at ground height, not under or over it. The light matrix is affine, so the two ground directions are transformed
 * once (w = 0) and added to the root's map coordinate, bias already applied. A tap outside the map counts as lit. Where all five taps agree the factor is exactly the one-tap one.
 */
export const GLSL_SHADOW_RECEIVE_GRASS_CARD = `// One tap of the card's footprint: 1 lit (also outside the map), 0 shadowed.
float grassShadowCardTap(vec3 c) {
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0;
  return texture(u_shMap, c);
}
float grassShadowVisCard(vec3 rel, vec3 n, float r) {
  if (u_shA.x < 0.5) return 1.0;
  vec3 c = grassShadowCoord(rel, n).xyz;
  // r metres along x and along z ON THE GROUND (dot(offset, n) = 0), as map-space steps.
  vec3 ex = (u_shMat * vec4(r, -r * n.x / n.y, 0.0, 0.0)).xyz;
  vec3 ez = (u_shMat * vec4(0.0, -r * n.z / n.y, r, 0.0)).xyz;
  vec3 a = ex * 0.894427 + ez * 0.447214; // (2, 1) / sqrt(5)
  vec3 b = ez * 0.894427 - ex * 0.447214; // the same turned a quarter
  float lit = grassShadowCardTap(c) + grassShadowCardTap(c + a) + grassShadowCardTap(c - a) + grassShadowCardTap(c + b) + grassShadowCardTap(c - b);
  return grassShadowFactor(lit / 5.0, u_shA.y);
}
`;
