/**
 * Soft glow edges (effect key `softGlow`): a camera-facing glow (a particle sprite, an additive dat surface) or a ground decal (the player ring) is a flat polygon, and where it crosses terrain or
 * a wall the depth test stops it on a hard straight line. With the effect on, acgl2 takes a snapshot of the opaque depth before the alpha list and fades each glow over the last SOFT_GLOW_FADE_M
 * metres in front of the surface (packages/acgl2/src/shaders/softDepth.ts, draw/SoftDepth.ts). This file follows the effect and writes the fade distance, once per frame before the frame input is
 * built, into the soft glow record (packages/world-geom/src/records/softGlow.ts), which the frame input reads into `FrameInput.softGlow`.
 *
 * Off (Classic, Low, or the key switched off): the record holds 0, acgl2 takes no snapshot and no program reads one, and the frame draws as it did. The player ring reads the same switch
 * (playerRingHost.ts) to draw as a depth-window decal instead of a depth-tested mesh.
 */
import { softGlowRecord, type SoftGlowRecord } from '@ac/world-geom/records/softGlow.js';
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** The fade distance in metres (a copy of the acgl2 constant, kept here so the host does not import the renderer package's internals): see SOFT_FADE_M in shaders/softDepth.ts. */
export const SOFT_GLOW_FADE_M = 0.6;

/** Whether the soft glow is on for these effects. */
export function softGlowOn(e: Readonly<GfxEffects>): boolean { return e.softGlow === true; }

export interface SoftGlowHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: SoftGlowRecord;
}

export class SoftGlowHost {
  private readonly record: SoftGlowRecord;

  constructor(opts: SoftGlowHostOptions = {}) {
    this.record = opts.record ?? softGlowRecord;
  }

  /** The frame hook's `before`: write this frame's fade distance. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.fadeM = softGlowOn(ctx.effects) ? SOFT_GLOW_FADE_M : 0; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.fadeM = 0; }
}

export const installSoftGlow: GfxFeatureInstaller = (rt) => {
  const host = new SoftGlowHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'softGlow', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('softGlow', () => ({ fadeM: softGlowRecord.fadeM }));
};
