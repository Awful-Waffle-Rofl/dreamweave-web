/**
 * The host half of acgl2's bump from albedo and specular (the Ultra tier's F1b): WHEN it runs and how strongly. acgl2 owns the shading (shaders/bump.ts, `FrameInput.bump`); this file only reads the `bump` effect once per
 * frame, before the frame input is built, and writes it into the bump record (packages/world-geom/src/records/bump.ts), which the frame input reads.
 *
 * It rides on the per-pixel lighting: with `pixelLight` off the record stays off. The effect is on in the Ultra preset only (GfxSettings `ULTRA`). The strength is the one tunable: 1 by default, and the debug value
 * `bumpStrength` (`window.__ac.gfxDebug.set('bumpStrength', 0 | 1 | 2)`, debug pages and tools only, no UI) lets the owner see none, the default and twice the relief.
 */
import { bumpRecord, type BumpRecord } from '@ac/world-geom/records/bump.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** What acgl2 drew the last frame with: true while its land, mesh and cell programs carry the bump (they are swapped in once linked, so this trails `on` by the compile). Written by frame.ts, read by the debug report. */
export const bumpDrawn = { active: false };

/** The `bump` effect of the CHOSEN preset, kept between frames like `pixelLightChosen` (pixelLightHost.ts): the acgl2 install reads it when it builds the instance, so a player already on Ultra starts with the bump programs and never compiles the per-pixel set twice. */
export const bumpChosen = { on: false };

export interface BumpHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: BumpRecord;
}

export class BumpHost {
  private readonly record: BumpRecord;

  constructor(opts: BumpHostOptions = {}) {
    this.record = opts.record ?? bumpRecord;
  }

  /**
   * The frame hook's `before`: write this frame's switch. Like the per-pixel lighting it rides on, it follows the CHOSEN preset, not the one in force (PixelLightHost.frame): a frame-time shed from Ultra to High must not
   * rebuild the program set while the frame is already slow ("a shed never recompiles", gfx/contract.ts).
   */
  frame(ctx: Pick<GfxFrameContext, 'effects'>, chosen?: Readonly<GfxEffects>): void {
    const e = chosen ?? ctx.effects;
    this.record.on = e.bump === true && e.pixelLight === true;
  }

  /** The frame hook's `after`: the frame is spent (the strength stays: it is the knob's value, not the frame's). */
  endFrame(): void { this.record.on = false; }

  /** The debug knob: a finite, non-negative strength multiplier. Anything else is refused (false). */
  setStrength(v: number): boolean {
    if (!Number.isFinite(v) || v < 0) return false;
    this.record.strength = v;
    return true;
  }
}

export const installBump: GfxFeatureInstaller = (rt) => {
  const host = new BumpHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.onEffects((_e, _env, chosen) => { bumpChosen.on = chosen.bump === true; });
  rt.pipeline.addFrameHook({ id: 'bump', before: (ctx) => host.frame(ctx, rt.state().chosenEffects), after: () => host.endFrame() });
  rt.debugValue?.('bumpStrength', (v) => { host.setStrength(v); });
  rt.debugInfo('bump', () => ({ on: bumpRecord.on, strength: bumpRecord.strength, active: bumpDrawn.active })); // `active`: the bump programs are the ones drawing
};
