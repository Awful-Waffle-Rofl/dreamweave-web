/**
 * The host half of acgl2's per-pixel lighting (the Ultra tier's F1a): WHEN it runs. acgl2 owns the lighting (shaders/pixelLight.ts, `FrameInput.pixelLight`); this file only reads the `pixelLight` effect once per
 * frame, before the frame input is built, and writes it into the pixelLight record (packages/world-geom/src/records/pixelLight.ts), which the frame input reads.
 *
 * The effect key is defined by the Ultra preset work (GfxSettings / contract); it is read through `PixelLightEffects` so this file compiles on a tree where the key is absent (it then reads false: nothing changes).
 */
import { pixelLightRecord, type PixelLightRecord } from '@ac/world-geom/records/pixelLight.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** The slice of the effects table this host reads. */
export interface PixelLightEffects { pixelLight?: boolean }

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
    this.record.on = (ctx.effects as PixelLightEffects).pixelLight === true;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installPixelLight: GfxFeatureInstaller = (rt) => {
  const host = new PixelLightHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'pixelLight', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('pixelLight', () => ({ on: pixelLightRecord.on }));
};
