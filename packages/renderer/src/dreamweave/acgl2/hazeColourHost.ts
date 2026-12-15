/**
 * The host half of acgl2's haze colour tint (docs/acgl2-dropped-enhanced.md section 14): WHEN it is wanted and how strongly. acgl2 owns the tint (the sky probe, the fog-mix step in the land,
 * mesh and cell programs, Frame.look.z); this file decides, once per frame before the frame input is built, whether the `haze` effect is in force and what fraction of the tint applies, and
 * writes that into the haze record (packages/world-geom/src/records/haze.ts), which the frame input reads into `FrameInput.haze` / `FrameInput.hazeFade`.
 *
 * The guards are the pre-acgl2 build's colour guards (haze/index.ts at 95ea11c5, `before` :219-224 and `colour` :168-190): the tint applies only outdoors (not a sealed interior), with distance fog on, not
 * in map view, and while the sky's keyframes carry world fog; an environs override fades it out with the override's own blend (`1 - transition`, 0 from transition 1 up).
 * Deviation: that build also left the probe un-refreshed while an environs override (or any guarded stretch: map view, no distance fog) was active and kept the last unfogged cube. acgl2's probe keeps
 * refreshing while `haze` is on (one 16 px face a second): the probe sees `sky.fogOverrideActive` in its restart signature, so an override starting or ending restarts the cycle, and a face drawn during
 * an override takes the main Frame's fog, so the cube then holds a FOGGED sky. The fade (`1 - transition`) bounds the visible effect.
 * The effect being off is not a guard: acgl2 then has no probe at all.
 */
import { hazeRecord, type HazeRecord } from '@ac/world-geom/records/haze.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface HazeColourHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: HazeRecord;
}

export class HazeColourHost {
  private readonly record: HazeRecord;

  constructor(opts: HazeColourHostOptions = {}) {
    this.record = opts.record ?? hazeRecord;
  }

  /** The frame hook's `before`: write this frame's switch and fade. */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): void {
    const r = this.record;
    r.on = ctx.effects.haze;
    if (!r.on) { r.fade = 0; return; }
    const env = ctx.env;
    const guarded = env.mapView() || !env.distanceFogEnabled() || env.sealedInterior() || !env.worldFogActive();
    r.fade = guarded ? 0 : env.fogOverrideActive() ? Math.max(0, 1 - env.fogOverrideTransition()) : 1;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; this.record.fade = 0; }
}

export const installHazeColour: GfxFeatureInstaller = (rt) => {
  const host = new HazeColourHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'hazeColour', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('hazeColour', () => ({ on: hazeRecord.on, fade: hazeRecord.fade }));
};
