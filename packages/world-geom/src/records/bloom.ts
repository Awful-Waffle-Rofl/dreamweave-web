/**
 * The bloom record: whether acgl2's bloom post stage (E1, docs/acgl2-dropped-enhanced.md section 1) is on this frame, as three-free data. The host's bloom hook
 * (dreamweave/acgl2/bloomHost.ts) WRITES it once per frame from the `bloom` effect (the Medium and High tiers) and the viewer's interior state; the host frame installer
 * (dreamweave/acgl2/install.ts) copies `on` into the post chain's `bloom` switch (`PostChain.bloom`) before the chain is asked whether it is active.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface BloomRecord {
  /** True while the `bloom` effect is in force and the viewer is not in a sealed interior (the old `enabled: effects.bloom && !env.sealedInterior()`, post/bloom.ts at 95ea11c5). */
  on: boolean;
}

export function createBloomRecord(): BloomRecord { return { on: false }; }

/** The shared record the bloom hook writes and the install reads. */
export const bloomRecord: BloomRecord = createBloomRecord();
