/**
 * The JS mirror of the F1a per-fragment light for `land` and `mesh` (`GLSL_PX_*` in pixelLight.ts), in f64, and of the per-vertex light it replaces (`vertexLightD` in common.ts, `shadowCoord` in shadow.ts), so a test can
 * compare the two at a vertex and across a triangle. The cell program's mirror is cellLightMirror.ts: its functions take a position and a normal and know nothing of vertices, so they ARE the per-fragment mirror too.
 * tests/verify-acgl2-pixel-light.ts pins every function here against the shipped GLSL text, evaluated numerically.
 */
export type Vec3 = [number, number, number];

export interface LightFrame {
  ambient: ArrayLike<number>;
  sunColor: ArrayLike<number>;
  /** Unit vector from the surface toward the sun. */
  sunDir: ArrayLike<number>;
  /** Frame.look.x: the hemisphere tint is on. */
  hemi: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function normalize(v: ArrayLike<number>): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** `hemiTint` (common.ts GLSL_BLOCKS). */
export function hemiTint(n: ArrayLike<number>, on: boolean): Vec3 {
  if (!on) return [1, 1, 1];
  const t = clamp(n[1] * 0.5 + 0.5, 0, 1);
  const g = [0.80, 0.68, 0.55], s = [1.02, 1.08, 1.28];
  return [g[0] + (s[0] - g[0]) * t, g[1] + (s[1] - g[1]) * t, g[2] + (s[2] - g[2]) * t];
}

/** The ambient and sun terms of one surface at unit normal `n` (not clamped, not shadowed): `pxAmbient` and `pxSun`. */
export function lightTerms(f: LightFrame, n: ArrayLike<number>, ambientScale: number, diffuse: number): { ambient: Vec3; sun: Vec3 } {
  const h = hemiTint(n, f.hemi);
  const nl = clamp(dot(n, f.sunDir), 0, 1);
  return {
    ambient: [f.ambient[0] * ambientScale * h[0], f.ambient[1] * ambientScale * h[1], f.ambient[2] * ambientScale * h[2]],
    sun: [f.sunColor[0] * nl * diffuse, f.sunColor[1] * nl * diffuse, f.sunColor[2] * nl * diffuse],
  };
}

/** The per-VERTEX light: `vertexLightD(n, diffuse)` with the ceiling `ceilMax` (the land / mesh `hdr` form; 1 for retail). `n` is the vertex's unit normal. */
export function vertexLightMirror(f: LightFrame, n: ArrayLike<number>, ambientScale: number, diffuse: number, ceilMax: number): Vec3 {
  const t = lightTerms(f, n, ambientScale, diffuse);
  return [0, 1, 2].map((k) => clamp(t.ambient[k] + t.sun[k], 0, ceilMax)) as Vec3;
}

/**
 * The per-FRAGMENT light before the shadow: the interpolated, UNNORMALISED normal `nInterp` is normalised first (what `normalize(v_nrm)` does), then the same sum and the same clamp.
 * At a vertex (`nInterp` = the vertex's unit normal) it equals `vertexLightMirror` exactly.
 */
export function fragmentLightMirror(f: LightFrame, nInterp: ArrayLike<number>, ambientScale: number, diffuse: number, ceilMax: number): Vec3 {
  return vertexLightMirror(f, normalize(nInterp), ambientScale, diffuse, ceilMax);
}

/** The sun's share the shadow scales: `pxSun` / `sunShareD`. */
export function sunShareMirror(f: LightFrame, n: ArrayLike<number>, diffuse: number): Vec3 {
  return lightTerms(f, n, 1, diffuse).sun;
}

/** `shadowCoord` / `pxShadowCoord`: the shadow map coordinate of the position `rel` moved `offset` metres along the normal facing the sun. `mat` is column-major (u_shMat). */
export function shadowCoordMirror(mat: ArrayLike<number>, shSun: ArrayLike<number>, offset: number, rel: ArrayLike<number>, n: ArrayLike<number>): Vec3 {
  const s = dot(n, shSun) >= 0 ? 1 : -1;
  const p = [rel[0] + s * n[0] * offset, rel[1] + s * n[1] * offset, rel[2] + s * n[2] * offset];
  return [0, 1, 2].map((r) => mat[r] * p[0] + mat[4 + r] * p[1] + mat[8 + r] * p[2] + mat[12 + r]) as Vec3;
}

/** `shadedLight` / `pxShadowed` with the map's compare tap `lit(c)` (1 = lit): `max(light - share * (1 - f), 0)`; the light untouched when off or when the coordinate is outside the map. */
export function shadowedMirror(light: Vec3, share: Vec3, coord: Vec3, a: { on: boolean; strength: number; bias: number }, lit: (c: Vec3) => number): Vec3 {
  if (!a.on) return light;
  const c: Vec3 = [coord[0], coord[1], coord[2] - a.bias];
  if (c.some((v) => v < 0 || v > 1)) return light;
  const f = 1 + (lit(c) - 1) * a.strength;
  return light.map((v, k) => Math.max(v - share[k] * (1 - f), 0)) as Vec3;
}
