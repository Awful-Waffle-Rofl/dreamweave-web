/**
 * Soft glow edges: the fade a translucent, additive or particle fragment takes where it sinks into the opaque world.
 *
 * A camera-facing glow quad (a particle sprite, an additive dat mesh, the player ring's decal) is a flat polygon. Where it crosses terrain or a wall the depth test cuts it on the straight line
 * of the intersection, and the glow stops on a hard edge. The standard answer is the "soft particle": fade the fragment by how far the opaque surface behind it is,
 *
 *     fade = smooth(clamp((sceneViewDepth - fragmentViewDepth) / fadeMetres, 0, 1)),  smooth(t) = t * t * (3 - 2 * t)
 *
 * so the glow thins out over the last `fadeMetres` in front of the surface instead of stopping on it. The scene depth comes from a single-sample snapshot of the opaque depth buffer
 * (`draw/SoftDepth.ts`), taken after the opaque world and before the alpha list. A fragment in front of open air (or the sky: depth 1 reads as the far plane) is far from any surface and
 * is not faded at all.
 *
 * View depth, not stored depth: the stored value is hyperbolic in the view distance, so a metre means very different amounts of it near and far. The scene's view depth is recovered from the
 * projection's two constants (`softProjConstants`, from `FrameInput.proj`): with stored depth d in [0, 1], z_ndc = 2 d - 1 and z_ndc = -P10 + P14 / viewDepth, so
 * viewDepth = P14 / (2 d - 1 + P10). The fragment's own view depth is 1 / gl_FragCoord.w (w_clip is the view depth for a perspective projection).
 *
 * VARIANTS, NOT BASE TEXT: the base programs (mesh, cell, particle, marker, and their gl_DrawID / sway forms) carry none of this. `softProgramSources` derives a `...Soft` twin of each from the base source
 * (`softFragment`: the base `main` renamed, a new `main` appended that calls it and then `softGlow`), compiled into a ProgramSet of its own only while the `softGlow` effect is on (Acgl2.softProgramsReady,
 * the V4 fade / V5 sway pattern). With the effect off every program is the text it was before the effect existed, so Classic pays nothing.
 *
 * COPLANAR EXEMPTION: a glow that LIES on a surface (a ground glow, a rune circle, a lifestone pool, a wall light card) has a gap of about zero everywhere and the plain fade would erase it. What tells it
 * from a billboard that CROSSES a surface is the gradient of the gap: parallel surfaces have the same depth gradient, so the gap is constant over the screen (gradient about 0); a crossing surface's gap
 * changes. `softCrossing` turns the gap's screen gradient (view metres per pixel, in units of the pixel's size at that distance) into 0 (coplanar: no fade) .. 1 (crossing: the full fade).
 *
 * Three modes, picked per PIPELINE (`ExecPipeline.soft`, a uniform the executor sets): 0 off; 1 fade the output ALPHA (SRC_ALPHA blends); 2 fade the output COLOUR (the ONE / ONE additive
 * blend, which ignores alpha). Whole-frame state rides one vec4 (`u_softP`), written by `SoftDepth.armProgram` only while a snapshot is live: x, y = the projection constants,
 * z = 1 / fadeMetres (0 = off), w = the size of a pixel in radians (the coplanar test).
 */
import type { ProgramName, ProgramSource } from './index.js';

/**
 * Ground decal window, over `gap` = the surface's view depth minus the decal fragment's (view metres): none while the surface is DECAL_BEHIND or more in front of the decal, rising to full at 0 (the decal on the surface)
 * and staying full while the decal is up to DECAL_NEAR0 above the surface; then falling to none at DECAL_NEAR1 (a decal floating over a drop).
 */
export const DECAL_BEHIND = 0.2;
export const DECAL_NEAR0 = 0.5;
export const DECAL_NEAR1 = 1.2;

