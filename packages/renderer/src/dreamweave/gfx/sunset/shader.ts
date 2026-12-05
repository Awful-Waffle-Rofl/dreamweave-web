/**
 * The sunset fragment patch (effect `sunset`), applied on top of the retail sky material's own patch (RetailLighting 'sky'
 * and, when sky detail is on, its bicubic sampling; the sky patch stack composes them, skydetail/patchStack.ts).
 *
 * dome (the base sky box): ONE term after `#include <colorspace_fragment>`, in display space (the space fog mixes in right
 * after it, so the glow is mixed over the dimmed retail pixel, never under it). The view ray is the world direction of the
 * fragment (the camera matrix applied to the view-space position: the same idiom haze/shader.ts uses). From it:
 *  - h, the ray's height (sin of its elevation), the vertical falloff: the glow colour up to sin(H_GLOW), blending to the
 *    upper colour, gone by sin(H_TOP);
 *  - c, the cosine of the azimuth between the ray and the sun, the horizontal falloff: full within SIDE_INNER of the
 *    sun, a soft tail (SIDE_TAIL) out past SIDE_OUTER, plus the anti-sun belt (ANTI_HALF) opposite the sun.
 * The whole term sits behind `if ( dwSunsetS > 0.0 )`: with the effective strength S = 0 (noon, midnight, sealed, no arc,
 * Always Daylight, an environs override) the shader takes no branch and the pixel is the retail one exactly.
 *
 * disc (the retail sun quad, an additive Lambert): the same anchor, a multiply of the pixel by mix( 1, dwSunsetTint, S ) behind
 * the same branch. The tint's largest channel is 1 (model.ts), so the disc only darkens toward the sun's own colour.
 *
 * `dwSunsetProbe` (gfx-ab `fx:sunset-probe`) paints every fragment the branch shades flat magenta.
 *
 * Every look number is a tuning.ts constant spliced in as a float; the helper functions are plain GLSL (smoothstep, mix and
 * float arithmetic) so a test can run the shipped text through glslEval against the TS mirrors below.
 */
import {
  SUNSET_ANTI_HALF_DEG, SUNSET_H_GLOW_DEG, SUNSET_H_TOP_DEG, SUNSET_SIDE_INNER_DEG, SUNSET_SIDE_OUTER_DEG, SUNSET_SIDE_TAIL,
} from './tuning.js';

export const SUNSET_PATCH_MARK = 'uniform float dwSunsetS;';

const COLORSPACE = '#include <colorspace_fragment>';
const MAIN = 'void main() {';

/** dome: the glow over the base sky box; disc: the retail sun quad, tinted toward the setting sun's colour. */
export type SunsetPatchKind = 'dome' | 'disc';

const D2R = Math.PI / 180;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const mixf = (a: number, b: number, t: number): number => a + (b - a) * t;

/** A tuning number as a GLSL float literal (always with a decimal point). */
const f = (v: number): string => v.toFixed(9);

/** Sun-side weight at c, the cosine of the azimuth between the view ray and the sun. */
export function sunsetSide(c: number): number {
  return mixf(SUNSET_SIDE_TAIL, 1, smooth(Math.cos(SUNSET_SIDE_OUTER_DEG * D2R), Math.cos(SUNSET_SIDE_INNER_DEG * D2R), c));
}

/** Anti-sun belt weight at c (the cosine toward the sun; the belt is where c is near -1). */
export function sunsetAnti(c: number): number {
  return smooth(Math.cos(SUNSET_ANTI_HALF_DEG * D2R), 1, -c);
}

/** Low-sky weight at h, the ray's height (sin of its elevation): 1 at the horizon, 0 from sin(H_GLOW). */
export function sunsetLow(h: number): number {
  return 1 - smooth(0, Math.sin(SUNSET_H_GLOW_DEG * D2R), h);
}

/** Sky-height fade at h: 1 up to sin(H_GLOW), 0 from sin(H_TOP). */
export function sunsetHigh(h: number): number {
  return 1 - smooth(Math.sin(SUNSET_H_GLOW_DEG * D2R), Math.sin(SUNSET_H_TOP_DEG * D2R), h);
}

/**
 * The four helpers as GLSL functions named `<prefix>Side`, `<prefix>Anti`, `<prefix>Low` and `<prefix>High`, each
 * `float f( float x )` and each one `return` of smoothstep, mix and float arithmetic only (the glslEval subset).
 */
