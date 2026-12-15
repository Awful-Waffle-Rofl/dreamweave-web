/**
 * The host half of acgl2's hemisphere ambient tint (docs/acgl2-dropped-enhanced.md section 4): WHEN it runs. acgl2 owns the tint (the `hemiTint` shader function, Frame.detail.z);
 * this file decides, once per frame before the frame input is built, whether it is on and writes that into the hemi record (packages/world-geom/src/records/hemi.ts), which the
 * frame input reads into `FrameInput.hemi`.
 *
 * On when the `hemi` effect is in force (the Low, Medium and High tiers, the Graphics panel is unchanged) and the viewer is not in a sealed interior (a dungeon has no sky). This is
 * the pre-acgl2 build's `hemiActive` (look/hemi.ts:25 at 95ea11c5); it replaces that build's three shader step, deleted with the three world draw.
 */
import { hemiRecord, type HemiRecord } from '@ac/world-geom/records/hemi.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface HemiHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: HemiRecord;
}

export class HemiHost {
  private readonly record: HemiRecord;

  constructor(opts: HemiHostOptions = {}) {
    this.record = opts.record ?? hemiRecord;
  }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): void {
    this.record.on = ctx.effects.hemi && !ctx.env.sealedInterior();
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installHemi: GfxFeatureInstaller = (rt) => {
  const host = new HemiHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'hemi', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('hemi', () => ({ on: hemiRecord.on }));
};
