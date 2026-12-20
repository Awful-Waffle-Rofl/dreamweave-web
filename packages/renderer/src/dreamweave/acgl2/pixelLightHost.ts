/**
 * The host half of acgl2's per-pixel lighting (the Ultra tier's F1a): WHEN it runs. acgl2 owns the lighting (shaders/pixelLight.ts, `FrameInput.pixelLight`); this file only reads the `pixelLight` effect once per
 * frame, before the frame input is built, and writes it into the pixelLight record (packages/world-geom/src/records/pixelLight.ts), which the frame input reads.
 *
 * The effect is on in the Ultra preset only (GfxSettings `ULTRA`); Classic..High never set it, so for them the record stays off and acgl2 never builds the per-pixel programs.
 */
import { pixelLightRecord, type PixelLightRecord } from '@ac/world-geom/records/pixelLight.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** What acgl2 drew the last frame with: true while its land, mesh and cell programs are the per-pixel variants (they are swapped in once linked, so this trails `on` by the compile). Written by frame.ts, read by the debug report. */
export const pixelLightDrawn = { active: false };

export interface PixelLightHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: PixelLightRecord;
}

export class PixelLightHost {
  private readonly record: PixelLightRecord;

  constructor(opts: PixelLightHostOptions = {}) {
    this.record = opts.record ?? pixelLightRecord;
  }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void {
    this.record.on = ctx.effects.pixelLight === true;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installPixelLight: GfxFeatureInstaller = (rt) => {
  const host = new PixelLightHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'pixelLight', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('pixelLight', () => ({ on: pixelLightRecord.on, active: pixelLightDrawn.active })); // `active`: the per-pixel programs are the ones drawing
};
