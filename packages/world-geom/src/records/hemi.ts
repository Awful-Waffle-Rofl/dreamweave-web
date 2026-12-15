/**
 * The hemisphere record: whether acgl2's hemisphere ambient tint (docs/acgl2-dropped-enhanced.md section 4) is on this frame, as three-free data. The host's hemi hook
 * (dreamweave/acgl2/hemiHost.ts) WRITES it once per frame from the `hemi` effect (the Low, Medium and High tiers) and the viewer's interior state; acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.hemi`, which `FrameUbos` packs into the Frame block (`detail.z`).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface HemiRecord {
  /** True while the effect is in force and the viewer is not in a sealed interior (a dungeon has no sky to tint the ambient). */
  on: boolean;
}

export function createHemiRecord(): HemiRecord { return { on: false }; }

/** The shared record the hemi hook writes and acgl2's frame input reads. */
export const hemiRecord: HemiRecord = createHemiRecord();
