/**
 * The host half of acgl2's colour grade and HDR light ceiling (docs/acgl2-dropped-enhanced.md sections 3 and 5): WHEN they run. acgl2 owns both (the `grade` post stage on its
 * post chain, `PostChain.grade`; the light ceiling in the land and mesh programs, `Frame.look.y`); this file decides, once per frame before the frame input is built, whether the
 * grade is on and what ceiling the lit surfaces may reach, and writes that into the grade record (packages/world-geom/src/records/grade.ts).
 *
 * The grade is on when the `grade` effect is in force (the Low, Medium and High tiers; the Graphics panel is unchanged). The ceiling is the pre-acgl2 build's `hdrActive` rule
 * (look/hdr.ts:21 at 95ea11c5): `grade` on and the viewer not in a sealed interior (cells keep retail's 1.0), 1.3 then, else 1. It replaces that build's two three pieces (the
 * composite stage and the HDR shader step), deleted with the three world draw. The frame (frame.ts) lowers the ceiling to 1 for a frame whose scene target is not float.
 */
import { GRADE_HDR_CEILING, GRADE_LINEAR_CEILING, gradeRecord, type GradeRecord } from '@ac/world-geom/records/grade.js';
import { gradeChosen, gradeDrawn, gradeDrawnSeen, gradeFrames } from './gradeState.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface GradeHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input and the install read. */
  record?: GradeRecord;
}

export class GradeHost {
  private readonly record: GradeRecord;

  constructor(opts: GradeHostOptions = {}) {
    this.record = opts.record ?? gradeRecord;
  }

  /** The frame hook's `before`: write this frame's switch and ceiling. */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>, chosen?: Readonly<GfxEffects>): void {
    const on = ctx.effects.grade;
    this.record.on = on;
    // Linear light follows the CHOSEN preset, not the one in force: a frame-time shed from Ultra to High must not flip the colour arrays and recompile every program while the frame is already slow
    // (gfx/contract.ts: "a shed never recompiles"). It costs about nothing to keep (the gfx-ab pair), so shedding it would save nothing.
    const linear = (chosen ?? ctx.effects).linearLight === true;
    this.record.hdrCeiling = (on || linear) && !ctx.env.sealedInterior() ? (linear ? GRADE_LINEAR_CEILING : GRADE_HDR_CEILING) : 1;
    this.record.linear = linear; // U1: the chain decides whether the frame really is linear (a float scene target); the frame lifts the ceiling then (frame.ts)
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; this.record.hdrCeiling = 1; this.record.linear = false; }
}

export const installGrade: GfxFeatureInstaller = (rt) => {
  const host = new GradeHost();
  rt.onEffects((_e, _env, chosen) => { gradeChosen.linear = chosen.linearLight === true; }); // the chosen preset's answer, kept between frames: the instance is built outside a frame
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'grade', before: (ctx) => host.frame(ctx, rt.state().chosenEffects), after: () => host.endFrame() });
  rt.debugInfo('grade', () => ({ on: gradeRecord.on, hdrCeiling: gradeRecord.hdrCeiling }));
  rt.debugInfo('gradeDrawn', () => (gradeDrawnSeen.on ? { ...gradeDrawn } : null)); // what beginFrame bound and packed (the truth the gradeFrames intent is checked against)
  rt.debugInfo('gradeFrames', () => ({ ...gradeFrames })); // frames drawn per grade mode since load (tools/gfx-ab reads the delta around each timed chunk)
};
