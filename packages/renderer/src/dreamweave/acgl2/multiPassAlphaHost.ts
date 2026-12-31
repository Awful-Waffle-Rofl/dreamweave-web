/**
 * The host half of acgl2's Multiple Pass Alpha effect (Enhanced effect `multiPassAlpha`): WHEN it is on. acgl2 owns the how.
 *
 * Retail's graphics option `Render.MultiPassAlpha` (default off; `Render::SetOverallGraphicsQuality @ 0054b020` turns it on for its two top presets) makes `D3DPolyRender::DrawMesh @ 0059d4a0`
 * hand every clip-map (alpha-tested) subset to the delayed clip list with the "blend, no alpha test" flag (`AddMeshToAlphaList @ 0059c230`), and `FlushAlphaList @ 0059d2e0` draws it through
 * `SetSurface @ 0059c4d0` as SRCALPHA / INVSRCALPHA with the test off and the depth write off: a tree's needles and leaves blend by their texture alpha instead of cutting out at the 100 / 200
 * reference, so a canopy reads fuller and softer. acgl2 draws that from its pipeline table (packages/acgl2/src/draw/Pipelines.ts `makeMultiPassAlphaPipelines`).
 *
 * This file follows the `multiPassAlpha` effect (Medium and High; Classic and Low never have it) and writes it, once per frame before the frame input is built, into the record
 * (packages/world-geom/src/records/multiPassAlpha.ts). The frame input joins it with the retail Options row, so a player who ticks "Multiple Pass Alpha" in the Options window gets the same
 * draw in any tier, as the retail client would give them.
 */
import { multiPassAlphaRecord, type MultiPassAlphaRecord } from '@ac/world-geom/records/multiPassAlpha.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface MultiPassAlphaHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: MultiPassAlphaRecord;
}

/** `__ac.gfxDebug.set(MPA_DEPTH_FIRST_DEBUG_SWITCH, false)`: the order #871 shipped (blended first, depth-only redraw after); true (the default) draws the clip rows depth only first. */
export const MPA_DEPTH_FIRST_DEBUG_SWITCH = 'mpaDepthFirst';
/** `__ac.gfxDebug.set(MPA_DEPTH_CUT_DEBUG_VALUE, 0.6)`: the alpha a texel needs to write depth in the depth-only pass (default `MULTI_PASS_ALPHA_DEPTH_CUT`; 0 = the surface's own alpha-test reference). */
export const MPA_DEPTH_CUT_DEBUG_VALUE = 'mpaDepthCut';

export class MultiPassAlphaHost {
  private readonly record: MultiPassAlphaRecord;

  constructor(opts: MultiPassAlphaHostOptions = {}) {
    this.record = opts.record ?? multiPassAlphaRecord;
  }

  /** The effect is on in the frame last written. */
  get on(): boolean { return this.record.on; }

  /** The depth-first order (the default) is selected. */
  get depthFirst(): boolean { return this.record.depthFirst; }
  /** The depth pass's alpha cut (0 = the surface's own reference). */
  get depthCut(): number { return this.record.depthCut; }
  setDepthFirst(on: boolean): void { this.record.depthFirst = on; }
  /** A finite value in [0, 1] sets the cut; anything else clamps into it (a debug value, never a throw). */
  setDepthCut(v: number): void { this.record.depthCut = Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.on = ctx.effects.multiPassAlpha === true; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installMultiPassAlpha: GfxFeatureInstaller = (rt) => {
  const host = new MultiPassAlphaHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  // The live A/B (`__ac.gfxDebug.set('mpaDepthFirst', false)` is the order #871 shipped; `set('mpaDepthCut', 0)` is the surface's own reference, the pale-rim look before the 0.9 default).
  rt.debugSwitch(MPA_DEPTH_FIRST_DEBUG_SWITCH, (on) => { host.setDepthFirst(on); });
  rt.debugValue?.(MPA_DEPTH_CUT_DEBUG_VALUE, (v) => { host.setDepthCut(v); });
  rt.pipeline.addFrameHook({ id: 'multiPassAlpha', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('multiPassAlpha', () => ({ on: host.on, depthFirst: host.depthFirst, depthCut: host.depthCut }));
};
