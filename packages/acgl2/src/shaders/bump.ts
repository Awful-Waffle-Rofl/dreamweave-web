/**
 * F1b, bump from albedo and specular (the Ultra-only `bump` effect; Ultra tier design F1). On top of the per-pixel lighting of F1a (`pixelLight`, shaders/pixelLight.ts) the `land`, `mesh` and `cell` programs get
 * (1) a perturbed shading normal, derived from the albedo texture itself (no new texture, no load time), and (2) a Blinn-Phong specular term for the sun, the glow lights and, in a cell, its dynamic lights.
 *
 * ---- How it is switched --------------------------------------------------------------------------------------------------------------------------------------------------
 * A COMPILE-TIME variant, like `pixelLight`: `ShaderParams.bump` is the strength multiplier (1 = the default relief; 0 = the bump normal is the geometric one and only the specular is added) and only counts while
 * `ShaderParams.pixelLight` is on (`bumpOn`). With it absent every program is byte for byte what F1a built (tests/verify-acgl2-bump.ts pins the sha256 of every program of the pixelLight and pixelLight+linearLight
 * families against hashes taken from F1a's tip before this change, and the rest of the matrix against the earlier goldens), so Classic..High and every Ultra combination without `bump` cannot change by a pixel. The strength is a
 * number in the shader text, not a uniform: every program variant (fade, sway, multidraw, grade twins) would otherwise need the uniform written, and a change of the debug knob (`gfxDebug.set('bumpStrength', n)`) is a
 * background program rebuild like the effect itself. The water land programs (`landWater`, `landWater2`) never take it: water is not a relief to emboss.
 *
 * ---- Height and normal --------------------------------------------------------------------------------------------------------------------------------------------------
 * Height is the luminance of the albedo, `BUMP.heightM` metres of relief per unit of luminance at strength 1. The normal follows the surface-gradient construction (Mikkelsen, "Bump mapping unparametrized surfaces on the GPU"):
 * with `dp` the screen derivatives of the camera-relative position and `S = (dpx x dpy) . n` the world area of a pixel, the perturbed normal is `normalize(|S| n - sign(S) g)` where `g` is the height gradient
 * expressed in the cotangent frame (below) or directly from screen derivatives of the height. The slope is limited to `BUMP.maxSlope` (about 39 degrees) so a hard painted edge cannot stand a wall on end.
 *   - mesh and cell (UV-mapped, magnified at the camera): TWO extra taps of the same texture-array layer, one texel of the sampled mip away along u and along v (explicit gradients = the main sample's, so the same mip),
 *     a forward difference of the luminance per uv unit, and the COTANGENT FRAME (C. Schueler): `T = cross(dpy, n) dFdx(u) + cross(n, dpx) dFdy(u)` and `B` likewise for v, which are the surface gradients of u and v
 *     scaled by the same `S`, so `g = hu T + hv B` is in the units the formula needs. A flat texture has `hu = hv = 0` and gives the geometric normal exactly. The finite difference over a mip texel makes the relief fade by
 *     itself as the texture minifies (a blurred mip has no gradient); an explicit fade follows (below).
 *   - land: the albedo is composited per fragment from the base, up to three blend layers and a road layer, each a texture-array sample plus an alpha-map sample; the offset taps would repeat all of it twice. Land takes the
 *     screen-space derivatives `dFdx`/`dFdy` of the composited luminance instead (0 extra taps; the surface-gradient formula takes them directly). Cost: the gradient is constant over each 2x2 pixel quad, so very close
 *     terrain relief is coarser than a tap pair would give; the terrain is rarely magnified much and the lighting stays smooth.
 * The luminance is taken in a display-like domain: a linear texel (the Ultra linear-light colour arrays) goes through `sqrt` first, a cheap stand-in for the sRGB curve, so a mid grey and a mid grey in gamma space give the
 * same relief.
 *
 * ---- Fades (no sparkle) ------------------------------------------------------------------------------------------------------------------------------------------------
 * The relief is scaled by `bpFadeDist(distance)` (1 up to `near`, 0 from `far`) and `bpFadeLod(lod)` (1 up to `lod0`, 0 from `lod1`, `lod` the mip level the sample reads, from the same derivatives): far and minified
 * terrain keeps its geometric normal and so cannot shimmer. The specular strength follows the distance fade too.
 *
 * ---- Painted shading (the risk the design names) -----------------------------------------------------------------------------------------------------------------
 * Dat textures carry baked shadows and highlights; bump from albedo reads them as relief. The default height is low and the slope is limited; nothing else is done about it (no per-texture mask exists). Emissive surfaces
 * (a lava floor, a lit window) take neither the bump nor the specular. The owner judges the strength in the gallery with the debug knob (`gfxDebug.set('bumpStrength', 0 | 1 | 2)`).
 *
 * ---- Specular -----------------------------------------------------------------------------------------------------------------------------------------------------------------
 * Blinn-Phong with a roughness taken from the albedo: `bpSmoothness` is high for a bright, desaturated colour (a metal-like grey, snow) and zero for a dark or saturated one (dirt, grass, brick). Smoothness maps to a
 * roughness between `BUMP.roughMax` (0.9: a lobe so wide it is a faint sheen) and `BUMP.roughMin` (0.55: shininess about 20, the floor of the range), and to a specular strength between `BUMP.ksRough` and `BUMP.ksSmooth` (0.06 at
 * most), so a retail texture never reads wet. The specular is the colour of the light times the BRDF, multiplied into the LIGHT factor and so by the albedo like the rest of the lit sum: the highlight is tinted by the
 * surface (a brown stone does not get a white glint), and the fog, the detail modulate and the ceiling downstream are untouched. The sun is whatever the Frame's one directional light is (retail's single dir light, which the
 * host fills from the sky's current light: the sun by day and the dim night light after), shadowed by the same visibility the diffuse sun term uses. In linear light the light colour is decoded once and the BRDF scalar is
 * a linear quantity; in the display-domain variant the same text adds display amounts.
 * Specular anti-aliasing (there is no TAA): `bpVariance` takes the screen-space change of the shading normal across the pixel (`dFdx`/`dFdy`) and adds it to the squared roughness (Kaplanyan / Tokuyoshi), so a normal that turns
 * inside one pixel widens the lobe instead of shimmering. A normal that is perfectly flat has variance 0.
 */
