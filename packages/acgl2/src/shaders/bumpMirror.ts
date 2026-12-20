/**
 * The JS twin of shaders/bump.ts, line for line: the height gradient to normal (cotangent frame and screen-derivative forms), the fades, the roughness from albedo, the specular anti-aliasing variance and the Blinn-Phong
 * term. Used by tests/verify-acgl2-bump.ts, which evaluates the shipped GLSL text numerically and pins this mirror to it, and then tests the mirror's properties (flat texture, metric slope, sign invariance, caps).
 * No three, no GL.
 */
import { BUMP } from './bump.js';

export type V3 = readonly [number, number, number];

const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm3 = (a: V3): V3 => scale(a, 1 / len(a));
const smoothstep = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

export function luma(c: V3): number { return dot(c, [0.299, 0.587, 0.114]); }

/** `bpCoT`: the cotangent of a texture coordinate whose screen derivatives are `dx`, `dy`: the surface gradient of that coordinate times the pixel's world area. */
export function coTangent(n: V3, dpx: V3, dpy: V3, dx: number, dy: number): V3 { return add(scale(cross(dpy, n), dx), scale(cross(n, dpx), dy)); }

/** `bpArea`: the signed world area of a pixel on the surface of normal `n`. */
export function pixelArea(n: V3, dpx: V3, dpy: V3): number { return dot(cross(dpx, dpy), n); }

/** `bpTilt`: the normal `|S| n - sign(S) g`, normalised, with the slope `|g| / |S|` limited to `BUMP.maxSlope`. A degenerate pixel (S about 0) keeps the normal. */
export function tilt(n: V3, g: V3, s: number): V3 {
  const sa = Math.abs(s);
  if (sa < 1e-12) return n;
  const gs = scale(g, Math.sign(s));
  const gl = scale(gs, Math.min(1, (sa * BUMP.maxSlope) / Math.max(len(gs), 1e-20)));
  return norm3(sub(scale(n, sa), gl));
}

/** The mesh and cell form: `hu`, `hv` are the height gradients per uv unit (metres per uv unit), the frame the cotangent frame of `uv` (`dux` = dFdx(u), `duy` = dFdy(u), `dvx`, `dvy` likewise). */
export function normalFromUvGradient(n: V3, dpx: V3, dpy: V3, dux: number, duy: number, dvx: number, dvy: number, hu: number, hv: number): V3 {
  const t = coTangent(n, dpx, dpy, dux, duy), b = coTangent(n, dpx, dpy, dvx, dvy);
  return tilt(n, add(scale(t, hu), scale(b, hv)), pixelArea(n, dpx, dpy));
}

/** `bpNormalScreen`, the land form: `hx`, `hy` are the screen derivatives of the height in metres per pixel. */
export function normalFromScreenGradient(n: V3, dpx: V3, dpy: V3, hx: number, hy: number): V3 {
  return tilt(n, add(scale(cross(dpy, n), hx), scale(cross(n, dpx), hy)), pixelArea(n, dpx, dpy));
}

/** `bpLod`: the mip level of a footprint `lenx` by `leny` texels (the larger side), never below the base level. */
export function tapLod(lenx: number, leny: number): number { return Math.max(Math.log2(Math.max(lenx, leny)), 0); }

/** `bpSunSpec`: the scalar of the sun's specular, scaled by the sun's shadow visibility and by the part material's diffuse like the diffuse sun term (0 diffuse: no glint on a surface retail leaves sun-dark). */
export function sunSpec(gn: V3, n: V3, l: V3, v: V3, ks: number, shin: number, vis: number, dif: number): number { return ks * blinn(gn, n, l, v, shin) * vis * dif; }

/** `bpTapStep`: the uv offset of one texel of mip `lod` along an axis of `sz` texels. */
export function tapStep(lod: number, sz: number): number { return 2 ** lod / sz; }

/** `bpHeightGrad`: the height gradient per uv unit, in metres, from the luma at the centre `l0` and at a tap one mip texel (`stp` uv) away, at height scale `bk` (metres per unit of luma). */
export function heightGrad(l0: number, lt: number, stp: number, bk: number): number { return ((lt - l0) / stp) * bk; }

export function fadeDist(dist: number): number { return 1 - smoothstep(BUMP.near, BUMP.far, dist); }
export function fadeLod(lod: number): number { return 1 - smoothstep(BUMP.lod0, BUMP.lod1, lod); }

/** `bpSmoothness`: 0 for a dark or saturated albedo, up to 1 for a bright grey. `c` is display-like. */
export function smoothness(c: V3): number {
  const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
  const sat = (mx - mn) / Math.max(mx, 0.001);
  return (1 - sat) * smoothstep(0.3, 0.75, luma(c));
}

/** `bpVariance`: the roughness variance of a normal that turns across the pixel (`ddx`, `ddy` the screen derivatives of the shading normal). */
export function normalVariance(ddx: V3, ddy: V3): number { return Math.min(2 * BUMP.aaSigma * (dot(ddx, ddx) + dot(ddy, ddy)), BUMP.aaKappa); }

export function shininess(sm: number, variance: number): number {
  const rough = mix(BUMP.roughMax, BUMP.roughMin, sm);
  const al = rough * rough;
  return Math.max(2 / (al * al + variance) - 2, 1);
}

export function specularStrength(sm: number): number { return mix(BUMP.ksRough, BUMP.ksSmooth, sm); }

/** `bpBlinn`: the lobe times N.L, gated by the geometric facing so a light behind the surface adds nothing. */
export function blinn(gn: V3, n: V3, l: V3, v: V3, shin: number): number {
  const hv = add(l, v);
  const h = scale(hv, 1 / Math.max(len(hv), 0.00001));
  const nh = Math.max(dot(n, h), 0);
  const nl = Math.min(1, Math.max(dot(n, l), 0));
  const facing = smoothstep(0, 0.25, dot(gn, l));
  return Math.pow(nh, shin) * (shin + 8) * 0.125 * nl * facing;
}

/** The specular of one light: `lightColour * ks * blinn`, `ks` from the albedo's smoothness and faded with distance. */
export function specularOfLight(lightColour: V3, albedoDisplay: V3, gn: V3, n: V3, l: V3, v: V3, variance: number, distFade: number): V3 {
  const sm = smoothness(albedoDisplay);
  return scale(lightColour, specularStrength(sm) * distFade * blinn(gn, n, l, v, shininess(sm, variance)));
}
