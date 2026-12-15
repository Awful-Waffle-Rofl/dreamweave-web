/**
 * The far-shading record: whether acgl2 lights its reduced (far) terrain blocks from the full-resolution normals (docs/acgl2-dropped-enhanced.md section 10), as three-free data.
 * The host's far-shading hook (dreamweave/acgl2/farShadingHost.ts) WRITES it once per frame from the `farShading` effect (the Low, Medium and High tiers); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.farShading`, which the world reads each time it builds a reduced block.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface FarShadingRecord {
  /** True while the effect is in force: reduced blocks BUILT from now on take the full-resolution normals. */
  on: boolean;
}

export function createFarShadingRecord(): FarShadingRecord { return { on: false }; }

/** The shared record the far-shading hook writes and acgl2's frame input reads. */
export const farShadingRecord: FarShadingRecord = createFarShadingRecord();