import { GLOW_MAX, LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE } from '../gl/Lights.js';
import type { ShaderParams } from './common.js';
import { GLSL_PX_AMBIENT, GLSL_PX_CLAMP, GLSL_PX_SHADING_NORMAL, GLSL_PX_SHADOW, GLSL_PX_SUN, pxLinear } from './pixelLight.js';

/** The tuning, one place. Distances are metres (render axes), `heightM` is metres of relief per unit of luminance at strength 1. */
export const BUMP = {
  heightM: 0.03,
  maxSlope: 0.8,
  near: 20,
  far: 60,
  lod0: 2.5,
  lod1: 5,
  roughMax: 0.9,
  roughMin: 0.55,
  ksRough: 0.015,
  ksSmooth: 0.06,
  aaSigma: 0.15,
  aaKappa: 0.18,
  /** The strength the Ultra preset ships with. */
  defaultStrength: 1,
} as const;

/** True when the program family carries the bump: the strength is set and the per-pixel lighting it rides on is on. */
export function bumpOn(p: ShaderParams): boolean {
  return p.pixelLight === true && typeof p.bump === 'number' && Number.isFinite(p.bump) && p.bump >= 0;
}

/** True when the land program of `p` carries it: not the water variants. */
export function bumpOnLand(p: ShaderParams): boolean { return bumpOn(p) && p.water !== true; }

/** The strength multiplier a host value becomes: finite, at least 0, at most 8, on a 0.05 grid (every value is one program rebuild, so the grid keeps a slider from compiling forty variants). */
export function quantizeBumpStrength(v: number): number {
  if (!Number.isFinite(v)) return BUMP.defaultStrength;
  return Math.round(Math.min(8, Math.max(0, v)) * 20) / 20;
}

const f = (x: number): string => x.toFixed(5);

/** The relief height per unit luminance, a GLSL float literal, for the strength of `p`. */
export function bumpHeightLiteral(p: ShaderParams): string { return f(BUMP.heightM * (p.bump ?? 0)); }

