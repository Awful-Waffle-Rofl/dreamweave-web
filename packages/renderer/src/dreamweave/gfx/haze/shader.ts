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
 * fragment's view ray turned into world space by `dwViewToWorld` (set per frame from the camera's matrixWorld) and
 * flattened to the horizon band (`HAZE_DIR_Y`), so a far hill takes the colour of the sky just above the horizon
 * behind it. The cube holds display-encoded bytes (probe.ts), the same space the fog mixes in (fog_fragment runs after
 * colorspace_fragment). With `dwHazeOn` 0 the mix returns `fogColor` exactly.
 *
 * `dwHazeProbe` (debug switch `hazeProbe`, gfx-ab) replaces the result with flat magenta, so a capture shows whether
 * this colour reaches the frame. index.ts raises it only while `dwHazeOn` is above 0 (the runtime path is live). At 0 the outer mix also returns its first argument exactly.
 *
 * No varying is added (13 of WebGL2's 15 are taken, smooth/index.ts): `vViewPosition` is already in the fragment stage
 * of every retail Lambert program (lights_lambert_pars_fragment, before main).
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
  readonly dwViewToWorld: THREE.IUniform<THREE.Matrix3>;
}

/** The fog colour define, verbatim from the brief plus the probe's outer mix. */
export const HAZE_FOG_COLOR_DEFINE =
  '#define DW_FOG_COLOR mix( mix( fogColor, textureLod( dwHazeCube, dwHazeDir(), 0.0 ).rgb, dwHazeK * dwHazeOn ), vec3( 1.0, 0.0, 1.0 ), dwHazeProbe )';

export const HAZE_FRAGMENT_PARS = `uniform samplerCube dwHazeCube;
uniform float dwHazeK;
uniform float dwHazeOn;
uniform float dwHazeProbe;
uniform mat3 dwViewToWorld;
vec3 dwHazeDir() {
	vec3 dwHazeW = dwViewToWorld * normalize( - vViewPosition );
	return normalize( vec3( dwHazeW.x, ${HAZE_DIR_Y.toFixed(2)}, dwHazeW.z ) );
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
    dwViewToWorld: { value: new THREE.Matrix3() },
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
