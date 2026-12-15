/**
 * The host half of acgl2's bloom (docs/acgl2-dropped-enhanced.md section 1): WHEN it runs. acgl2 owns the bloom (the `bloom` post stage on its post chain, `PostChain.bloom`); this
 * file decides, once per frame before the post chain is asked whether it is active, whether the bloom is on and writes that into the bloom record
 * (packages/world-geom/src/records/bloom.ts), which `install.ts` copies onto `acgl2.post.bloom`.
 *
 * On when the `bloom` effect is in force (the Medium and High tiers, the Graphics panel is unchanged) and the viewer is not in a sealed interior: the pre-acgl2 build's
 * `enabled: effects.bloom && !env.sealedInterior()` (post/bloom.ts:194 at 95ea11c5). It replaces that build's three pass, deleted with the three world draw.
 */
import { bloomRecord, type BloomRecord } from '@ac/world-geom/records/bloom.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface BloomHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the install reads. */
  record?: BloomRecord;
}

export class BloomHost {
  private readonly record: BloomRecord;

  constructor(opts: BloomHostOptions = {}) {
    this.record = opts.record ?? bloomRecord;
  }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): void {
    this.record.on = ctx.effects.bloom && !ctx.env.sealedInterior();
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installBloom: GfxFeatureInstaller = (rt) => {
  const host = new BloomHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'bloom', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('bloom', () => ({ on: bloomRecord.on }));
};
