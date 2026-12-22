/**
 * The host half of acgl2's foliage effects (Enhanced effects `foliage` and `smoothAlphaTest`): WHEN they are on. acgl2 owns the how. One switch, two looks:
 * the wind sway (V5: the `partSway` vertex function, the per-part sway record the loader writes for vegetation, `FrameInput.sway`; a program variant, the Frame block carries nothing for it) and the
 * alpha-to-coverage leaf edge (E9: packages/acgl2/src/draw/Pipelines.ts `makeA2cPipelines`, the `u_pass` 3 branch of the mesh and cell programs, gl/CoverageMips.ts; `FrameInput.foliageA2c`).
 * `smoothAlphaTest` (the four-tap alpha-test coverage, Medium and High, `FrameInput.smoothAlphaTest`) rides the same record as `smoothAlpha`.
 * This file follows the `foliage` effect (the Low, Medium and High tiers; the Graphics panel is unchanged, Classic is `NO_EFFECTS` and never has it) and writes it, once per frame before the frame input
 * is built, into the foliage record (packages/world-geom/src/records/foliage.ts), which the frame input reads into both fields.
 *
 * The sway has no pre-acgl2 counterpart (owner, 2026-12-15: a new look hung on the same key). The A2C edge replaces the pre-acgl2 build's gfx/foliage installer (a `surfaceMaterialHooks.sync` over three
 * materials, at 95ea11c5), deleted with the three world draw. Whether the target is multisampled is acgl2's question, not the host's.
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

  /** The `smoothAlphaTest` effect is on in the frame last written. */
  get smoothAlpha(): boolean { return this.record.smoothAlpha; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.on = ctx.effects.foliage === true; this.record.smoothAlpha = ctx.effects.smoothAlphaTest === true; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; this.record.smoothAlpha = false; }
}

export const installFoliage: GfxFeatureInstaller = (rt) => {
  const host = new FoliageHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'foliage', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('foliage', () => ({ on: host.on, smoothAlpha: host.smoothAlpha }));
};
