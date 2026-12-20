/**
 * The host half of acgl2's per-pixel lighting (the Ultra tier's F1a): WHEN it runs. acgl2 owns the lighting (shaders/pixelLight.ts, `FrameInput.pixelLight`); this file only reads the `pixelLight` effect once per
 * frame, before the frame input is built, and writes it into the pixelLight record (packages/world-geom/src/records/pixelLight.ts), which the frame input reads.
 *
 * The effect is on in the Ultra preset only (GfxSettings `ULTRA`); Classic..High never set it, so for them the record stays off and acgl2 never builds the per-pixel programs.
 */
import { pixelLightRecord, type PixelLightRecord } from '@ac/world-geom/records/pixelLight.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** What acgl2 drew the last frame with: true while its land, mesh and cell programs are the per-pixel variants (they are swapped in once linked, so this trails `on` by the compile). Written by frame.ts, read by the debug report. */
export const pixelLightDrawn = { active: false };

/**
 * The `pixelLight` effect of the CHOSEN preset, kept between frames: written by the installer whenever the controller's effects change (`GfxRuntime.onEffects`, which also hears the state at install) and read by the acgl2
 * install when it builds the instance, so a player already on Ultra starts with the per-pixel programs and never compiles the per-vertex ones first. Not the per-frame record: that is false whenever no frame is running, which is when the instance is built.
 */
export const pixelLightChosen = { on: false };

export interface PixelLightHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: PixelLightRecord;
}

export class PixelLightHost {
  private readonly record: PixelLightRecord;

  constructor(opts: PixelLightHostOptions = {}) {
    this.record = opts.record ?? pixelLightRecord;
  }

  /**
   * The frame hook's `before`: write this frame's switch. It follows the CHOSEN preset, not the one in force: a frame-time shed from Ultra to High must not drop the per-pixel programs and recompile the world while the frame is
   * already slow (gfx/contract.ts: "a shed never recompiles"; `GradeHost.frame` does the same for `linearLight`). The per-pixel path costs the same fragment work whichever tier is in force, so shedding it would save nothing.
   */
  frame(ctx: Pick<GfxFrameContext, 'effects'>, chosen?: Readonly<GfxEffects>): void {
    this.record.on = (chosen ?? ctx.effects).pixelLight === true;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installPixelLight: GfxFeatureInstaller = (rt) => {
  const host = new PixelLightHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.onEffects((_e, _env, chosen) => { pixelLightChosen.on = chosen.pixelLight === true; });
  rt.pipeline.addFrameHook({ id: 'pixelLight', before: (ctx) => host.frame(ctx, rt.state().chosenEffects), after: () => host.endFrame() });
  rt.debugInfo('pixelLight', () => ({ on: pixelLightRecord.on, active: pixelLightDrawn.active })); // `active`: the per-pixel programs are the ones drawing
};
