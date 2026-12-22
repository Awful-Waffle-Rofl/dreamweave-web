/**
 * The host half of the per-pixel fog from the character (the distance rule: fog is decided from the character, not from the camera on its boom). acgl2 owns the fog (shaders/common.ts `fragFog`,
 * Frame.fogOrigin); this file decides, once per frame before the frame input is built, whether the frame asks for it, and writes the answer into the fog origin record
 * (packages/world-geom/src/records/fogOrigin.ts), which the frame input reads into `FrameInput.fogFromCharacter`.
 *
 * On while Enhanced is active: any Graphics effect key is in force (Classic is `NO_EFFECTS`, every other preset turns at least one on), the same test as the detail fade. Classic keeps retail's per-vertex fog from
 * the eye, bit for bit. Whether the character is there to measure from (an anchor within a boom of the camera) is acgl2's call, per frame: Map View and the pre-login frames have none and fog from the eye.
 */
import { fogOriginRecord, type FogOriginRecord } from '@ac/world-geom/records/fogOrigin.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import { enhancedActive } from './detailFadeHost.js';

export interface FogOriginHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: FogOriginRecord;
}

export class FogOriginHost {
  private readonly record: FogOriginRecord;
  constructor(opts: FogOriginHostOptions = {}) { this.record = opts.record ?? fogOriginRecord; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.on = enhancedActive(ctx.effects); }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installFogOrigin: GfxFeatureInstaller = (rt) => {
  const host = new FogOriginHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'fogOrigin', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('fogOrigin', () => ({ on: fogOriginRecord.on }));
};
