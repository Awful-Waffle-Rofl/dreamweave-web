/**
 * The soft glow record: whether acgl2 fades glows (particles, additive dat surfaces, the player ring's decal) where they sink into the opaque world, as three-free data.
 * The host's soft-glow hook (dreamweave/acgl2/softGlowHost.ts) WRITES it once per frame from the `softGlow` effect; acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it into
 * `FrameInput.softGlow`. See packages/acgl2/src/shaders/softDepth.ts for what the fade is.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface SoftGlowRecord {
  /** The fade distance in metres while the effect is in force, 0 = off. */
  fadeM: number;
}

export function createSoftGlowRecord(): SoftGlowRecord { return { fadeM: 0 }; }

/** The shared record the soft-glow hook writes and acgl2's frame input reads. */
export const softGlowRecord: SoftGlowRecord = createSoftGlowRecord();
