/**
 * The three god rays fragments with the live strength knobs (gain, sky share, reach) undone: the text from before them, for the pins that hold the shipped frame to it
 * (tests/verify-acgl2-god-rays.ts). Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * The edit: the radial window, the per-tap decay and the sky share became uniforms, and the mask and composite arithmetic moved into the helpers `dwGrMask` and `dwGrAdd`. Undone by guarded
 * replacements (each must match exactly once, so any OTHER change to the source still fails the caller's comparison).
 */
import { expect } from 'vitest';
import { GODRAYS_SKY_DEPTH } from '../../packages/acgl2/src/shaders/godRays.ts';

const once = (src: string, piece: string, instead: string): string => {
  expect(src.split(piece).length - 1, `exactly one '${piece}'`).toBe(1);
  return src.split(piece).join(instead);
};

export const preGodRaysKnobs = {
  mask(fragment: string): string {
    let f = once(fragment, 'uniform float u_window;\n', '');
    f = once(f, `float dwGrMask( float sky, float d ) {
  float w = 1.0 - clamp( d / u_window, 0.0, 1.0 );
  return sky * w * w;
}
`, 'const float WINDOW = 0.900;\n');
    return once(f, '  o_color = vec4( dwGrMask( sky, d ), 0.0, 0.0, 1.0 );', '  float w = 1.0 - clamp( d / WINDOW, 0.0, 1.0 );\n  o_color = vec4( sky * w * w, 0.0, 0.0, 1.0 );');
  },
  blur(fragment: string): string {
    let f = once(fragment, 'uniform float u_decay;\n', '');
    f = once(f, 'const float DENSITY', 'const float DECAY = 0.950;\nconst float DENSITY');
    return once(f, 'wt *= u_decay;', 'wt *= DECAY;');
  },
  composite(fragment: string): string {
    // The later edit (2026-12-31): the sky share follows the scene alpha (coverage), not the depth, in the helper `dwGrPixel`. Undone first, back to the depth test and the alpha passed through.
    let f = once(fragment, `vec4 dwGrPixel( vec4 s, float r ) {
  float sky = 1.0 - clamp( s.a, 0.0, 1.0 );
  return vec4( dwGrAdd( s.rgb, r, sky ), 1.0 ); // the coverage is spent: the canvas stays opaque
}
`, '');
    f = once(f, '  o_color = dwGrPixel( s, r );', '  float sky = step( SKY_DEPTH, texelFetch( u_depth, p, 0 ).r );\n  o_color = vec4( dwGrAdd( s.rgb, r, sky ), s.a );');
    f = once(f, 'uniform sampler2D u_rays;', 'uniform sampler2D u_depth;\nuniform sampler2D u_rays;');
    f = once(f, 'out vec4 o_color;\n', `out vec4 o_color;\nconst float SKY_DEPTH = ${GODRAYS_SKY_DEPTH};\n`);
    f = once(f, 'uniform float u_skyShare;\n', '');
    f = once(f, `vec3 dwGrAdd( vec3 base, float r, float sky ) {
  return base + u_tint * ( r * mix( 1.0, u_skyShare, sky ) );
}
`, 'const float SKY_SHARE = 0.300;\n');
    return once(f, 'vec4( dwGrAdd( s.rgb, r, sky ), s.a )', 'vec4( s.rgb + u_tint * ( r * mix( 1.0, SKY_SHARE, sky ) ), s.a )');
  },
};
