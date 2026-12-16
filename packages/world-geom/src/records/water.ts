/**
 * The water record: this frame's Enhanced water state (E11), as three-free data. The host's water hook (dreamweave/acgl2/waterHost.ts) WRITES it once per frame from the `water`
 * effect family (the pre-acgl2 build's `waterLevel` rule), the host clock, the streamed terrain radius and the sky gradient; acgl2's frame input (dreamweave/acgl2/frameInput.ts)
 * READS it into `FrameInput.water` only while `level` is above 0. 0 = the feature is off this frame and acgl2 builds no field, binds no water program and uploads nothing.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface WaterRecord {
  /** 0 off, 1 Low (flow and sky tint: E11), 2 Medium (reflection, ripples, glints, foam: E12), 3 High (water mirror: E13). Only 0 and 1 have a draw today. */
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
}

export function createWaterRecord(): WaterRecord {
  return { level: 0, time: 0, loadRadius: 0, skyH: new Float64Array(3), skyZ: new Float64Array(3), skyOk: false };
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