/** The fade distance in metres: wide enough to turn the cut into a gradient, narrow enough that a glow does not read as thinner. */
export const SOFT_FADE_M = 0.6;

/** The pure GLSL functions (no uniforms), one string each so a test can run the shipped text numerically (tests/_harness/glslEval.ts evaluates one function at a time). */
export const GLSL_SOFT_SCENE_DEPTH = `float softSceneDepth( float d, float pa, float pb ) {
  return pb / ( d * 2.0 - 1.0 + pa );
}
`;
// The smooth step is written out (t * t * (3 - 2 t)) rather than called: retail's colour path pins that no scene program carries a `smoothstep` (that was three's fog), and this is not fog.
export const GLSL_SOFT_FADE = `float softFade( float sceneDepth, float fragDepth, float invFade ) {
  float t = clamp( ( sceneDepth - fragDepth ) * invFade, 0.0, 1.0 );
  return t * t * ( 3.0 - 2.0 * t );
}
`;
export const GLSL_SOFT_DECAL = `float softDecal( float sceneDepth, float fragDepth ) {
  float gap = sceneDepth - fragDepth;
  float a = clamp( ( gap + ${DECAL_BEHIND.toFixed(1)} ) / ${DECAL_BEHIND.toFixed(1)}, 0.0, 1.0 );
  float b = clamp( ( gap - ${DECAL_NEAR0.toFixed(1)} ) / ${(DECAL_NEAR1 - DECAL_NEAR0).toFixed(1)}, 0.0, 1.0 );
  return a * a * ( 3.0 - 2.0 * a ) * ( 1.0 - b * b * ( 3.0 - 2.0 * b ) );
}
`;
/** 0 where the gap is constant over the screen (the glow lies on the surface), 1 where it changes (the glow crosses it): `gapGrad` = length of the screen gradient of (scene - fragment) view depth, in metres per pixel; `pixelAngle` = the size of a pixel in radians. */
export const CROSS_LO = 0.15;
export const CROSS_HI = 0.4;
export const GLSL_SOFT_CROSSING = `float softCrossing( float gapGrad, float fragDepth, float pixelAngle ) {
  float dd = gapGrad / max( fragDepth * pixelAngle, 0.000001 );
  return clamp( ( dd - ${CROSS_LO.toFixed(2)} ) / ${(CROSS_HI - CROSS_LO).toFixed(2)}, 0.0, 1.0 );
}
`;
export const GLSL_SOFT_FUNCS = GLSL_SOFT_SCENE_DEPTH + GLSL_SOFT_FADE + GLSL_SOFT_DECAL + GLSL_SOFT_CROSSING;

/** The fragment-stage piece of a soft variant: the snapshot sampler, the per-pipeline mode, the per-frame vector (x, y = projection constants, z = 1 / fade metres, w = a pixel's size in radians), and `softGlow`. */
export const GLSL_SOFT = `${GLSL_SOFT_FUNCS}uniform sampler2D u_softDepth;
uniform vec4 u_softP;
uniform int u_softMode;
vec4 softGlow( vec4 c ) {
  if ( u_softMode == 0 || u_softP.z <= 0.0 ) return c;
  float scene = softSceneDepth( texelFetch( u_softDepth, ivec2( gl_FragCoord.xy ), 0 ).r, u_softP.x, u_softP.y );
  float frag = 1.0 / gl_FragCoord.w;
  if ( u_softMode == 3 ) return vec4( c.rgb, c.a * softDecal( scene, frag ) );
  float gap = scene - frag;
  float crossing = softCrossing( length( vec2( dFdx( gap ), dFdy( gap ) ) ), frag, u_softP.w );
  float f = mix( 1.0, softFade( scene, frag, u_softP.z ), crossing );
  return u_softMode == 1 ? vec4( c.rgb, c.a * f ) : vec4( c.rgb * f, c.a );
}
`;

