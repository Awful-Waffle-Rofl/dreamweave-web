/**
 * The host half of acgl2's foliage alpha-to-coverage (Enhanced effect `foliage`): WHEN it is on. acgl2 owns the how (packages/acgl2/src/draw/Pipelines.ts `makeA2cPipelines`, the `u_pass` 3
 * branch of the mesh and cell programs, gl/CoverageMips.ts); this file decides, once per frame before the frame input is built, whether the effect is in force and writes the answer into
 * the foliage record (packages/world-geom/src/records/foliage.ts), which the frame input reads into `FrameInput.foliageA2c`.
 *
 * On exactly when the `foliage` effect is in force (`GfxFrameContext.effects.foliage`: Low, Medium and High, the Graphics panel is unchanged; Classic, and an override that turns it
 * off, leave it off). Whether the target is multisampled is acgl2's question, not the host's: it asks for the target it draws into. It replaces the pre-acgl2 build's gfx/foliage
 * installer (a `surfaceMaterialHooks.sync` over three materials, at 95ea11c5), deleted with the three world draw.
 */
import { foliageRecord, type FoliageRecord } from '@ac/world-geom/records/foliage.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface FoliageHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: FoliageRecord;
}

export class FoliageHost {
  private readonly record: FoliageRecord;

  constructor(opts: FoliageHostOptions = {}) {
    this.record = opts.record ?? foliageRecord;
  }

  /** The effect is on in the frame last written. */
  get on(): boolean { return this.record.on; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: GfxFrameContext): void {
    this.record.on = ctx.effects.foliage === true;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installFoliage: GfxFeatureInstaller = (rt) => {
  const host = new FoliageHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'foliage', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('foliage', () => ({ on: host.on }));
};
