/**
 * The host half of acgl2's foliage wind sway (docs/acgl2-dropped-enhanced.md, V5): WHEN it runs. acgl2 owns the sway (the `partSway` vertex function, the per-part sway record the loader
 * writes for vegetation, `FrameInput.sway`; the Frame block carries nothing for it, the sway is a program variant); this file follows the `foliage` effect (the Low, Medium and High tiers; the Graphics panel is unchanged, Classic is `NO_EFFECTS` and never has it)
 * and writes it, once per frame before the frame input is built, into the foliage record (packages/world-geom/src/records/foliage.ts), which the frame input reads into `FrameInput.sway`.
 *
 * There is no pre-acgl2 counterpart: the `foliage` key shipped the alpha-to-coverage leaf edge (E9), not motion. This is a new look hung on the same key (owner, 2026-12-15).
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

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.on = ctx.effects.foliage; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installFoliage: GfxFeatureInstaller = (rt) => {
  const host = new FoliageHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'foliage', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('foliage', () => ({ on: foliageRecord.on }));
};
