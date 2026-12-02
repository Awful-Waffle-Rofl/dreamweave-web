/**
 * Enhanced Graphics far haze, colour (effect `haze`): the retail shader step that tints the fog toward the sky in the
 * view direction.
 *
 * RetailFog's fog_fragment chunk mixes toward `DW_FOG_COLOR`, which it defines as `fogColor` unless a program already
 * defined it. This step defines it first, in its `fragmentPars`: the registry splices every step's fragmentPars just
 * before `void main() {`, and three expands `#include <fog_fragment>` inside main (WebGLProgram resolveIncludes runs
 * after onBeforeCompile), so the step's `#define` always precedes the chunk's `#ifndef` (tests pin the expanded order).
 *
 * The colour is `mix( fogColor, sky, dwHazeK * dwHazeOn )`, where `sky` is the probe cube (probe.ts) sampled along the
 * fragment's view ray turned into world space by `transpose( mat3( viewMatrix ) )` and flattened to the horizon band (`HAZE_DIR_Y`), so a far hill takes the colour of the sky just above the horizon
 * behind it. The cube holds display-encoded bytes (probe.ts), the same space the fog mixes in (fog_fragment runs after
 * colorspace_fragment). With `dwHazeOn` 0 the mix returns `fogColor` exactly.
 *
 * Luminance guard (2026-12-02): the mixed colour may change hue but never gets brighter than `HAZE_LUMA_CAP` times the
 * fogColor's luminance (Rec. 709 weights on the display-encoded values the fog mixes in); a brighter result is scaled down to
 * that luminance. The probe itself no longer draws point sprites (probe.ts), which was the bright source; this guard stays so
 * any other bright probe texel (a moon, a sun disc at the horizon) cannot light the far terrain above its own fog. The
 * frame-side horizon luminance was not measurable from the shader, so the controller's fixed rule applies. With `dwHazeOn`
 * 0 the mix is fogColor, whose luminance is under its own cap, so it still returns fogColor exactly.
 *
 * `dwHazeProbe` (debug switch `hazeProbe`, gfx-ab) replaces the result with flat magenta, so a capture shows whether
 * this colour reaches the frame. index.ts raises it only while `dwHazeOn` is above 0 (the runtime path is live). At 0 the outer mix also returns its first argument exactly.
 *
 * No varying is added (13 of WebGL2's 15 are taken, smooth/index.ts): `vViewPosition` is already in the fragment stage
 * of every retail Lambert program (lights_lambert_pars_fragment, before main), and `viewMatrix` is declared in three's
 * fragment prefix for every non-raw program (three r186 WebGLProgram.js, `uniform mat4 viewMatrix;`), set per program
 * use from the rendering camera's matrixWorldInverse (WebGLRenderer.js setProgram). No camera uniform is kept here: a
 * per-frame copy of the main camera's rotation was wrong inside the water mirror's pass, whose camera is reflected.
 */