/** The programs that get a soft variant, by base name (the variant is `${name}Soft`). */
export const SOFT_BASES: readonly string[] = ['mesh', 'meshMulti', 'meshSway', 'meshMultiSway', 'cell', 'cellMulti', 'particle', 'marker'];

/** The soft variant's fragment: `fragment` with its `main` renamed and a `main` appended that calls it and then `softGlow` on the colour it wrote. Throws when the source has no single `void main()`. */
export function softFragment(fragment: string): string {
  const at = fragment.indexOf('void main()');
  if (at < 0 || fragment.indexOf('void main()', at + 1) >= 0) throw new Error('softFragment: the fragment has no single void main()');
  return `${fragment.slice(0, at)}void acSoftBase()${fragment.slice(at + 'void main()'.length)}${GLSL_SOFT}void main() {
  acSoftBase();
  o_color = softGlow( o_color );
}
`;
}

/** The soft twins of the sources whose names are in SOFT_BASES (other sources are skipped); the vertex shader is the base's, unchanged. */
export function softProgramSources(sources: ReadonlyArray<{ name: string; vertex: string; fragment: string }>): ProgramSource[] {
  const out: ProgramSource[] = [];
  for (const s of sources) if (SOFT_BASES.includes(s.name)) out.push({ name: `${s.name}Soft` as ProgramName, vertex: s.vertex, fragment: softFragment(s.fragment) });
  return out;
}

/** Stored depth (0..1) to view depth, the same arithmetic as `softSceneDepth`. */
export function softSceneDepth(d: number, pa: number, pb: number): number { return pb / (d * 2 - 1 + pa); }

/** The coplanar exemption, the same arithmetic as `softCrossing`. */
export function softCrossing(gapGrad: number, fragDepth: number, pixelAngle: number): number {
  const dd = gapGrad / Math.max(fragDepth * pixelAngle, 0.000001);
  return Math.min(1, Math.max(0, (dd - CROSS_LO) / (CROSS_HI - CROSS_LO)));
}

/** The fade of a fragment `fragDepth` (view metres) in front of a scene surface at `sceneDepth`, the same arithmetic as `softFade`. */
export function softFade(sceneDepth: number, fragDepth: number, invFade: number): number {
  const t = Math.min(1, Math.max(0, (sceneDepth - fragDepth) * invFade));
  return t * t * (3 - 2 * t);
}

/** The decal window, the same arithmetic as `softDecal`: `gap` = scene view depth minus the fragment's (negative = the surface is in front of the decal). */
export function softDecal(gap: number): number {
  const s = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  return s(-DECAL_BEHIND, 0, gap) * (1 - s(DECAL_NEAR0, DECAL_NEAR1, gap));
}

/**
 * The two projection constants `softSceneDepth` needs, written into `out[0], out[1]` from a column-major perspective matrix (`FrameInput.proj`): P[10] and P[14]. A matrix that is not a
 * perspective projection (P[11] is not -1 in either handedness) writes zeros and returns false: the caller keeps the fade off for the frame.
 */
export function softProjConstants(proj: ArrayLike<number>, out: Float32Array): boolean {
  // finite checks by arithmetic (x - x is 0 only for a finite x): a Number.isFinite call on a double is a call that may box it, and this runs every frame
  const w = proj[11];
  const p10 = proj[10], p14 = proj[14];
  if (!(Math.abs(Math.abs(w) - 1) < 1e-4) || !(p10 - p10 === 0) || !(p14 - p14 === 0) || p14 === 0) { out[0] = 0; out[1] = 0; return false; }
  // w = -1 is the usual GL perspective (w_clip = -z_eye): z_ndc = -P10 + P14 / d, so d = P14 / (z_ndc + P10). w = +1 (the view axis pointing the other way): z_ndc = P10 + P14 / d, so d = P14 / (z_ndc - P10).
  out[0] = w < 0 ? p10 : -p10; out[1] = p14;
  return true;
}