/** The pure math: height gradient to normal, fades, roughness, Blinn-Phong. Only `float` and `vec3` locals and parameters, so tests evaluate the shipped text (tests/_harness/glslEval.ts). */
export const GLSL_BP_MATH = `float bpLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}
vec3 bpCoT(vec3 n, vec3 dpx, vec3 dpy, float dx, float dy) {
  return cross(dpy, n) * dx + cross(n, dpx) * dy;
}
float bpArea(vec3 n, vec3 dpx, vec3 dpy) {
  return dot(cross(dpx, dpy), n);
}
vec3 bpTilt(vec3 n, vec3 g, float s) {
  float sa = abs(s);
  if (sa < 1e-12) return n;
  vec3 gs = g * sign(s);
  vec3 gl = gs * min(1.0, sa * ${f(BUMP.maxSlope)} / max(length(gs), 1e-20));
  return normalize(n * sa - gl);
}
vec3 bpNormalScreen(vec3 n, vec3 dpx, vec3 dpy, float hx, float hy) {
  return bpTilt(n, cross(dpy, n) * hx + cross(n, dpx) * hy, bpArea(n, dpx, dpy));
}
float bpLod(float lenx, float leny) {
  return max(log2(max(lenx, leny)), 0.0);
}
float bpTapStep(float lod, float sz) {
  return exp2(lod) / sz;
}
float bpHeightGrad(float l0, float lt, float stp, float bk) {
  return (lt - l0) / stp * bk;
}
float bpFadeDist(float dist) {
  return 1.0 - smoothstep(${f(BUMP.near)}, ${f(BUMP.far)}, dist);
}
float bpFadeLod(float lod) {
  return 1.0 - smoothstep(${f(BUMP.lod0)}, ${f(BUMP.lod1)}, lod);
}
float bpSmoothness(vec3 c) {
  float mx = max(c.x, max(c.y, c.z));
  float mn = min(c.x, min(c.y, c.z));
  float sat = (mx - mn) / max(mx, 0.001);
  return (1.0 - sat) * smoothstep(0.3, 0.75, bpLuma(c));
}
float bpVariance(vec3 ddx, vec3 ddy) {
  return min(${f(2 * BUMP.aaSigma)} * (dot(ddx, ddx) + dot(ddy, ddy)), ${f(BUMP.aaKappa)});
}
float bpShininess(float sm, float variance) {
  float rough = mix(${f(BUMP.roughMax)}, ${f(BUMP.roughMin)}, sm);
  float al = rough * rough;
  float a2 = al * al + variance;
  return max(2.0 / a2 - 2.0, 1.0);
}
float bpKs(float sm) {
  return mix(${f(BUMP.ksRough)}, ${f(BUMP.ksSmooth)}, sm);
}
float bpBlinn(vec3 gn, vec3 n, vec3 l, vec3 v, float shin) {
  vec3 h = (l + v) / max(length(l + v), 0.00001);
  float nh = max(dot(n, h), 0.0);
  float nl = clamp(dot(n, l), 0.0, 1.0);
  float facing = smoothstep(0.0, 0.25, dot(gn, l));
  return pow(nh, shin) * (shin + 8.0) * 0.125 * nl * facing;
}
float bpSunSpec(vec3 gn, vec3 n, vec3 l, vec3 v, float ks, float shin, float vis, float dif) {
  return ks * bpBlinn(gn, n, l, v, shin) * vis * dif;
}
`;

/** `bpDisp`: the albedo in a display-like domain (a linear texel through `sqrt`; a gamma one as it is). */
export function glslBpDisp(linear: boolean): string {
  return linear ? `vec3 bpDisp(vec3 c) {\n  return sqrt(max(c, vec3(0.0)));\n}\n` : `vec3 bpDisp(vec3 c) {\n  return c;\n}\n`;
}

const dec = (linear: boolean, e: string): string => (linear ? `acSRGBToLinear(${e})` : e);

/**
 * `pxSurfaceLight` of F1a with one addition: the sun visibility it used (or, display-domain, the one a second shadow tap gives) is left in `g_bpVis` for the specular. Apart from the assignment the text is F1a's
 * (tests/verify-acgl2-bump.ts strips it and compares). Needs `GLSL_PX_SHADOW` and, in the linear form, `acSRGBToLinear`.
 */
export const GLSL_BP_SURFACE_LIGHT = `float g_bpVis = 1.0;
vec3 pxSurfaceLight(vec3 gn, vec3 n, float ambientScale, float diffuse, float ceilMax, vec3 rel) {
  vec3 sun = pxSun(n, diffuse);
  g_bpVis = pxShadowVisibility(rel, gn);
  return pxShadowed(pxClampLight(pxAmbient(n, ambientScale) + sun, ceilMax), sun, rel, gn);
}
`;
export const GLSL_BP_SURFACE_LIGHT_LINEAR = `float g_bpVis = 1.0;
vec3 pxSurfaceLight(vec3 gn, vec3 n, float ambientScale, float diffuse, float ceilMax, vec3 rel) {
  float vis = pxShadowVisibility(rel, gn);
  g_bpVis = vis;
  vec3 sun = acSRGBToLinear(pxSun(n, diffuse)) * vis;
  return pxClampLight(acSRGBToLinear(pxAmbient(n, ambientScale)) + sun, acSRGBToLinear(vec3(ceilMax)).x);
}
`;

