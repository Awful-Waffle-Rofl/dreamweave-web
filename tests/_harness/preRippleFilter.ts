/**
 * A level 2 water fragment (the `landWater2` program, and its grade twin) with the ripple footprint filter (the distant water shimmer fix) undone, for the tests that pin the water text to its value from before it
 * (tests/verify-acgl2-vivid-grade.ts). Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * The edits, each undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. `dwWaRipple` takes the pixel's footprint and answers the normal and the unresolved slope variance; `dwWaRippleKeep` and `dwWaRippleFar` are its helpers;
 *   2. `dwWaGlints` takes the spread of the reflected ray;
 *   3. `dwWaFacet` and `dwWaFacetMean` average the reflection over the unresolved slopes, and `retailColorWater2` calls them;
 *   4. `retailColorWater2` takes the footprint, and the land program passes it.
 * A fragment without the ripples (level 1 water, every other program) is returned as it is.
 */
import { expect } from 'vitest';
import { GLSL_WA_FACET, GLSL_WA_FACET_MEAN, GLSL_WA_GLINTS, GLSL_WA_RIPPLE, GLSL_WA_RIPPLE_FAR, GLSL_WA_RIPPLE_KEEP } from '../../packages/acgl2/src/shaders/water.js';

/** The ripple as it was before the filter: one normal, whatever the pixel covers. The behaviour tests use it as the unfiltered control. */
export const OLD_RIPPLE = `vec3 dwWaRipple( vec2 np, float dist ) {
  vec3 a = dwWaNoised( np * 384.0 + u_waRip.xy, 384.0 );
  vec3 b = dwWaNoised( np * 768.0 + u_waRip.zw, 768.0 );
  vec2 g = a.yz * ( 384.0 / DW_WA_PERIOD ) + b.yz * ( 384.0 / DW_WA_PERIOD );
  float amp = 0.15 * ( 1.0 - smoothstep( 80.0, 500.0, dist ) );
  return normalize( vec3( - g.x * amp, 1.0, - g.y * amp ) );
}`;
/** The glints as they were: no spread. */
export const OLD_GLINTS = `vec3 dwWaGlints( vec3 r, vec3 sunDir, vec3 sunCol, vec4 m0, vec4 m1 ) {
  return pow( max( dot( r, sunDir ), 0.0 ), 200.0 ) * sunCol
    + ( pow( max( dot( r, m0.xyz ), 0.0 ), 60.0 ) * m0.w + pow( max( dot( r, m1.xyz ), 0.0 ), 60.0 ) * m1.w );
}`;

export const preRippleFilter = (fragment: string): string => {
  if (!fragment.includes('dwWaRipple')) { expect(fragment, 'a fragment without the ripples has no facet mean either').not.toContain('dwWaFacet'); return fragment; }
  const cut = (src: string, piece: string, by: string): string => {
    expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1);
    return src.split(piece).join(by);
  };
  let f = fragment;
  f = cut(f, `${GLSL_WA_RIPPLE_KEEP}\n`, '');
  f = cut(f, `${GLSL_WA_RIPPLE_FAR}\n`, '');
  f = cut(f, GLSL_WA_RIPPLE, OLD_RIPPLE);
  f = cut(f, GLSL_WA_GLINTS, OLD_GLINTS);
  f = cut(f, `${GLSL_WA_FACET}\n`, '');
  f = cut(f, `${GLSL_WA_FACET_MEAN}\n`, '');
  f = cut(f, ' fp = metres of water the pixel covers along its long axis.', '');
  f = cut(f, 'bool fine, float fp )', 'bool fine )');
  f = cut(f, '  vec4 rp = dwWaRipple( np, distC, fp );\n  vec3 N = rp.xyz;\n', '  vec3 N = dwWaRipple( np, distC );\n');
  f = cut(f, `  if ( rp.w > 0.0 ) { // slopes the pixel cannot show: average the reflection over them
    vec4 m = dwWaFacetMean( vec4( refl * fr, fr ), N, V, rp.w, night, skyOn );
    fr = m.a;
    refl = m.rgb / max( fr, 0.0001 );
  }
  vec3 glint = dwWaGlints( r, u_waSun.xyz, u_waSunCol.rgb, u_waMoon0, u_waMoon1, 4.0 * rp.w );
  vec3 c = dwWaShadeComposite( lit, weight, refl, glint, fr, night, skyOn, u_look.y );
`, '  vec3 c = dwWaShadeComposite( lit, weight, refl, dwWaGlints( r, u_waSun.xyz, u_waSunCol.rgb, u_waMoon0, u_waMoon1 ), fr, night, skyOn, u_look.y );\n');
  f = cut(f, 'v_side == 8, max(length(dpx), length(dpy)) * cs)', 'v_side == 8)');
  return f;
};
