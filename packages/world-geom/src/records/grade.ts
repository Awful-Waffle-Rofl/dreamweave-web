/**
 * The grade record: whether acgl2's colour grade (E3, post stage) and HDR light ceiling (E5) are on this frame, as three-free data. The host's grade hook
 * (dreamweave/acgl2/gradeHost.ts) WRITES it once per frame from the `grade` effect (the Low, Medium and High tiers) and the viewer's interior state; the frame input
 * (dreamweave/acgl2/frameInput.ts) reads `hdrCeiling` into `FrameInput.hdrCeiling`, and the host frame installer copies `on` into the post chain's `grade` switch
 * (dreamweave/acgl2/install.ts, `PostChain.grade`).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface GradeRecord {
  /** The `grade` effect is in force: the grade stage runs and the world draws into the post chain's scene target (RGBA16F when the context can). */
  on: boolean;
  /**
   * The light ceiling the land and mesh programs clamp a lit surface to: GRADE_HDR_CEILING while the effect is on and the viewer is not in a sealed interior (the old `hdrActive`,
   * look/hdr.ts:21 at 95ea11c5), else 1 (retail's clamp). The frame lowers it to 1 as well whenever the scene target is not float (frame.ts).
   */
  hdrCeiling: number;
}

/** The ceiling while the HDR step is on: 1.3, `DW_LIGHT_CEILING_HDR` (gfx/uniforms.ts:14 at 95ea11c5). acgl2's `HDR_LIGHT_CEILING` is the same number (a test pins them equal). */
export const GRADE_HDR_CEILING = 1.3;

export function createGradeRecord(): GradeRecord { return { on: false, hdrCeiling: 1 }; }

/** The shared record the grade hook writes and the frame input and install read. */
export const gradeRecord: GradeRecord = createGradeRecord();
