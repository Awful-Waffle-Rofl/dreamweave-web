/**
 * The foliage record: whether the `foliage` and `smoothAlphaTest` Enhanced effects are in force this frame, as three-free data. One switch, two consumers: the wind sway (V5, `FrameInput.sway`, a program choice) and the antialiased cut-out edge
 * (E9, `FrameInput.foliageA2c`: alpha-to-coverage clip pipelines and coverage-preserving alpha mips). The host's foliage hook
 * (dreamweave/acgl2/foliageHost.ts) WRITES it once per frame from `GfxFrameContext.effects.foliage` (the Low, Medium and High tiers); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into both fields. The same hook writes `smoothAlpha` from `GfxFrameContext.effects.smoothAlphaTest` (the four-tap A2C edge, `FrameInput.smoothAlphaTest`).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface FoliageRecord {
  /** True while the `foliage` effect is in force (the Low, Medium and High tiers; not Classic, not an override that turns it off). */
  on: boolean;
  /** True while the `smoothAlphaTest` effect is in force (the Medium and High tiers; not Classic, not Low, not an override that turns it off). Independent of `on`. */
  smoothAlpha: boolean;
}

export function createFoliageRecord(): FoliageRecord { return { on: false, smoothAlpha: false }; }

/** The shared record the foliage hook writes and acgl2's frame input reads. */
export const foliageRecord: FoliageRecord = createFoliageRecord();
