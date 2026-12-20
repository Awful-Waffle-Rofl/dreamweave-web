/**
 * F1a, per-pixel lighting (the Ultra-only `pixelLight` effect; Ultra tier design F1). The `land`, `mesh` and `cell` programs evaluate the ambient, hemisphere and sun terms, the sun-shadow
 * coordinate and (cell) the dynamic point lights PER FRAGMENT, from a normalised interpolated normal, instead of per vertex from the vertex normal.
 *
 * ---- How it is switched --------------------------------------------------------------------------------------------------------------------------------------------------
 * A COMPILE-TIME variant (`ShaderParams.pixelLight`), the program-variant rule the inline grade follows (shaders/gradeInline.ts): with the flag absent every program's source is byte for byte what it was
 * before this file existed (tests/verify-acgl2-pixel-light.ts pins the sha256 of every scene program against hashes taken from origin/main before the change), so Classic..High cannot change by a pixel
 * and pay nothing. `Acgl2.beginFrame` rebuilds the program sets when `FrameInput.pixelLight` changes (the Ultra preset on or off); the variant is one code path per surface: the vertex stage passes the normal (and, for
 * `mesh` and `cell`, the part diffuse, and for `cell` the baked colour and light set) and the fragment stage does the sum.
 *
 * ---- What stays per vertex -----------------------------------------------------------------------------------------------------------------------------------------------
 * Fog, the cell's baked static vertex colour (an attribute, interpolated as before), the part's translucency and luminosity. The 8 glow lights were already per fragment: they now read the same normalised normal.
 *
 * ---- Colour space ---------------------------------------------------------------------------------------------------------------------------------------------------------
 * None. Every function here is space-agnostic: it adds and multiplies the Frame block's colours and never encodes, decodes or tonemaps, so it runs unchanged in today's gamma space and in the linear
 * path of the `linearLight` effect (U1). The ceiling clamp is ONE step, `pxClampLight`, called once per surface with the ceiling it is given (`u_look.y` for land and mesh, 1.0 for the cell); lifting the
 * clamp under linear light means changing that call's argument, not the sum.
 *
 * With BOTH `pixelLight` and `linearLight` on (`pxLinear`), the terms are summed in LINEAR light instead (the "Both keys" section below): each display-domain input is decoded once and the decoded terms are added.
 *
 * ---- Room for F1b (bump from albedo, specular) ---------------------------------------------------------------------------------------------------------------------------
 * The fragment lighting runs on `n = pxShadingNormal(gn)`, today the geometric normal itself. F1b replaces that function's body with the perturbed normal (it needs the fragment's `v_rel`, uv and albedo, all
 * in scope at the call) and adds its specular term to the lit sum after `pxSurfaceLight`. Nothing of either is implemented here. The shadow's normal offset keeps the geometric normal `gn`.
 */

import { GLSL_COLOR_FUNCS, vertexLight, type ShaderParams } from './common.js';
import { GLOW_MAX } from '../gl/Lights.js';

/** True when the program family lights per fragment AND in linear light: the fragment sums decoded terms (shaders/pixelLightLinear.ts). Neither flag alone selects it. */
export function pxLinear(p: ShaderParams): boolean { return p.pixelLight === true && p.linearLight === true; }

/** The first line of every per-pixel linear colour-path chunk: `linearLitFragment` (shaders/linearLight.ts) leaves a fragment that carries it as it is, because the lit sum it receives is already linear. */
export const PX_LINEAR_MARK = '// pixelLight+linearLight: the light sum is linear\n';

/** The sun term for a unit normal `n`: the same expression as `vertexLightD`'s and `sunShareD`'s sun product, `diffuse` the part material's (1 for land). Not clamped, not shadowed. */
export const GLSL_PX_SUN = `vec3 pxSun(vec3 n, float diffuse) {
  return u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * diffuse;
}
`;

/** The ambient term with the hemisphere tint: `vertexLightD`'s ambient product, evaluated at the fragment's normal. `ambientScale` is Frame.ambient.w for objects, 1.0 for land. */
export const GLSL_PX_AMBIENT = `vec3 pxAmbient(vec3 n, float ambientScale) {
  return u_ambient.rgb * ambientScale * hemiTint(n);
}
`;

