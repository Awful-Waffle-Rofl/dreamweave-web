/**
 * The host half of acgl2's detail-level dither fade (V4, packages/acgl2/src/world/DetailFade.ts): WHEN a part's degrade-level switch cross-fades instead of popping. acgl2 owns
 * the fade (both levels draw for 0.25 s under complementary dither masks); this file decides, once per frame before the frame input is built, whether it is on, and writes
 * the answer into the detail-fade record (packages/world-geom/src/records/detailFade.ts), which the frame input reads.
 *
 * On while Enhanced is active: any Graphics effect key is in force (GfxSettings.ts: Classic is `NO_EFFECTS`, every other preset turns at least one on). It hangs off no
 * key of its own (the Graphics panel is unchanged). Classic keeps retail's pop and pays nothing.
 */
import { detailFadeRecord, type DetailFadeRecord } from '@ac/world-geom/records/detailFade.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** Is any effect key in force? (Enhanced active; Classic is `NO_EFFECTS`.) */
export function enhancedActive(effects: Readonly<GfxEffects>): boolean {
  for (const k in effects) if (effects[k as keyof GfxEffects]) return true;
  return false;
}

export interface DetailFadeHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: DetailFadeRecord;
}

export class DetailFadeHost {
  private readonly record: DetailFadeRecord;
  constructor(opts: DetailFadeHostOptions = {}) { this.record = opts.record ?? detailFadeRecord; }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: GfxFrameContext): void { this.record.on = enhancedActive(ctx.effects); }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installDetailFade: GfxFeatureInstaller = (rt) => {
  const host = new DetailFadeHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'detailFade', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('detailFade', () => ({ on: detailFadeRecord.on }));
};
