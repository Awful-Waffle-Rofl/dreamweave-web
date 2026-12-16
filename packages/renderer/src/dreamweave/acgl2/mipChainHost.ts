/**
 * The host half of the full mip chains on the Enhanced tiers: WHEN the object, building and env-cell textures sample past retail's 4 levels. acgl2 stores and uploads the whole
 * chain of every such texture already (TextureArrays builds it to 1 px and allocates it with texStorage3D) and only keeps the sampler's TEXTURE_MAX_LEVEL at retail's cap
 * (`ImgTex::CreateD3DTexture @ 0053edb0`), so a distant building or object can shimmer where the 4th level is still 1/8 of the size. This hook writes the mip chain record
 * (packages/world-geom/src/records/mipChain.ts) once per frame: true exactly while the `aniso` effect is in force (Low and up), false in Classic (`NO_EFFECTS`), which keeps retail's 4.
 * No new Graphics key: the effect is the anisotropy one, whose boost belongs with the same "sharper at a distance" tiers.
 */
import { mipChainRecord, type MipChainRecord } from '@ac/world-geom/records/mipChain.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface MipChainHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: MipChainRecord;
}

export class MipChainHost {
  private readonly record: MipChainRecord;
  /** What the last frame wrote. */
  full = false;

  constructor(opts: MipChainHostOptions = {}) { this.record = opts.record ?? mipChainRecord; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: GfxFrameContext): void { this.full = this.record.full = ctx.effects.aniso === true; }

  /** The frame hook's `after`: the frame is spent (a frame the hook did not run reads retail's 4). */
  endFrame(): void { this.record.full = false; }
}

export const installMipChain: GfxFeatureInstaller = (rt) => {
  const host = new MipChainHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'mipChain', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('mipChain', () => ({ full: host.full }));
};