/** The ceiling clamp, kept as its own step (see the header): `ceilMax` is the light ceiling of the surface. */
export const GLSL_PX_CLAMP = `vec3 pxClampLight(vec3 sum, float ceilMax) {
  return clamp(sum, 0.0, ceilMax);
}
`;

/** The F1b slot: the normal the fragment lighting is evaluated with. Today the geometric normal, unchanged. */
export const GLSL_PX_SHADING_NORMAL = `vec3 pxShadingNormal(vec3 gn) {
  return gn;
}
`;

/**
 * The sun-shadow receiver of the pixel variants: the same normal-offset coordinate, depth bias, range test and one hardware compare tap as `shadowCoord` + `shadedLight` (shaders/shadow.ts), but the map
 * coordinate is computed here per fragment from the fragment's position and the geometric normal, not interpolated from the vertices. `u_shA` = (on, strength, normal offset m, depth bias); `on` 0 returns the
 * light untouched. The shadow scales only the SUN share, `max(light - share * (1 - f), 0)`, exactly as the per-vertex path does.
 */
export const GLSL_PX_SHADOW = `precision highp sampler2DShadow;
uniform vec4 u_shA;
uniform sampler2DShadow u_shMap;
uniform mat4 u_shMat;
uniform vec3 u_shSun;
vec3 pxShadowCoord(vec3 rel, vec3 n) {
  vec3 nn = dot(n, u_shSun) >= 0.0 ? n : -n;
  return (u_shMat * vec4(rel + nn * u_shA.z, 1.0)).xyz;
}
vec3 pxShadowed(vec3 light, vec3 sunShare, vec3 rel, vec3 gn) {
  if (u_shA.x < 0.5) return light;
  vec3 c = pxShadowCoord(rel, gn);
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;
  float f = mix(1.0, texture(u_shMap, c), u_shA.y);
  return max(light - sunShare * (1.0 - f), vec3(0.0));
}
float pxShadowVisibility(vec3 rel, vec3 gn) {
  if (u_shA.x < 0.5) return 1.0;
  vec3 c = pxShadowCoord(rel, gn);
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0;
  return mix(1.0, texture(u_shMap, c), u_shA.y);
}
`;

/**
 * One lit surface of `land` or `mesh`: ambient (hemisphere-tinted) plus sun at the shading normal `n`, clamped to `ceilMax`, then the sun share shadowed at `rel` (the fragment's camera-relative position) with
 * the geometric normal `gn`. At a vertex, with `gn = n` = the vertex normal, this is `shadedLight(vertexLightD(n, diffuse))` of the per-vertex path.
 */
export const GLSL_PX_SURFACE_LIGHT = `vec3 pxSurfaceLight(vec3 gn, vec3 n, float ambientScale, float diffuse, float ceilMax, vec3 rel) {
  vec3 sun = pxSun(n, diffuse);
  return pxShadowed(pxClampLight(pxAmbient(n, ambientScale) + sun, ceilMax), sun, rel, gn);
}
`;

/**
 * ---- Both keys (pixelLight + linearLight) ---------------------------------------------------------------------------------------------------------------------------------------
 * The retail light terms are display-domain amounts (an ambient of 0.5 is "half the displayed brightness"). The linear path of U1 decodes the FINISHED sum once. With the sum computed per fragment we can do what
 * the physics wants instead: decode each input term once (the hemisphere-tinted ambient, the sun, the glow lights, and in the cell the baked colour and every dynamic light) and ADD the decoded terms, so
 * two lights add as light does. The shadow scales the decoded sun term by the shadow visibility (the per-vertex path subtracts the sun share, which is the same thing before the ceiling). The result is a LINEAR
 * light factor: the colour path that consumes it (shaders/pixelLightLinear.ts) multiplies it into the linear texel and decodes nothing. Same signature as the display-domain `pxSurfaceLight`, so the call
 * sites do not change. The ceiling clamp is still the one `pxClampLight` step; its argument is the display-domain ceiling decoded.
 */
export const GLSL_PX_SURFACE_LIGHT_LINEAR = `vec3 pxSurfaceLight(vec3 gn, vec3 n, float ambientScale, float diffuse, float ceilMax, vec3 rel) {
  vec3 sun = acSRGBToLinear(pxSun(n, diffuse)) * pxShadowVisibility(rel, gn);
  return pxClampLight(acSRGBToLinear(pxAmbient(n, ambientScale)) + sun, acSRGBToLinear(vec3(ceilMax)).x);
}
`;

