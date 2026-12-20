/**
 * The bump record: whether acgl2 draws bump from albedo and the specular this frame (the Ultra tier's `bump` effect, packages/acgl2/src/shaders/bump.ts) and the strength multiplier it draws them with, as three-free data.
 * The host's bump hook (dreamweave/acgl2/bumpHost.ts) WRITES it once per frame from the effect; acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.bump`.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface BumpRecord {
  /** True while the `bump` effect is in force (and the per-pixel lighting it rides on is). */
  on: boolean;
  /** The strength multiplier: 1 is the default relief, 0 the specular alone, 2 twice the relief. The debug knob (`gfxDebug.set('bumpStrength', n)`) sets it; it is not reset by a frame. */
  strength: number;
}

export function createBumpRecord(): BumpRecord { return { on: false, strength: 1 }; }

/** The shared record the bump hook writes and acgl2's frame input reads. */
export const bumpRecord: BumpRecord = createBumpRecord();
