/**
 * JS mirror of the Ultra linear-light colour path (shaders/linearLight.ts), in the same operations and order as the GLSL, so a test (tests/verify-acgl2-linear-light.ts) and the GL smoke
 * (tools/acgl2-gl-smoke.ts) can compare the program's output with it. The GLSL is not executed by vitest: the smoke reads real pixels back against these functions.
 *
 * All "display" values are gamma-space 0..1 (retail's domain); "linear" values are linear light and may exceed 1.
 */
export type V3 = readonly [number, number, number];

/** `acSRGBToLinear` (shaders/common.ts): the sRGB decode, continued above 1 by the power branch. */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** `acLinearToSRGB` (GLSL_LINEAR_ENCODE): the sRGB encode, continued above 1; a negative input is clamped to 0 the way the GLSL's `max` does. */
export function linearToSrgb(c: number): number {
  const v = Math.max(c, 0);
  return v < 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * `retailColorCeil` of GLSL_COLOR_PATH_LINEAR for one pixel. `texel` is the LINEAR texel (what the SRGB8_ALPHA8 sampler returns), `light` retail's display-domain light, `fogColor` the display-domain
 * fog colour (after the haze tint), `fog` the 0..1 fog factor, `lightMax` the light ceiling (Frame.look.y). `encode` is `u_fogParams.z > 0.5` (a display target).
 */
export function linearLitColor(texel: V3, light: V3, emissive: number, fog: number, fogColor: V3, additive: boolean, lightMax: number, encode: boolean): [number, number, number] {
  const cl = emissive > 0.001 ? 1 : lightMax;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let c = texel[i] * srgbToLinear(clamp(light[i] + emissive, 0, cl));
    if (!additive && fog > 0) c = c * (1 - fog) + srgbToLinear(fogColor[i]) * fog;
    out[i] = encode ? linearToSrgb(c) : c;
  }
  return out;
}

/** `retailColorDetailCeil` of GLSL_DETAIL_FRAGMENT_LINEAR for one pixel: the modulate factor formed in the display domain, decoded, scaling the linear destination. `d` is the (gamma) detail texel. */
export function linearDetailColor(texel: V3, light: V3, emissive: number, fog: number, fogColor: V3, d: readonly [number, number, number, number], alphaRef: number, pass: number, lightMax: number, encode: boolean): [number, number, number] {
  const cl = emissive > 0.001 ? 1 : lightMax;
  const passes = (pass !== 1 && pass !== 3) || d[3] >= alphaRef;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const l = clamp(light[i] + emissive, 0, cl);
    let dst = texel[i] * srgbToLinear(l);
    let src = clamp(d[i] * l, 0, cl);
    if (fog > 0) { dst = dst * (1 - fog) + srgbToLinear(fogColor[i]) * fog; src = src * (1 - fog) + fogColor[i] * fog; }
    const fac = passes ? src + (1 - d[3]) : 1;
    const c = Math.min(dst * srgbToLinear(fac), srgbToLinear(cl));
    out[i] = encode ? linearToSrgb(c) : c;
  }
  return out;
}