/** Everything `land` and `mesh` need in the fragment stage under `pixelLight`, in dependency order. */
export const GLSL_PX_FRAGMENT = `${GLSL_PX_SUN}${GLSL_PX_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}${GLSL_PX_SHADOW}${GLSL_PX_SURFACE_LIGHT}`;

/** `GLSL_PX_FRAGMENT` for the program family with both keys on (needs `acSRGBToLinear`, shaders/common.ts GLSL_COLOR_FUNCS, before it). */
export const GLSL_PX_FRAGMENT_LINEAR = `${GLSL_PX_SUN}${GLSL_PX_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}${GLSL_PX_SHADOW}${GLSL_PX_SURFACE_LIGHT_LINEAR}`;

/**
 * The glow light for the program family with both keys on (F2 of the #798 review): each glow light is decoded from display space ONCE, then the lights are summed in linear light, so two lamps add their LINEAR energy
 * (decode(a) + decode(b)), not decode(a + b), which would over-brighten wherever they overlap (the decode is convex). `GLSL_GLOW` is left exactly as it was (the Classic..High text, and the linearLight-alone text, stay byte-identical);
 * this reads its `glowTerm` and needs `acSRGBToLinear` (GLSL_COLOR_FUNCS) before it.
 */
export const GLSL_GLOW_LINEAR = `vec3 glowLightLinear(vec3 rel, vec3 n) {
  vec3 sum = vec3(0.0);
  int cnt = u_lightCount.z;
  for (int i = 0; i < ${GLOW_MAX}; i++) {
    if (i >= cnt) break;
    sum += acSRGBToLinear(glowTerm(u_glow[i].pos, u_glow[i].col.rgb, rel, n));
  }
  return sum;
}
`;

/**
 * F3 of the #798 review: grass and the horizon ring light PER VERTEX (the blades and the ring are not worth a per-fragment sum), but under both keys they must add the same decoded terms the ground under them adds, so a blade
 * and the land it stands on agree. `vertexLightPerTerm` is `vertexLight` (shaders/common.ts) with the same signature and the same `vertexLightD`/`vertexLight` names, computed as `encode(min(decode(ambient) + decode(sun), decode(ceiling)))`:
 * the light is still handed to the fragment as a DISPLAY-domain value, so the fragment programs (U1's decode of the finished sum in the grass colour path, the horizon's own end decode) are unchanged, and decoding the encoded sum gives back
 * exactly the linear sum of the two terms. `ceiling` is `u_look.y` for the HDR grass lighting and 1 for the horizon, as in `vertexLight`.
 */
export function vertexLightPerTerm(ambientScale: string, hemi = true, hdr = false): string {
  return `${GLSL_COLOR_FUNCS}vec3 acLinearToSRGB( in vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( max( c, vec3( 0.0031308 ) ), vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
vec3 vertexLightD(vec3 n, float diffuse) {
  vec3 amb = u_ambient.rgb * ${ambientScale}${hemi ? ' * hemiTint(n)' : ''};
  vec3 sun = u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * diffuse;
  vec3 lin = acSRGBToLinear(amb) + acSRGBToLinear(sun);
  return acLinearToSRGB(clamp(lin, 0.0, acSRGBToLinear(vec3(${hdr ? 'u_look.y' : '1.0'})).x));
}
vec3 vertexLight(vec3 n) { return vertexLightD(n, 1.0); }
`;
}

/**
 * Swap the display-domain `vertexLight` block of a grass or horizon VERTEX source for the per-term one (`vertexLightPerTerm`), for the program family with both keys on. Throws when the block is not there, so a program that
 * changed its lighting chunk cannot silently keep the old one.
 */
export function perTermVertexLight(vertex: string, ambientScale: string, hemi: boolean, hdr: boolean): string {
  const from = vertexLight(ambientScale, hemi, hdr);
  if (!vertex.includes(from)) throw new Error('perTermVertexLight: the vertex source has no vertexLight block of that form');
  return vertex.split(from).join(vertexLightPerTerm(ambientScale, hemi, hdr));
}

/** The grass programs of the both-keys family (all four styles light with `vertexLight('1.0', true, true)`). */
export function perTermGrassProgram<T extends { name: string; vertex: string }>(src: T): T {
  return src.name.startsWith('grass') ? { ...src, vertex: perTermVertexLight(src.vertex, '1.0', true, true) } : src;
}
