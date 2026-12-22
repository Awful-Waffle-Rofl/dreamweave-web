/**
 * The fog origin record: whether acgl2 measures this frame's fog per pixel from the character (the distance rule) instead of retail's per-vertex fog from the eye, as three-free data. The host's hook
 * (dreamweave/acgl2/fogOriginHost.ts) WRITES it once per frame, on while Enhanced is active (any Graphics effect key in force; Classic is `NO_EFFECTS` and never turns it on); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.fogFromCharacter`. The core still needs an anchor near the camera for it to take effect (Map View and the pre-login frames fog from the eye).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface FogOriginRecord {
  on: boolean;
}

export function createFogOriginRecord(): FogOriginRecord { return { on: false }; }

/** The shared record the fog origin hook writes and acgl2's frame input reads. */
export const fogOriginRecord: FogOriginRecord = createFogOriginRecord();
