/**
 * The cubic B-spline sampler GLSL the sky detail dome patch (skydetail/shader.ts) shares. The cloud-detail fragment patch that lived here (smooth sampling, noise erosion, forward
 * scatter) is gone: acgl2 draws the cloud layers with its own shader (packages/acgl2/src/shaders/sky.ts) from the `skyClouds` record. This file goes with the sky detail dome (C4-gd).
 */

/**
 * GLSL of a cubic B-spline sampler, `vec4 <name>( sampler2D tex, vec2 uv )`, built from four bilinear taps (the standard
 * GPU-Gems-2 trick). `texel` names a vec4 uniform (1 / w, 1 / h, w, h). The taps use explicit gradients from the
 * original uv (textureGrad), so the offsets never disturb the mip choice; `biased` keeps the retail acMipBias by
 * scaling those gradients by 2^bias. Used by the sky detail dome (skydetail/shader.ts).
 */
export function bicubicGlsl(name: string, texel: string, biased: boolean): string {
  return `vec4 ${name}( sampler2D tex, vec2 uv ) {
	vec2 gx = dFdx( uv ) * ${biased ? 'exp2( acMipBias )' : '1.0'};
	vec2 gy = dFdy( uv ) * ${biased ? 'exp2( acMipBias )' : '1.0'};
	vec2 st = uv * ${texel}.zw - 0.5;
	vec2 i = floor( st );
	vec2 f = st - i;
	vec2 f2 = f * f;
	vec2 f3 = f2 * f;
	vec2 w0 = ( -f3 + 3.0 * f2 - 3.0 * f + 1.0 ) / 6.0;
	vec2 w1 = ( 3.0 * f3 - 6.0 * f2 + 4.0 ) / 6.0;
	vec2 w2 = ( -3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0 ) / 6.0;
	vec2 w3 = f3 / 6.0;
	vec2 g0 = w0 + w1;
	vec2 g1 = w2 + w3;
	vec2 p0 = ( i - 0.5 + w1 / g0 ) * ${texel}.xy;
	vec2 p1 = ( i + 1.5 + w3 / g1 ) * ${texel}.xy;
	vec4 t00 = textureGrad( tex, vec2( p0.x, p0.y ), gx, gy );
	vec4 t10 = textureGrad( tex, vec2( p1.x, p0.y ), gx, gy );
	vec4 t01 = textureGrad( tex, vec2( p0.x, p1.y ), gx, gy );
	vec4 t11 = textureGrad( tex, vec2( p1.x, p1.y ), gx, gy );
	return g0.y * ( g0.x * t00 + g1.x * t10 ) + g1.y * ( g0.x * t01 + g1.x * t11 );
}
`;
}
