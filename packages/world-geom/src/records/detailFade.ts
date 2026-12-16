/**
 * The detail-fade record: whether acgl2 cross-fades a part's degrade-level switch this frame (V4, packages/acgl2/src/world/DetailFade.ts), as three-free data. The host's
 * hook (dreamweave/acgl2/detailFadeHost.ts) WRITES it once per frame, on while Enhanced is active (any Graphics effect key in force); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.detailFade`. Classic never turns it on, and a frame with it off is retail's: the level pops.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface DetailFadeRecord {
  on: boolean;
}

export function createDetailFadeRecord(): DetailFadeRecord { return { on: false }; }

/** The shared record the detail-fade hook writes and acgl2's frame input reads. */
export const detailFadeRecord: DetailFadeRecord = createDetailFadeRecord();