import * as THREE from 'three';
import type { GfxStepKind, RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';

export const HAZE_STEP_ID = 'haze';
/** The outdoor kinds: the landscape and the objects on it (cells keep retail fog). */
export const HAZE_KINDS: readonly GfxStepKind[] = ['landscape', 'object'];
/** The lookup direction's world Y after flattening: the horizon band, a few degrees up. */
export const HAZE_DIR_Y = 0.05;
/** How far the fog colour moves toward the sky (my call, tune by eye). */
export const HAZE_K = 0.6;

export interface HazeUniforms {
  readonly dwHazeCube: THREE.IUniform<THREE.Texture | null>;
  readonly dwHazeK: THREE.IUniform<number>;
  readonly dwHazeOn: THREE.IUniform<number>;
  readonly dwHazeProbe: THREE.IUniform<number>;
}

/** The haze colour may not raise the fog colour's luminance above this multiple of it (controller rule, 2026-12-02). */
export const HAZE_LUMA_CAP = 1.15;
/** Rec. 709 luma weights. */
export const HAZE_LUMA_W: readonly [number, number, number] = [0.2126, 0.7152, 0.0722];

/** The fog colour define: the brief's mix toward the cube, through the luminance guard, inside the probe's outer mix. */
export const HAZE_FOG_COLOR_DEFINE =
  '#define DW_FOG_COLOR mix( dwHazeCap( fogColor, mix( fogColor, textureLod( dwHazeCube, dwHazeDir(), 0.0 ).rgb, dwHazeK * dwHazeOn ) ), vec3( 1.0, 0.0, 1.0 ), dwHazeProbe )';

const lumaGlsl = `vec3( ${HAZE_LUMA_W.map((w) => w.toFixed(4)).join(', ')} )`;

/**
 * JS mirror of the GLSL (keep in step; the tests exercise this one): `mix(fog, sky, k * on)`, scaled down to at most
 * HAZE_LUMA_CAP x the fog colour's luminance. Colours are display-encoded, 0..1.
 */
export function hazeFogColour(fog: readonly number[], sky: readonly number[], k: number, on: number): [number, number, number] {
  const a = k * on;
  const m: [number, number, number] = [0, 1, 2].map((i) => fog[i] + (sky[i] - fog[i]) * a) as [number, number, number];
  return hazeCap(fog, m);
}

/**
 * JS mirror of dwHazeDir (keep in step): the world lookup direction for a fragment whose three `vViewPosition` (the NEGATED
 * view-space position, -mvPosition.xyz) is `vViewPosition`, seen by a camera whose view matrix (world to view, three's
 * `viewMatrix`) is `view`. The view matrix's rotation is orthonormal, so its
 * transpose turns view space back into world space. Because `viewMatrix` is the RENDERING camera's, the direction is right
 * for every pass that draws a haze program: the main view and the High water mirror's reflected camera alike.
 */
export function hazeLookupDir(view: THREE.Matrix4, vViewPosition: THREE.Vector3): THREE.Vector3 {
  const w = vViewPosition.clone().negate().normalize().applyMatrix3(new THREE.Matrix3().setFromMatrix4(view).transpose());
  return new THREE.Vector3(w.x, HAZE_DIR_Y, w.z).normalize();
}

/** JS mirror of dwHazeCap. */
export function hazeCap(fog: readonly number[], m: readonly number[]): [number, number, number] {
  const luma = (c: readonly number[]): number => c[0] * HAZE_LUMA_W[0] + c[1] * HAZE_LUMA_W[1] + c[2] * HAZE_LUMA_W[2];
  const cap = luma(fog) * HAZE_LUMA_CAP;
  const lm = luma(m);
  const s = lm > cap ? cap / lm : 1;
  return [m[0] * s, m[1] * s, m[2] * s];
}

export const HAZE_FRAGMENT_PARS = `uniform samplerCube dwHazeCube;
uniform float dwHazeK;
uniform float dwHazeOn;
uniform float dwHazeProbe;
vec3 dwHazeDir() {
	vec3 dwHazeW = transpose( mat3( viewMatrix ) ) * normalize( - vViewPosition );
	return normalize( vec3( dwHazeW.x, ${HAZE_DIR_Y.toFixed(2)}, dwHazeW.z ) );
}
vec3 dwHazeCap( vec3 dwHazeFog, vec3 dwHazeMixed ) {
	float dwHazeLumaCap = dot( dwHazeFog, ${lumaGlsl} ) * ${HAZE_LUMA_CAP.toFixed(2)};
	float dwHazeLuma = dot( dwHazeMixed, ${lumaGlsl} );
	return dwHazeLuma > dwHazeLumaCap ? dwHazeMixed * ( dwHazeLumaCap / dwHazeLuma ) : dwHazeMixed;
}
${HAZE_FOG_COLOR_DEFINE}
`;

/**
 * A haze step and fresh uniform objects. createHazeInstaller() makes one set per call; the shipped installHaze shares one
 * set (DEFAULT_PARTS, exported as HAZE_STEP) across every install it performs, so two installations attached at the same
 * time would share these uniforms. Tests that need isolation call createHazeInstaller() for their own set.
 */
export function createHazeStep(): { step: RetailShaderStep; uniforms: HazeUniforms } {
  const uniforms: HazeUniforms = {
    dwHazeCube: { value: null },
    dwHazeK: { value: HAZE_K },
    dwHazeOn: { value: 0 },
    dwHazeProbe: { value: 0 },
  };
  const step: RetailShaderStep = {
    id: HAZE_STEP_ID,
    order: STEP_ORDER.haze,
    kinds: HAZE_KINDS,
    compile: { effect: 'haze' },
    uniforms: uniforms as unknown as Readonly<Record<string, THREE.IUniform>>,
    fragmentPars: HAZE_FRAGMENT_PARS,
  };
  return { step, uniforms };
}