/** `GLSL_PX_FRAGMENT` / `GLSL_PX_FRAGMENT_LINEAR` with the visibility-keeping surface light. */
export function glslBpPxFragment(linear: boolean): string {
  return `${GLSL_PX_SUN}${GLSL_PX_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}${GLSL_PX_SHADOW}${linear ? GLSL_BP_SURFACE_LIGHT_LINEAR : GLSL_BP_SURFACE_LIGHT}`;
}

/** The specular of the sun (shadowed, scaled by the part material's diffuse `dif` like the diffuse sun term: 1 for land) and the glow lights for `land` and `mesh`. `albedo` is display-like (`bpDisp`). Needs the Lights block, the glow table and `g_bpVis`. */
export function glslBpSpecular(linear: boolean): string {
  return `vec3 bpGlowSpec(vec3 rel, vec3 gn, vec3 n, vec3 v, float shin, float ks) {
  vec3 sum = vec3(0.0);
  int cnt = u_lightCount.z;
  for (int i = 0; i < ${GLOW_MAX}; i++) {
    if (i >= cnt) break;
    vec3 lv = u_glow[i].pos.xyz - rel;
    float d = length(lv);
    float rg = u_glow[i].pos.w;
    if (d >= rg) continue;
    float w = 1.0 - d / rg;
    sum += ${dec(linear, 'u_glow[i].col.rgb * (w * w)')} * (ks * bpBlinn(gn, n, lv / max(d, 0.0001), v, shin));
  }
  return sum;
}
vec3 bpSpecular(vec3 gn, vec3 n, vec3 rel, vec3 albedo, float variance, float distFade, float dif) {
  vec3 v = -rel / max(length(rel), 0.0001);
  float sm = bpSmoothness(albedo);
  float shin = bpShininess(sm, variance);
  float ks = bpKs(sm) * distFade;
  vec3 s = ${dec(linear, 'u_sunColor.rgb')} * bpSunSpec(gn, n, u_sunDir.xyz, v, ks, shin, g_bpVis, dif);
  if (u_lightCount.z > 0) s += bpGlowSpec(rel, gn, n, v, shin, ks);
  return s;
}
`;
}

/** The specular of a cell's dynamic lights: the same loop, set range, static skip and cutoff as `cellLightSumPx` (shaders/cell.ts), each light's `col * dif / max(d, 0.5)` times the BRDF. */
export function glslBpCellSpecular(linear: boolean): string {
  return `vec3 bpCellSpecular(vec3 gn, vec3 n, vec3 rel, vec3 albedo, float variance, float distFade, int lset, float dif) {
  bool obj = lset >= ${LIGHT_SET_OBJECT_BASE - 1};
  if (obj) lset -= ${LIGHT_SET_OBJECT_BASE};
  if (lset < 0 || lset >= u_lightCount.y) return vec3(0.0); // no dynamic light set: nothing below can add anything, so the smoothness and the shininess are not formed
  vec3 v = -rel / max(length(rel), 0.0001);
  float sm = bpSmoothness(albedo);
  float shin = bpShininess(sm, variance);
  float ks = bpKs(sm) * distFade;
  vec3 sum = vec3(0.0);
  for (int k = 0; k < ${LIGHT_SET_SIZE}; k++) {
    int idx = u_lightSets[lset * 2 + (k >> 2)][k & 3];
    if (idx < 0 || idx >= u_lightCount.x) break;
    Light l = u_lights[idx];
    if (l.col.w > 0.5 && !obj) continue;
    vec3 lv = l.pos.xyz - rel;
    float d = length(lv);
    if (d >= l.pos.w || d <= 0.0) continue;
    vec3 ld = lv / d;
    if (dot(gn, ld) <= 0.0) continue; // a light behind the surface: the facing gate of the BRDF is zero, so it adds nothing (the same output, without the pow)
    sum += ${dec(linear, 'l.col.rgb * (dif / max(d, 0.5))')} * (ks * bpBlinn(gn, n, ld, v, shin)); // the 1 / d falloff is capped at 2 (a light closer than half a metre): a smooth wall next to a lamp does not run away
  }
  return sum;
}
`;
}

/** What `land` and `mesh` add to their fragment stage under `bump`: the visibility-keeping light, then the math, `bpDisp` and the specular. Replaces `GLSL_PX_FRAGMENT[_LINEAR]` in the bump variant. */
export function glslBpFragment(p: ShaderParams): string {
  const linear = pxLinear(p);
  return `${glslBpPxFragment(linear)}${GLSL_BP_MATH}${glslBpDisp(linear)}${glslBpSpecular(linear)}`;
}

