/**
 * The haze colour record: whether acgl2's haze colour tint (docs/acgl2-dropped-enhanced.md section 14) is wanted this frame, as three-free data. The host's haze colour hook
 * (dreamweave/acgl2/hazeColourHost.ts) WRITES it once per frame from the `haze` effect and the viewer's state; acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it into
 * `FrameInput.haze` / `FrameInput.hazeFade`, which `Acgl2.beginFrame` turns into the sky probe's life and the Frame block's `look.y`.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface HazeRecord {
  /** The `haze` effect is in force: acgl2 keeps its 16 px sky probe alive. False: no probe exists, and the fog mix is exactly what it was without the feature. */
  on: boolean;
  /**
   * 0..1, how much of the tint applies this frame (acgl2 multiplies it by `HAZE_K`). 0 where the old step's guards said no (map view, distance fog off, a sealed interior, a sky keyframe pair with
   * no world fog); `1 - transition` while an environs override fades the fog in (old `haze/index.ts` `fade`); 1 otherwise. Meaningless while `on` is false.
   */
  fade: number;
}

export function createHazeRecord(): HazeRecord { return { on: false, fade: 0 }; }

/** The shared record the haze colour hook writes and acgl2's frame input reads. */
export const hazeRecord: HazeRecord = createHazeRecord();
