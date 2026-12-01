/**
 * Enhanced Graphics Phase 4: the receiver step `shadows` (gfx-wave-c-plan.md 3.1, "Receiver").
 *
 * - Kinds `landscape` and `object` only: retail sums the sun only there, and the sun never reaches cells.
 * - `compile: { effect: 'shadows' }`: compiled only while the chosen preset has shadows (High), so Low and Medium
 *   programs stay Wave B's. `usesDirect`: the program carries the direct share, and this step only multiplies
 *   `dwShadow` (the scaffold then replaces the sun share with `dwDirL * dwShadow`). It touches nothing else.
 * - The cascade is chosen by view depth, blended over SH_BLEND_BAND_M before the split, and faded to fully lit
 *   over the last SH_FAR_FADE_FRACTION of the far cascade.
 * - Each map is read at the view position plus a normal offset toward the sun (`dwPN`, flipped to face the sun:
 *   a double-sided surface is lit from either side), with four hardware-compare taps (2x2 PCF each).
 * - `dwShOn` is 1 only inside an Enhanced frame whose maps were drawn; the portal-space renderer reads 0.
 */
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';
import { SH_FAR_FADE_FRACTION, SH_PCF_OFFSET_TEXELS } from './constants.js';
import type { ShadowUniforms } from './pass.js';

const f = (n: number): string => (Number.isInteger(n) ? `${n}.0` : String(n));

export const SHADOWS_FRAGMENT_PARS = `uniform float dwShOn;
uniform float dwShStrength;
uniform mat4 dwShMat[ 2 ];
uniform vec3 dwShSunView;
uniform vec2 dwShOffset;
uniform vec2 dwShBias;
uniform vec2 dwShTexel;
uniform vec3 dwShSplit;
uniform sampler2DShadow dwShMap0;
uniform sampler2DShadow dwShMap1;
float dwShPcf( sampler2DShadow m, vec3 c, float t ) {
	float o = t * ${f(SH_PCF_OFFSET_TEXELS)};
	return 0.25 * ( texture( m, vec3( c.xy + vec2( - o, - o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, - o ), c.z ) )
		+ texture( m, vec3( c.xy + vec2( - o, o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, o ), c.z ) ) );
}
bool dwShInside( vec3 c ) {
	return all( greaterThanEqual( c, vec3( 0.0 ) ) ) && all( lessThanEqual( c, vec3( 1.0 ) ) );
}
float dwShNear( vec3 p, vec3 n ) {
	vec3 c = ( dwShMat[ 0 ] * vec4( p + n * dwShOffset.x, 1.0 ) ).xyz;
	c.z -= dwShBias.x;
	return dwShInside( c ) ? dwShPcf( dwShMap0, c, dwShTexel.x ) : 1.0;
}
float dwShFar( vec3 p, vec3 n ) {
	vec3 c = ( dwShMat[ 1 ] * vec4( p + n * dwShOffset.y, 1.0 ) ).xyz;
	c.z -= dwShBias.y;
	return dwShInside( c ) ? dwShPcf( dwShMap1, c, dwShTexel.y ) : 1.0;
}
`;

export const SHADOWS_FRAGMENT_LIGHT = `		if ( dwShOn > 0.5 ) {
			vec3 dwShP = - vViewPosition;
			float dwShD = vViewPosition.z;
			vec3 dwShN = dot( dwPN, dwShSunView ) >= 0.0 ? dwPN : - dwPN;
			float dwShW = smoothstep( dwShSplit.x - dwShSplit.y, dwShSplit.x, dwShD );
			float dwShVis = 1.0;
			if ( dwShD < dwShSplit.z ) {
				float dwShA = dwShW < 1.0 ? dwShNear( dwShP, dwShN ) : 1.0;
				float dwShB = dwShW > 0.0 ? dwShFar( dwShP, dwShN ) : 1.0;
				dwShVis = mix( dwShA, dwShB, dwShW );
				dwShVis = mix( dwShVis, 1.0, smoothstep( dwShSplit.z * ${f(1 - SH_FAR_FADE_FRACTION)}, dwShSplit.z, dwShD ) );
			}
			dwShadow *= mix( 1.0, dwShVis, dwShStrength );
		}`;

/** The receiver step. `active` is this frame's gate (ShadowFrame.gate). */
export function createShadowsStep(uniforms: ShadowUniforms, active: (ctx: GfxFrameContext) => boolean): RetailShaderStep {
  return {
    id: 'shadows',
    order: STEP_ORDER.shadows,
    kinds: ['landscape', 'object'],
    compile: { effect: 'shadows' },
    usesDirect: true,
    uniforms: uniforms as unknown as RetailShaderStep['uniforms'],
    fragmentPars: SHADOWS_FRAGMENT_PARS,
    fragmentLight: SHADOWS_FRAGMENT_LIGHT,
    needsDirect: active,
  };
}
