/**
 * Enhanced Graphics Phase 3: the per-frame light set and the shader step that applies it.
 *
 * Phase 3 never feeds three.js's light pool (and never touches DatLightBudget): it uploads its own small
 * array of the nearest Enhanced lights, so retail's cell-kind vertex loop never sees them and no retail
 * pool slot is taken (plan, option A).
 *
 * - `dwLPos[i]`: view-space position (xyz), w = 1 for a dynamic light (weapon), 0 for an outdoor static.
 * - `dwLCol[i]`: colour times intensity times this frame's gain (rgb), a = range in metres.
 * - `dwLCount`: how many entries are live (at most DW_L_MAX).
 *
 * The step's fragment code adds each live light per pixel, in the spike's form (EnhancedGraphics.ts
 * FRAG_LIGHT): a wrapped Lambert term times a squared linear falloff. In the cell kinds (envcell,
 * cellobject) it skips w < 0.5, so outdoor lamps never light an interior; weapons do light cells (a
 * torch-bearer in a dungeon glows).
 */
import * as THREE from 'three';
import { GLSL_IN_CELL } from '../../../models/RetailLighting.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';
import type { WorldLight } from './staticLights.js';

/** The most lights a frame uploads. */
export const DW_L_MAX = 8;
/** The point gain at night (spike `dwPointGain`). */
export const POINT_GAIN_NIGHT = 0.8;
/** How much of the night gain full daylight takes away (spike: gain * (1 - 0.85 * day)). */
export const DAYLIGHT_FADE = 0.85;
/** A light whose sphere edge is farther than this from the camera is never selected (m). */
export const MAX_EDGE_DISTANCE = 96;

/**
 * This frame's gain for every Enhanced light (spike, prepare): lamps and weapon glows read at night and
 * fade under daylight. `day` rises with the sun's elevation (smoothstep over y 0..0.45 of the unit vector
 * from the sun's target to the sun) times its intensity over 0.75 (at most 1). No sun: night.
 */
export function daylightGain(sun: THREE.DirectionalLight | null): number {
  if (!sun) return POINT_GAIN_NIGHT;
  const d = tmpSun.copy(sun.position).sub(sun.target.position);
  const len = d.length();
  const y = len > 1e-9 ? d.y / len : 0;
  const day = THREE.MathUtils.smoothstep(y, 0.0, 0.45) * Math.min(1, sun.intensity / 0.75);
  return POINT_GAIN_NIGHT * (1 - DAYLIGHT_FADE * day);
}
const tmpSun = new THREE.Vector3();

/**
 * The nearest `max` lights to `cam`, nearest first: ranked by the distance from the camera to the light's
 * sphere (0 inside it), ties by distance to the centre. Lights whose sphere is farther than
 * MAX_EDGE_DISTANCE are dropped. Writes into `out` (cleared) and returns it.
 */
export function selectLights(
  candidates: Iterable<WorldLight>, cam: { x: number; y: number; z: number }, max: number, out: WorldLight[] = [],
): WorldLight[] {
  out.length = 0;
  const keyed: Array<{ l: WorldLight; edge: number; d: number }> = [];
  for (const l of candidates) {
    if (!(l.range > 0)) continue;
    const d = Math.hypot(l.x - cam.x, l.y - cam.y, l.z - cam.z);
    const edge = Math.max(0, d - l.range);
    if (edge > MAX_EDGE_DISTANCE) continue;
    keyed.push({ l, edge, d });
  }
  keyed.sort((a, b) => a.edge - b.edge || a.d - b.d);
  for (let i = 0; i < keyed.length && i < max; i++) out.push(keyed[i].l);
  return out;
}

/** The step's uniforms (module singletons, set only in the frame hook). */
export const LIGHT_UNIFORMS = {
  dwLPos: { value: Array.from({ length: DW_L_MAX }, () => new THREE.Vector4()) },
  dwLCol: { value: Array.from({ length: DW_L_MAX }, () => new THREE.Vector4()) },
  dwLCount: { value: 0 },
};

const tmpV = new THREE.Vector3();

/**
 * Upload `lights` (world space) as this frame's set: view-space positions through `view` (the camera's
 * matrixWorldInverse, current), colours times `gain`. Returns the count written.
 */
export function writeLightUniforms(lights: readonly WorldLight[], view: THREE.Matrix4 | null, gain: number): number {
  const n = Math.min(lights.length, DW_L_MAX);
  if (n > 0 && !view) throw new Error('writeLightUniforms: lights need the view matrix');
  for (let i = 0; i < n; i++) {
    const l = lights[i];
    tmpV.set(l.x, l.y, l.z).applyMatrix4(view!);
    LIGHT_UNIFORMS.dwLPos.value[i].set(tmpV.x, tmpV.y, tmpV.z, l.w);
    LIGHT_UNIFORMS.dwLCol.value[i].set(l.r * gain, l.g * gain, l.b * gain, l.range);
  }
  for (let i = n; i < DW_L_MAX; i++) {
    LIGHT_UNIFORMS.dwLPos.value[i].set(0, 0, 0, 0);
    LIGHT_UNIFORMS.dwLCol.value[i].set(0, 0, 0, 0);
  }
  LIGHT_UNIFORMS.dwLCount.value = n;
  return n;
}

export const LIGHTS_FRAGMENT_PARS = `uniform vec4 dwLPos[ ${DW_L_MAX} ];
uniform vec4 dwLCol[ ${DW_L_MAX} ];
uniform int dwLCount;`;

export const LIGHTS_FRAGMENT_LIGHT = `\t\tvec3 dwLN = normalize( normal );
		vec3 dwLP = - vViewPosition;
		for ( int dwLI = 0; dwLI < ${DW_L_MAX}; dwLI ++ ) {
			if ( dwLI >= dwLCount ) break;
			vec4 dwLp = dwLPos[ dwLI ];
			#if ${GLSL_IN_CELL}
			if ( dwLp.w < 0.5 ) continue; // outdoor statics never light an interior
			#endif
			vec3 dwLv = dwLp.xyz - dwLP;
			float dwLd = length( dwLv );
			float dwLr = dwLCol[ dwLI ].a;
			if ( dwLd < dwLr ) {
				float dwLw = 1.0 - dwLd / dwLr;
				float dwLnl = clamp( ( dot( dwLN, dwLv / max( dwLd, 1e-4 ) ) + 0.35 ) / 1.35, 0.0, 1.0 );
				dwL += dwLCol[ dwLI ].rgb * ( dwLnl * dwLw * dwLw );
			}
		}`;

/**
 * The shader step. `prepare` builds and uploads this frame's set (idempotent per frame) and returns its
 * count: the scaffold's hook asks `needsRawLight` before any phase hook runs, so the step prepares the
 * frame itself rather than reading a count a frame stale.
 */
export function createLightsStep(prepare: (ctx: GfxFrameContext) => number): RetailShaderStep {
  return {
    id: 'lights',
    order: STEP_ORDER.lights,
    kinds: ['landscape', 'object', 'envcell', 'cellobject'],
    compile: 'always',
    uniforms: LIGHT_UNIFORMS,
    fragmentPars: LIGHTS_FRAGMENT_PARS,
    fragmentLight: LIGHTS_FRAGMENT_LIGHT,
    needsRawLight: (ctx: GfxFrameContext) => prepare(ctx) > 0,
  };
}
