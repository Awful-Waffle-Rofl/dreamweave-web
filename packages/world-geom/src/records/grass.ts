/**
 * The grass record: the facts the host's grass hook (dreamweave/acgl2/grassHost.ts) reads from the Graphics state each frame, as three-free data. The hook WRITES it once per frame from
 * `GfxFrameContext.effects.grass` and the ACTIVE preset; `GrassHost.input` (same file) combines it with the `?acgl2grass` knob into `FrameInput.grass`.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface GrassRecord {
  /** The active preset is Medium or High (a Low or Classic frame never draws grass, whatever the knob says). */
  eligible: boolean;
  /** The `grass` effect is in force this frame (the High preset has it; an override or `?acgl2grass=1` asks for it elsewhere). */
  effect: boolean;
  /** The `shadows` effect is in force this frame (High): the grass then receives the sun shadow (GrassInput.receiveShadow) unless the `?acgl2grassshadow` knob says otherwise. */
  shadows: boolean;
  /** The active preset is High: the shipped look reaches further (GRASS_HIGH_RADIUS_M, dreamweave/acgl2/grassHost.ts). */
  high: boolean;
}

export function createGrassRecord(): GrassRecord { return { eligible: false, effect: false, shadows: false, high: false }; }

/** The shared record the grass hook writes and the host's grass source reads. */
export const grassRecord: GrassRecord = createGrassRecord();
