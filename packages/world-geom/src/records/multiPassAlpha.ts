/**
 * The multi-pass alpha record: whether the `multiPassAlpha` Enhanced effect is in force this frame, as three-free data. The host's hook (dreamweave/acgl2/multiPassAlphaHost.ts) WRITES it once per
 * frame from `GfxFrameContext.effects.multiPassAlpha` (the Medium and High tiers); acgl2's frame input (dreamweave/acgl2/frameInput.ts) READS it and joins it with the retail Options row
 * (`Render.MultiPassAlpha`) into `FrameInput.multiPassAlpha`: either one draws acgl2's clip list the way retail does with the option on (packages/acgl2/src/draw/Pipelines.ts
 * `makeMultiPassAlphaPipelines`).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
/**
 * The default depth cut: a texel writes depth when it is at least this solid. Below it a leaf's soft edge leaves no depth, so the leaves behind it still draw and the edge never blends with the
 * sky instead of them (the pale rim). Measured on an umbrella-tree grove and two redwood stands: against the surfaces' own references (100 / 255 or 200 / 255), 0.9 removes about 99% of the
 * pixels that show sky through leaves, and a near branch still covers the trees behind it. 0.78 leaves two thirds of them.
 */
export const MULTI_PASS_ALPHA_DEPTH_CUT = 0.9;

export interface MultiPassAlphaRecord {
  /** True while the `multiPassAlpha` effect is in force (the Medium and High tiers; not Classic, not Low, not an override that turns it off). */
  on: boolean;
  /**
   * The draw order (`FrameInput.multiPassAlphaDepthFirst`): true (the default) draws the clip rows depth only first, then blended against that depth; false is the order #871 shipped (blended first, then
   * a depth-only redraw). Persistent (the frame hook leaves it alone); the `mpaDepthFirst` debug switch writes it.
   */
  depthFirst: boolean;
  /** The alpha a texel needs to write depth in the depth-only pass (`FrameInput.multiPassAlphaDepthCut`); 0 = the surface's own alpha-test reference. Persistent; default `MULTI_PASS_ALPHA_DEPTH_CUT`, the `mpaDepthCut` debug value writes it. */
  depthCut: number;
}

export function createMultiPassAlphaRecord(): MultiPassAlphaRecord { return { on: false, depthFirst: true, depthCut: MULTI_PASS_ALPHA_DEPTH_CUT }; }

/** The shared record the multi-pass alpha hook writes and acgl2's frame input reads. */
export const multiPassAlphaRecord: MultiPassAlphaRecord = createMultiPassAlphaRecord();
