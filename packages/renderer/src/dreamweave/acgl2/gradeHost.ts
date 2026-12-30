/**
 * The host half of acgl2's colour grade and HDR light ceiling (docs/acgl2-dropped-enhanced.md sections 3 and 5): WHEN they run. acgl2 owns both (the `grade` post stage on its
 * post chain, `PostChain.grade`; the light ceiling in the land and mesh programs, `Frame.look.y`); this file decides, once per frame before the frame input is built, whether the
 * grade is on and what ceiling the lit surfaces may reach, and writes that into the grade record (packages/world-geom/src/records/grade.ts).
 *
 * The grade is on when the `grade` effect is in force (the Low, Medium and High tiers; the Graphics panel is unchanged). The ceiling is the pre-acgl2 build's `hdrActive` rule
 * (look/hdr.ts:21 at 95ea11c5): `grade` on and the viewer not in a sealed interior (cells keep retail's 1.0), 1.3 then, else 1. It replaces that build's two three pieces (the
 * composite stage and the HDR shader step), deleted with the three world draw. The frame (frame.ts) lowers the ceiling to 1 for a frame whose scene target is not float.
 */
import { GRADE_HDR_CEILING, GRADE_PARAM_COUNT, GRADE_PARAM_NAMES, GRADE_PRESETS, GRADE_PRESET_DEFAULT, GRADE_PRESET_ORDER, gradeRecord, type GradeRecord, type GradePresetName } from '@ac/world-geom/records/grade.js';
import { gradeDrawn, gradeDrawnSeen, gradeFrames } from './gradeState.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface GradeHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input and the install read. */
  record?: GradeRecord;
}

/** The colour look the graphics settings ask acgl2 to build its programs for at start (`Acgl2Init.look`): the rule `GradeHost.frame` applies each frame. No settings (or none yet): `none`, and the first frame that asks raises it. */
export function initGradeLook(effects: { readonly grade: boolean; readonly vividGrade?: boolean } | null | undefined): 'none' | 'grade' | 'vivid' {
  if (!effects?.grade) return 'none';
  return effects.vividGrade === true ? 'vivid' : 'grade';
}

export class GradeHost {
  private readonly record: GradeRecord;
  /** The selected `vividGrade` preset (W1; debug-pickable, default Vivid) and the live per-parameter overrides on top of it (NaN = none). */
  private preset: GradePresetName = GRADE_PRESET_DEFAULT;
  private readonly overrides = new Float64Array(GRADE_PARAM_COUNT).fill(NaN);

  constructor(opts: GradeHostOptions = {}) {
    this.record = opts.record ?? gradeRecord;
  }

  /** Pick a preset by name or by index into GRADE_PRESET_ORDER (a bad one is refused: false). Keeps the overrides. */
  setPreset(p: GradePresetName | number): boolean {
    const name = typeof p === 'number' ? GRADE_PRESET_ORDER[Math.trunc(p)] : p;
    if (name === undefined || !(name in GRADE_PRESETS)) return false;
    this.preset = name;
    return true;
  }
  /** Override one parameter (by GRADE_PARAM_NAMES index) until `reset`; a bad index or a non-finite value is refused. */
  setOverride(index: number, value: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= GRADE_PARAM_COUNT || !Number.isFinite(value)) return false;
    this.overrides[index] = value;
    return true;
  }
  /** Back to the default preset with no overrides. */
  reset(): void { this.preset = GRADE_PRESET_DEFAULT; this.overrides.fill(NaN); }
  /** The parameters the vivid grade uses now: the preset with the overrides on top. Writes into `out`. */
  paramsInto(out: Float32Array): Float32Array {
    const base = GRADE_PRESETS[this.preset];
    for (let i = 0; i < GRADE_PARAM_COUNT; i++) { const o = this.overrides[i]; out[i] = Number.isNaN(o) ? base[i] : o; }
    return out;
  }
  info(): { on: boolean; preset: GradePresetName; params: Record<string, number>; overrides: Record<string, number> } {
    const p = this.paramsInto(new Float32Array(GRADE_PARAM_COUNT));
    const params: Record<string, number> = {}, overrides: Record<string, number> = {};
    GRADE_PARAM_NAMES.forEach((n, i) => { params[n] = p[i]; if (!Number.isNaN(this.overrides[i])) overrides[n] = this.overrides[i]; });
    return { on: this.record.vivid, preset: this.preset, params, overrides };
  }

  /** The frame hook's `before`: write this frame's switch and ceiling. */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): void {
    const on = ctx.effects.grade;
    this.record.on = on;
    const vivid = on && ctx.effects.vividGrade === true;
    this.record.vivid = vivid;
    if (vivid) this.paramsInto(this.record.params);
    this.record.hdrCeiling = on && !ctx.env.sealedInterior() ? GRADE_HDR_CEILING : 1;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; this.record.hdrCeiling = 1; this.record.vivid = false; }
}

export const installGrade: GfxFeatureInstaller = (rt) => {
  const host = new GradeHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'grade', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  // The W1 tuning knobs (debug pages and gfx-ab only): `gfxDebug.set('gradePreset', 0|1|2)` = warm | vivid | golden, `set('gradeExposure' | 'gradeSaturation' | 'gradeSCurve' | 'gradeWarmth' | 'gradeLift' | 'gradeVignette', n)` overrides one
  // parameter on top of the preset, `set('gradeReset', true)` drops the preset choice and every override. They act while the vividGrade effect is on; `info().vividGrade` reports what is in force.
  rt.debugValue?.('gradePreset', (v) => { host.setPreset(v); });
  ['Exposure', 'Saturation', 'SCurve', 'Warmth', 'Lift', 'Vignette'].forEach((n, i) => rt.debugValue?.(`grade${n}`, (v) => { host.setOverride(i, v); }));
  rt.debugSwitch('gradeReset', (on) => { if (on) host.reset(); });
  rt.debugInfo('vividGrade', () => host.info());
  rt.debugInfo('grade', () => ({ on: gradeRecord.on, hdrCeiling: gradeRecord.hdrCeiling }));
  rt.debugInfo('gradeDrawn', () => (gradeDrawnSeen.on ? { ...gradeDrawn } : null)); // what beginFrame bound and packed (the truth the gradeFrames intent is checked against)
  rt.debugInfo('gradeFrames', () => ({ ...gradeFrames })); // frames drawn per grade mode since load (tools/gfx-ab reads the delta around each timed chunk)
};