export function sunsetHelpersGlsl(prefix: string): string {
  const co = f(Math.cos(SUNSET_SIDE_OUTER_DEG * D2R));
  const ci = f(Math.cos(SUNSET_SIDE_INNER_DEG * D2R));
  const ca = f(Math.cos(SUNSET_ANTI_HALF_DEG * D2R));
  const sg = f(Math.sin(SUNSET_H_GLOW_DEG * D2R));
  const st = f(Math.sin(SUNSET_H_TOP_DEG * D2R));
  return `float ${prefix}Side( float x ) {
	return mix( ${f(SUNSET_SIDE_TAIL)}, 1.0, smoothstep( ${co}, ${ci}, x ) );
}
float ${prefix}Anti( float x ) {
	return smoothstep( ${ca}, 1.0, - x );
}
float ${prefix}Low( float x ) {
	return 1.0 - smoothstep( 0.0, ${sg}, x );
}
float ${prefix}High( float x ) {
	return 1.0 - smoothstep( ${sg}, ${st}, x );
}
`;
}

const PARS = `uniform float dwSunsetProbe;
uniform float dwSunsetSunMix;
uniform float dwSunsetBeltMix;
uniform vec3 dwSunsetAz;
uniform vec3 dwSunsetGlow;
uniform vec3 dwSunsetUpper;
uniform vec3 dwSunsetBelt;
`;

const DISC_PARS = `uniform float dwSunsetProbe;
uniform vec3 dwSunsetTint;
`;

/** The disc multiplies the retail pixel by a tint whose largest channel is 1 (it only darkens), weighted by S. */
const DISC_TERM = `${COLORSPACE}
	if ( dwSunsetS > 0.0 ) {
		gl_FragColor.rgb *= mix( vec3( 1.0 ), dwSunsetTint, dwSunsetS );
		if ( dwSunsetProbe > 0.5 ) gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 );
	}`;

const DOME_TERM = `${COLORSPACE}
	if ( dwSunsetS > 0.0 ) {
		vec3 dwSsRay = normalize( transpose( mat3( viewMatrix ) ) * normalize( - vViewPosition ) );
		float dwSsH = max( dwSsRay.y, 0.0 );
		vec3 dwSsFlat = vec3( dwSsRay.x, 0.0, dwSsRay.z );
		float dwSsLen = length( dwSsFlat );
		float dwSsC = dwSsLen > 1e-4 ? dot( dwSsFlat / dwSsLen, dwSunsetAz ) : 0.0;
		vec3 dwSsSun = mix( dwSunsetUpper, dwSunsetGlow, dwSunsetLow( dwSsH ) );
		vec3 dwSsCol = mix( gl_FragColor.rgb, dwSsSun, clamp( dwSunsetSunMix * dwSunsetSide( dwSsC ) * dwSunsetHigh( dwSsH ) * dwSunsetS, 0.0, 1.0 ) );
		gl_FragColor.rgb = mix( dwSsCol, dwSunsetBelt, clamp( dwSunsetBeltMix * dwSunsetAnti( dwSsC ) * dwSunsetLow( dwSsH ) * dwSunsetS, 0.0, 1.0 ) );
		if ( dwSunsetProbe > 0.5 ) gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 );
	}`;

/**
 * Patch a retail sky Lambert fragment shader (after RetailLighting's onBeforeCompile and any earlier layer). Idempotent by
 * its mark. Throws when an anchor is missing, so a three.js upgrade that moves them fails loudly instead of silently
 * drawing retail.
 */
export function patchSunsetFragment(fs: string, kind: SunsetPatchKind): string {
  if (fs.includes(SUNSET_PATCH_MARK)) return fs;
  if (kind !== 'dome' && kind !== 'disc') throw new Error(`sunset: no patch for kind ${String(kind)}`);
  if (!fs.includes(COLORSPACE)) throw new Error('sunset: no colorspace_fragment anchor');
  if (fs.indexOf(MAIN) < 0) throw new Error('sunset: no main()');
  const disc = kind === 'disc';
  const out = fs.replace(COLORSPACE, disc ? DISC_TERM : DOME_TERM);
  const at = out.indexOf(MAIN);
  const decl = disc ? DISC_PARS : `${PARS}${sunsetHelpersGlsl('dwSunset')}`;
  return `${out.slice(0, at)}${SUNSET_PATCH_MARK}\n${decl}${out.slice(at)}`;
}
