/**
 * The water record: this frame's Enhanced water state (E11), as three-free data. The host's water hook (dreamweave/acgl2/waterHost.ts) WRITES it once per frame from the `water`
 * effect family (the pre-acgl2 build's `waterLevel` rule), the host clock, the streamed terrain radius and the sky gradient; acgl2's frame input (dreamweave/acgl2/frameInput.ts)
 * READS it into `FrameInput.water` only while `level` is above 0. 0 = the feature is off this frame and acgl2 builds no field, binds no water program and uploads nothing.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface WaterRecord {
  /** 0 off, 1 Low (flow and sky tint: E11), 2 Medium (reflection, ripples, glints, foam, depth tint: E12), 3 High (water mirror: E13; draws as 2 until E13). */
  level: number;
  /** Seconds on the water clock (`waterClock` in acgl2's water/contract.ts: the host's cloud time wrapped so every scroll rate lands on a whole period). */
  time: number;
  /** The streamed terrain radius in landblocks (sizes acgl2's field); 0 before the world loads (acgl2 then uses its default). */
  loadRadius: number;
  /** The sky horizon colour (rgb), the sky gradient record's `bottom`. */
  readonly skyH: Float64Array;
  /** The sky zenith colour (rgb), the sky gradient record's `top`. */
  readonly skyZ: Float64Array;
  /** The two sky colours are the gradient's real ones (the sky has ticked its fog at least once and the gradient is the fog colour's). False: acgl2 draws the drift and flow but no sky tint. */
  skyOk: boolean;
  /** Level 2 only (written while `level` >= 2): the unit direction toward the sun, the sun glint's colour (already faded by the sun's elevation), the night look's weight 0..1 (0 indoors). */
  readonly sunDir: Float64Array;
  readonly sunGlint: Float64Array;
  night: number;
  /** Level 2 only: each moon's unit direction and glint strength (0 = hidden, indoors, or below the horizon). Moon A is the sky disc 0x01001f67, Moon B 0x01001f6a. */
  readonly moonDir0: Float64Array;
  moon0: number;
  readonly moonDir1: Float64Array;
  moon1: number;
  /** Level 2 only: the cloud time in seconds, NOT wrapped (the level 2 ripple and foam terms reduce their own phases from it; `time` is the wrapped clock the level 1 terms ride). */
  rawTime: number;
  /** Level 2 only: the foam's peak opacity multiplier 0..1; negative = the look's default (acgl2 WATER_LOOK2.foamStrength). The host writes it each level 2 frame (a live override: `gfxDebug.set('waterFoamStrength', n)`). */
  foamStrength: number;
}

export function createWaterRecord(): WaterRecord {
  return {
    level: 0, time: 0, loadRadius: 0, skyH: new Float64Array(3), skyZ: new Float64Array(3), skyOk: false,
    sunDir: new Float64Array([0, 1, 0]), sunGlint: new Float64Array(3), night: 0, moonDir0: new Float64Array([0, 1, 0]), moon0: 0, moonDir1: new Float64Array([0, 1, 0]), moon1: 0, rawTime: 0, foamStrength: -1,
  };
}

/** The sun glint fades in over the sun direction's y: 0 at the horizon, full from this value (95ea11c5 `water/uniforms.ts` `writeWaterFrameUniforms`: `tmpDir.y / 0.2`). */
export const WATER_SUN_GLINT_FADE_Y = 0.2;
/** The moon glint's peak per moon at full elevation, and its fade-in over the moon direction's y (95ea11c5 `water/constants.ts:48,:54`). */
export const WATER_MOON_GLINT_SCALE = 0.35;
export const WATER_MOON_GLINT_FADE_Y = 0.2;
/** The night signal's sun heights (sin of the elevation): full night at or below sin 1 deg (the DAT night sun sits at 0.9 deg), full day from sin 10 deg (95ea11c5 `water/uniforms.ts:107`). */
export const WATER_NIGHT_SUN_Y: readonly [number, number] = Object.freeze([Math.sin(Math.PI / 180), Math.sin(Math.PI / 18)]) as readonly [number, number];
/** 1 - smoothstep(WATER_NIGHT_SUN_Y, sunY): 1 at night, 0 by day, smooth through dawn and dusk (95ea11c5 `water/uniforms.ts:110`). */
export function waterNightness(sunY: number): number {
  const [a, b] = WATER_NIGHT_SUN_Y;
  const t = Math.min(1, Math.max(0, (sunY - a) / (b - a)));
  return 1 - t * t * (3 - 2 * t);
}
/** A glint factor at a direction's y: 0 at or below the horizon, 1 from `fadeY` up (`moonGlintFade`, 95ea11c5 `water/moonGlint.ts:53`). */
export function glintFade(y: number, fadeY: number): number {
  const f = y / fadeY;
  return f > 0 ? (f < 1 ? f : 1) : 0;
}

/** The shared record the water hook writes and acgl2's frame input reads. */
export const waterRecord: WaterRecord = createWaterRecord();

/**
 * The active water level for an effects record: the pre-acgl2 build's `waterLevel` rule (gfx/water/contract.ts:21), the highest enabled of mirror (3), detail (2), base (1), else 0 -
 * EXCEPT that `water` off means 0 whatever `waterdetail` or `watermirror` say (the old rule let them switch the water on alone; the presets keep the three keys nested, so only a hand-set
 * key differed). Off = today: no key but `water` can turn the feature on.
 */
export function waterLevelOf(effects: { readonly water?: boolean; readonly waterdetail?: boolean; readonly watermirror?: boolean }): number {
  if (!effects.water) return 0;
  return effects.watermirror ? 3 : effects.waterdetail ? 2 : 1;
}
