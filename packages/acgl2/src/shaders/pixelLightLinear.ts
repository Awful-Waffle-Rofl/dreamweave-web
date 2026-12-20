/**
 * The colour path of the program family with BOTH Ultra keys on (`pixelLight` + `linearLight`, F1a over U1). The fragment stage of land, mesh and cell already holds a LINEAR light factor here (the
 * decoded terms summed, shaders/pixelLight.ts "Both keys"), so these chunks are `GLSL_COLOR_PATH_LINEAR` / `GLSL_DETAIL_FRAGMENT_LINEAR` (shaders/linearLight.ts) with the one decode of the light sum
 * removed: the light multiplies the linear texel as it is. Everything else is the same text: the fog mixes in linear, the encode at the end serves a display-valued target, the retail detail
 * modulate forms its factor in the display domain (it needs `encode(light)` for that and nothing else).
 *
 * The emissive term and the ceiling were applied to the display-domain sum before the decode (`decode(clamp(light + emissive, 0, cap))`); here they are applied to the linear sum: `min(light + decode(emissive),
 * decode(cap))`. Each chunk begins with `PX_LINEAR_MARK`, which tells `linearLitFragment` to leave the fragment alone. Light, emissive and ceiling are colour-space statements about ONE surface; the surface's
 * texel and the fog colour are the same as under U1.
 */
import { GLSL_LINEAR_ENCODE } from './linearLight.js';
import { PX_LINEAR_MARK } from './pixelLight.js';

/** `GLSL_COLOR_PATH_LINEAR` with `light` already linear. */
export const GLSL_COLOR_PATH_PX_LINEAR = `${PX_LINEAR_MARK}${GLSL_LINEAR_ENCODE}vec3 retailColorCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, float lightMax) {
  vec3 capL = acSRGBToLinear( vec3( emissive > 0.001 ? 1.0 : lightMax ) );
  vec3 c = texel * min( max( light + acSRGBToLinear( vec3( emissive ) ), vec3( 0.0 ) ), capL );
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) c = mix( c, acSRGBToLinear( acFogColor() ), f ); // mix(c, X, 0.0) is c exactly: a fragment with no fog never samples the haze cube
  return u_fogParams.z > 0.5 ? acLinearToSRGB( c ) : c;
}
vec3 retailColor(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive) { return retailColorCeil(texel, light, emissive, vfog, additive, 1.0); }
`;

/** `GLSL_DETAIL_FRAGMENT_LINEAR` with `light` already linear: the modulate factor needs the display-domain light, `encode(light)`, formed once. */
export const GLSL_DETAIL_FRAGMENT_PX_LINEAR = `uniform sampler2D u_detail;
vec3 retailColorDetailCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass, float lightMax) {
  float cl = emissive > 0.001 ? 1.0 : lightMax;
  vec3 capL = acSRGBToLinear( vec3( cl ) );
  vec3 lL = min( max( light + acSRGBToLinear( vec3( emissive ) ), vec3( 0.0 ) ), capL );
  vec3 dst = texel * lL;
  vec3 l = acLinearToSRGB( lL );
  vec3 src = clamp( d.rgb * l, 0.0, cl );
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) {
    vec3 fogc = acFogColor();
    dst = mix( dst, acSRGBToLinear( fogc ), f );
    src = mix( src, fogc, f );
  }
  vec3 fac = ( ( pass != 1 && pass != 3 ) || d.a >= alphaRef ) ? src + vec3( 1.0 - d.a ) : vec3( 1.0 );
  vec3 c = min( dst * acSRGBToLinear( fac ), capL );
  return u_fogParams.z > 0.5 ? acLinearToSRGB( c ) : c;
}
vec3 retailColorDetail(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass) { return retailColorDetailCeil(texel, light, emissive, vfog, additive, d, alphaRef, pass, 1.0); }
`;
