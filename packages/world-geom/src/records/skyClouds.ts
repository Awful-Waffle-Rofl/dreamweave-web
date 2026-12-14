/**
 * The cloud-detail record: what DreamWeave's `clouds` effect hands the acgl2 sky pass each frame, with no three.js in it.
 *
 * Writer: the gfx `clouds` feature (dreamweave/gfx/clouds), in its frame hook's `before` phase. Reader: the acgl2 host's `SkyCloudAdopter`, once per acgl2 frame, which mirrors the
 * record into acgl2's `SkyCloudDetail`. There is no second copy of the rules: `on` is the feature's own verdict (the effect is wanted, a cloud layer exists, the viewer is not in a sealed
 * interior and the layer is not fogged by the server override), `drift` follows the sky's own cloud clock, `sunDir` is the sun as a WORLD direction (Y-up, the renderer's frame) and
 * `strength` how much of it reaches the cloud (the sun's height, clamped).
 *
 * The noise is a small tiling value-noise texture the feature builds once (deterministic bytes: RGBA8, value in r, g and b, row-major from y = 0). `noiseVersion` counts replacements,
 * so the adopter copies the bytes once per version and not per frame. Written in place: a frame allocates nothing (the bytes are replaced, not rewritten, and only when the noise is built).
 */
export interface SkyCloudsRecord {
  /** The detail draws on the cloud layers this frame (false = plain retail sampling, or no cloud layer). */
  on: boolean;
  /** The sun's strength on thin cloud, 0..1. */
  strength: number;
  /** The noise drift in noise-texture units, wrapped to 0..1: x then y. */
  readonly drift: Float64Array;
  /** The sun's world direction (unit, or zero before there is a sun): x, y, z. */
  readonly sunDir: Float64Array;
  /** Edge of the noise texture in texels; 0 before it is built. */
  noiseSize: number;
  /** The noise as RGBA8 bytes (`noiseSize * noiseSize * 4`), or null before it is built. */
  noise: Uint8Array | null;
  /** Bumped each time `noise` is replaced. */
  noiseVersion: number;
}

export function createSkyCloudsRecord(): SkyCloudsRecord {
  return { on: false, strength: 0, drift: new Float64Array(2), sunDir: new Float64Array([0, 1, 0]), noiseSize: 0, noise: null, noiseVersion: 0 };
}

/** Back to the idle state (the effect is off, or there is no cloud layer): the detail is not drawn; the noise stays built. */
export function clearSkyCloudsRecord(r: SkyCloudsRecord): void {
  r.on = false;
  r.strength = 0;
  r.drift[0] = 0; r.drift[1] = 0;
  r.sunDir[0] = 0; r.sunDir[1] = 1; r.sunDir[2] = 0;
}

/** Hand the record a noise texture (bytes are kept, not copied: the writer builds them once and does not touch them again). False when the byte count does not fit the size. */
export function setSkyCloudsNoise(r: SkyCloudsRecord, size: number, rgba: Uint8Array): boolean {
  if (!(size >= 1) || rgba.length !== size * size * 4) return false;
  r.noise = rgba;
  r.noiseSize = size;
  r.noiseVersion++;
  return true;
}

/** The one record of a running client: the gfx feature writes it, the sky cloud adopter reads it. Tests build their own with `createSkyCloudsRecord`. */
export const skyClouds: SkyCloudsRecord = createSkyCloudsRecord();
