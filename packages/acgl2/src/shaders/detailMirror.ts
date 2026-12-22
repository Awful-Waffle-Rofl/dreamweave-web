/**
 * JS mirror of `retailColorDetail` (shaders/common.ts GLSL_DETAIL_FRAGMENT): one pixel of retail's second (detail) draw, in the same operations and
 * order, so a test or the GL smoke can compare the program's output against it. The GLSL is not executed by vitest; `tools/acgl2-gl-smoke.ts` reads real
 * pixels back against this function, and `tests/verify-acgl2-detail.ts` pins this function against the three.js path's own derivation of the same
 * equation (`retailDetailModulation`, DetailTexturing.ts) and against hand-derived values for the parts three does not model (fog, the alpha test).
 *
 * All colours are gamma-space 0..1; `d` is the detail texel (rgba, 0..1).
 *   l   = clamp(light + emissive)
 *   dst = texel * l, fogged toward the fog colour by `fog`
 *   src = clamp(d.rgb * l), fogged the same way
 *   out = clamp(src * dst + dst * (1 - d.a))        (SRCBLEND DESTCOLOR, DESTBLEND INVSRCALPHA)
 * `pass` 1 and 3 (alpha-tested subsets; 3 is the A2C clip variant): the detail draw keeps the base draw's alpha test (GREATEREQUAL `alphaRef`) with the DETAIL alpha as the tested value,
 * so a pixel whose detail alpha is below the reference keeps `dst` (no detail). The alpha pass (2) is never detailed (the caller does not call this).
 */
export type V3 = readonly [number, number, number];
export type V4 = readonly [number, number, number, number];

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

export function retailDetailColor(
  texel: V3, light: V3, emissive: number, fog: number, fogColor: V3, d: V4, alphaRef: number, pass: number,
): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0];
  const passes = (pass !== 1 && pass !== 3 && pass !== 4) || d[3] >= alphaRef; // 3 = the foliage A2C clip variant (shaders/common.ts PASS_CLIP_A2C), 4 = its smoothed twin (PASS_CLIP_A2C_SMOOTH): the same alpha-tested subset
  for (let c = 0; c < 3; c++) {
    const l = clamp01(light[c] + emissive);
    let dst = texel[c] * l;
    let src = clamp01(d[c] * l);
    dst = dst * (1 - fog) + fogColor[c] * fog;
    src = src * (1 - fog) + fogColor[c] * fog;
    out[c] = passes ? clamp01(src * dst + dst * (1 - d[3])) : dst;
  }
  return out;
}