/** What `cell` adds under `bump`, after its per-pixel light chunk: the math, `bpDisp` and the cell specular. */
export function glslBpCellFragment(p: ShaderParams): string {
  const linear = pxLinear(p);
  return `${GLSL_BP_MATH}${glslBpDisp(linear)}${glslBpCellSpecular(linear)}`;
}

/** The sample of one tap of a colour array layer, `offset` uv away, at the main sample's mip (explicit gradients `gx`, `gy`); `sample` wraps the colour read for the program's colour space. */
const tap = (offset: string, sample: (rgb: string) => string): string => sample(`textureGrad(u_tex, vec3(v_uv + ${offset}, s0.y), gx, gy).rgb`);

/**
 * The mesh / cell bump block, placed right after the first texture sample (before any discard, so every derivative is taken in uniform flow; the block itself is under the uniform `u_pass == 0`: the opaque pass,
 * which has no alpha test, so bump and specular are for opaque surfaces and a cut-out leaf card or a glass pane keep the plain lighting). It leaves `gn`, the bumped normal `bn`, the specular variance `bvar`, the distance
 * fade `bdf` and the switch `bon` (false for another pass and for an emissive surface). `sample` re-encodes a tap for the `linearTex` measurement mode like the main sample's `reencode`.
 */
export function glslBpTapBlock(p: ShaderParams, sample: (rgb: string) => string): string {
  return `  vec3 gn = normalize(v_nrm);
  vec3 bn = gn;
  float bvar = 0.0;
  float bdf = 0.0;
  bool bon = u_pass == 0 && partEmissive(s0.w, v_part.y) <= 0.001;
  if (bon) {
    vec3 dpx = dFdx(v_rel), dpy = dFdy(v_rel);
    vec2 gux = dFdx(v_uv), guy = dFdy(v_uv);
    bdf = bpFadeDist(length(v_rel));
    vec2 sz = vec2(textureSize(u_tex, 0).xy);
    vec2 gx = gux * exp2(u_sunColor.w), gy = guy * exp2(u_sunColor.w);
    float lod = bpLod(length(gx * sz), length(gy * sz));
    float bk = bdf * bpFadeLod(lod) * ${bumpHeightLiteral(p)};
    if (bk > 0.0) {
      vec2 be = vec2(bpTapStep(lod, sz.x), bpTapStep(lod, sz.y));
      float l0 = bpLuma(bpDisp(texel.rgb));
      float lu = bpLuma(bpDisp(${tap('vec2(be.x, 0.0)', sample)}));
      float lv = bpLuma(bpDisp(${tap('vec2(0.0, be.y)', sample)}));
      float hu = bpHeightGrad(l0, lu, be.x, bk), hv = bpHeightGrad(l0, lv, be.y, bk);
      float bs = bpArea(gn, dpx, dpy);
      bn = bpTilt(gn, bpCoT(gn, dpx, dpy, gux.x, guy.x) * hu + bpCoT(gn, dpx, dpy, gux.y, guy.y) * hv, bs);
    }
    bvar = bpVariance(dFdx(bn), dFdy(bn));
  }
`;
}

/** The land bump block, placed after the composite `c` (the albedo of the fragment, every layer merged) and before `texel` is formed: leaves `bn`, `pxLit` (the F1a light at the bumped normal plus the specular). */
export function glslBpLandBlock(p: ShaderParams): string {
  return `  float bdf = bpFadeDist(length(v_rel));
  float bl = bpLuma(bpDisp(c));
  float blx = dFdx(bl), bly = dFdy(bl);
  vec3 bdpx = dFdx(v_rel), bdpy = dFdy(v_rel);
  float blod = max(log2(max(length(gx), length(gy)) * crop * lodScale() * float(textureSize(u_terr, 0).x)), 0.0);
  float bk = bdf * bpFadeLod(blod) * ${bumpHeightLiteral(p)};
  vec3 bn = gn;
  if (bk > 0.0) bn = bpNormalScreen(gn, bdpx, bdpy, blx * bk, bly * bk);
  float bvar = bpVariance(dFdx(bn), dFdy(bn));
  vec3 pxLit = pxSurfaceLight(gn, bn, 1.0, 1.0, u_look.y, v_rel);
  pxLit += bpSpecular(gn, bn, v_rel, bpDisp(c), bvar, bdf, 1.0);
`;
}
