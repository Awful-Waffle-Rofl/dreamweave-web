/**
 * The foliage record: whether acgl2's foliage wind sway (docs/acgl2-dropped-enhanced.md, V5) is on this frame, as three-free data. The host's foliage hook
 * (dreamweave/acgl2/foliageHost.ts) WRITES it once per frame from the `foliage` effect (the Low, Medium and High tiers); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.sway`, which `Acgl2.beginFrame` turns into a program choice (the sway variants), never into a uniform.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface FoliageRecord {
  /** True while the `foliage` effect is in force. */
  on: boolean;
}

export function createFoliageRecord(): FoliageRecord { return { on: false }; }

/** The shared record the foliage hook writes and acgl2's frame input reads. */
export const foliageRecord: FoliageRecord = createFoliageRecord();
