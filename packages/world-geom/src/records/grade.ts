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
  /** The `vividGrade` effect is in force on top of `on` (W1): the grade stage and the inline grade use `params` instead of today's literals. Off: `params` is not read. */
  vivid: boolean;
  /** The vivid grade's parameters, in GRADE_PARAM order: exposure, saturation, S-curve strength, warmth (tint amount), shadow lift, vignette. Written by the host while `vivid` is on. */
  params: Float32Array;
}

/** Number of vivid grade parameters (acgl2's GRADE_PARAM_COUNT; a test pins them equal). */
export const GRADE_PARAM_COUNT = 6;
/** The parameter order of `GradeRecord.params` and of every preset. */
export const GRADE_PARAM_NAMES = ['exposure', 'saturation', 'sCurve', 'warmth', 'lift', 'vignette'] as const;
/**
 * The three candidate looks for the owner to choose between (W1): a brighter, warmer, more contrasty grade than today's (exposure 1, saturation 1.15, S-curve 0.22, warmth 1, lift 0,
 * vignette 0.22). `warmth` scales the warm-highlight / cool-shadow tint's distance from neutral; `lift` adds a little light to the darkest tones. Default: Vivid.
 */
export const GRADE_PRESETS = {
  warm: [1.04, 1.18, 0.26, 2.2, 0.015, 0.22],
  vivid: [1.06, 1.38, 0.34, 1.6, 0.025, 0.2],
  golden: [1.08, 1.3, 0.38, 3.4, 0.03, 0.3],
} as const satisfies Record<string, readonly number[]>;
export type GradePresetName = keyof typeof GRADE_PRESETS;
export const GRADE_PRESET_ORDER: readonly GradePresetName[] = ['warm', 'vivid', 'golden'];
export const GRADE_PRESET_DEFAULT: GradePresetName = 'vivid';

/** The ceiling while the HDR step is on: 1.3, `DW_LIGHT_CEILING_HDR` (gfx/uniforms.ts:14 at 95ea11c5). acgl2's `HDR_LIGHT_CEILING` is the same number (a test pins them equal). */
export const GRADE_HDR_CEILING = 1.3;

export function createGradeRecord(): GradeRecord { return { on: false, hdrCeiling: 1, vivid: false, params: new Float32Array(GRADE_PARAM_COUNT) }; }

/** The shared record the grade hook writes and the frame input and install read. */
export const gradeRecord: GradeRecord = createGradeRecord();
