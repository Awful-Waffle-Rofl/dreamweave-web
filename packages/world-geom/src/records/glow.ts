/**
 * The glow record: this frame's gain for acgl2's lamp / torch glow lights (packages/acgl2/src/world/GlowLights.ts), as three-free data. The host's glow hook
 * (dreamweave/acgl2/glowHost.ts) WRITES it once per frame from the `lights` effect (the Medium and High tiers), the viewer's interior state and the sun; acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.glowGain`. 0 = the feature is off this frame and acgl2 picks no glow light.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface GlowRecord {
  /** The multiplier on every picked glow light's colour: the daylight gain (`glowGain`) while the effect is on and the viewer is not in a sealed interior, else 0. */
  gain: number;
  /**
   * The multiplier on the weapon glow lights' intensity (the elemental weapon / missile light, `FrameInput.weaponGlowGain`): the daylight gain outdoors, the night gain while the viewer is
   * indoors (the sun reaches no cell), 0 while the `lights` effect is off. The weapon adopter (dreamweave/acgl2/weaponGlow.ts) reads it too: 0 = it gives acgl2 no weapon glow.
   */
  weaponGain: number;
}

export function createGlowRecord(): GlowRecord { return { gain: 0, weaponGain: 0 }; }

/** The shared record the glow hook writes and acgl2's frame input reads. */
export const glowRecord: GlowRecord = createGlowRecord();

/** The gain at night (the pre-acgl2 build's `POINT_GAIN_NIGHT`). */
export const GLOW_GAIN_NIGHT = 0.8;
/** How much of the night gain full daylight takes away (`DAYLIGHT_FADE`). */
export const GLOW_DAYLIGHT_FADE = 0.85;

/**
 * The frame's gain: lamps and torches read at night and fade under daylight. `day` rises with the sun's elevation (smoothstep over y 0..0.45 of the unit vector toward
 * the sun) times its level over 0.75 (at most 1); the gain is `night * (1 - fade * day)`. `sunY` is the Y component of the unit vector from the surface toward the sun,
 * `sunIntensity` the sun's level (the DAT dir_bright). The pre-acgl2 build's `daylightGain`.
 */
export function glowGain(sunY: number, sunIntensity: number): number {
  const t = Math.min(1, Math.max(0, sunY / 0.45));
  const day = t * t * (3 - 2 * t) * Math.min(1, sunIntensity / 0.75);
  return GLOW_GAIN_NIGHT * (1 - GLOW_DAYLIGHT_FADE * day);
}
