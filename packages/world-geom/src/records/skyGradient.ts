/**
 * The sky gradient record (C4-gd): DreamWeave's own gradient sphere under the sky objects (horizon = the fog colour, zenith the fog colour dimmed by the sun), which acgl2 draws.
 * `SkyboxRenderer` writes it with its light tick and its camera follow; acgl2's host adopter (dreamweave/acgl2/skyGradientAdopter.ts) reads it and mirrors it into acgl2's `SkyGradient`.
 * Three-free: no THREE type, no renderer import.
 *
 * `on` is false in a sealed interior. `x y z` is the sphere's centre (the camera). The colours are what the fog tick copies: the raw display-encoded fog colour bytes in 0..1 (`SkyboxRenderer.updateFog`: horizon = the fog colour, zenith = it dimmed), NOT linear RGB. Before the first fog tick (and while the fog is off before it ever ticked) they hold the renderer's constructor constants, which ARE linear-encoded, or zero when the record was never written; a consumer that blends toward them (the water's sky tint) must wait for the first tick. The sphere is a constant
 * (`gradientSphere`: THREE.SphereGeometry(500, 32, 16) vertex for vertex), the shader's `offset` and `exponent` are constants too. Written in place: a frame allocates nothing.
 */
import { buildVeilSphere, type VeilSphere } from './skyVeil.js';

export const GRADIENT_RADIUS = 500;
export const GRADIENT_OFFSET = 10;
export const GRADIENT_EXPONENT = 2.5;

export interface SkyGradientRecord {
  /** The gradient is drawn this frame (false in a sealed interior). */
  on: boolean;
  x: number;
  y: number;
  z: number;
  /** Zenith colour, display-encoded rgb 0..1 after the first fog tick (see the file header). */
  readonly top: Float64Array;
  /** Horizon colour, display-encoded rgb 0..1 after the first fog tick, equal to the fog record's colour (see the file header). */
  readonly bottom: Float64Array;
}

export function createSkyGradientRecord(): SkyGradientRecord {
  return { on: true, x: 0, y: 0, z: 0, top: new Float64Array(3), bottom: new Float64Array(3) };
}

/** The shared record the sky renderer writes and acgl2's adopter reads. */
export const skyGradient: SkyGradientRecord = createSkyGradientRecord();

let sphere: VeilSphere | null = null;
/** The constant sphere, built on first use. */
export function gradientSphere(): VeilSphere { return sphere ??= buildVeilSphere(32, 16, GRADIENT_RADIUS); }
