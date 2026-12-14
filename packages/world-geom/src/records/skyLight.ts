/**
 * The sky light record, fog half (C4-fg): the distance fog acgl2 blends toward and clears the frame to. The lights half (sun, ambient, viewer light) joins this file in C4-lt.
 *
 * `SkyboxRenderer` writes `color`, `near` and `far` with its fog tick (and the device-default fog a sealed login starts from); `SceneManager` writes `on` (the DisableDistanceFog option
 * and Map View's SmartBox::DisableFogging switch the fog off without losing the values); acgl2's frame input (dreamweave/acgl2/frameInput.ts) and the frame's clear colour
 * (dreamweave/acgl2/frame.ts) read it. Three-free: no THREE type, no renderer import. There is no three fog object any more.
 *
 * `color` is RETAIL's raw display-encoded value in 0..1 (the DAT bytes / 255), the form acgl2's Frame block wants; nothing converts it again. `near` and `far` are metres: retail's
 * D3DFOG_LINEAR range fog runs over the eye distance between them (acgl2's shaders own the curve). Written in place: a frame allocates nothing.
 */

export interface SkyFogRecord {
  /** Distance fog is drawn this frame. False with the DisableDistanceFog option or in Map View; `color`, `near` and `far` keep ticking meanwhile, so the fog returns at its current value. */
  on: boolean;
  /** Fog colour, raw display-encoded RGB in 0..1. */
  readonly color: Float64Array;
  near: number;
  far: number;
}

export function createSkyFogRecord(): SkyFogRecord {
  return { on: false, color: new Float64Array(3), near: 0, far: 0 };
}

/** The shared record the sky renderer and the scene manager write and acgl2's frame reads. */
export const skyFog: SkyFogRecord = createSkyFogRecord();

/** Set the colour from a 0xRRGGBB integer (the bytes as the display shows them). */
export function setFogColorHex(rec: SkyFogRecord, hex: number): void {
  rec.color[0] = ((hex >> 16) & 0xff) / 255;
  rec.color[1] = ((hex >> 8) & 0xff) / 255;
  rec.color[2] = (hex & 0xff) / 255;
}
