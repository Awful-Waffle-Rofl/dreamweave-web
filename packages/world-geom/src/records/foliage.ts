/**
 * The foliage record: whether the `foliage` Enhanced effect (antialiased cut-out edges) is in force this frame, as three-free data. The host's foliage hook
 * (dreamweave/acgl2/foliageHost.ts) WRITES it once per frame from `GfxFrameContext.effects.foliage`; acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it into
 * `FrameInput.foliageA2c`, and acgl2 does the rest (alpha-to-coverage clip pipelines into a multisampled target, coverage-preserving alpha mips on cut-out textures).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface FoliageRecord {
  /** The effect is on this frame (the Low, Medium and High tiers; not Classic, not an override that turns it off). */
  on: boolean;
}

export function createFoliageRecord(): FoliageRecord { return { on: false }; }

/** The shared record the foliage hook writes and acgl2's frame input reads. */
export const foliageRecord: FoliageRecord = createFoliageRecord();
