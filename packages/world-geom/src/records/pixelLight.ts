/**
 * The per-pixel lighting record: whether acgl2 lights the landscape, objects and env cells per fragment this frame (the Ultra tier's `pixelLight` effect, packages/acgl2/src/shaders/pixelLight.ts), as three-free data.
 * The host's pixelLight hook (dreamweave/acgl2/pixelLightHost.ts) WRITES it once per frame from the effect; acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.pixelLight`.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface PixelLightRecord {
  /** True while the `pixelLight` effect is in force. Unlike the hemisphere tint it does not depend on the viewer's interior state: a dungeon's cells light per fragment too. */
  on: boolean;
}

export function createPixelLightRecord(): PixelLightRecord { return { on: false }; }

/** The shared record the pixelLight hook writes and acgl2's frame input reads. */
export const pixelLightRecord: PixelLightRecord = createPixelLightRecord();
