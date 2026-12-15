/**
 * The host half of acgl2's lamp / torch glow lights (packages/acgl2/src/world/GlowLights.ts): WHEN they shine and how bright. acgl2 owns the lights (the landblock statics'
 * Setup lights, picked per frame into its Lights block) and draws them per fragment on terrain and objects; this file decides, once per frame before the frame input is built,
 * whether the feature is on and writes the gain into the glow record (packages/world-geom/src/records/glow.ts), which the frame input reads.
 *
 * On when the `lights` effect is in force (the Medium and High tiers, the Graphics panel is unchanged) and the viewer is not in a sealed interior (an outdoor lamp never lights
 * a dungeon). The gain is the pre-acgl2 build's daylight gain (`glowGain`): full at night, nearly gone under a noon sun. The sun is the sky lights record's.
 * The weapon glow (elemental weapons and missiles, weaponGlow.ts) rides the same switch: `record.weaponGain` is the daylight gain outdoors (the pre-acgl2 build applied one gain to every
 * light it picked, weapons included), but the night gain while the viewer is in an env cell (sealed interior, or the indoor view of a building): no sun reaches a cell, so the daylight
 * fade that keeps a lamp from competing with the sun has nothing to compete with, and a torch-bearer in an inn at noon must still glow (the pre-acgl2 gain followed the sky clock there).
 * That gain does not step at a doorway: between two non-zero targets (0.12 at noon outdoors, 0.8 in a cell) it ramps over WEAPON_GAIN_RAMP_S (0.4 s), so a torch-bearer stepping in or out
 * does not pop and the sunlit yard seen through the door does not take a night-strength pool in one frame. Entering or leaving the effect (0 to a gain) is not ramped: off is off, exactly
 * as without this file. The ramp time is a default (the owner can change the constant).
 * It replaces the host's old gfx/lights pass (three PointLight-free per-pixel loop in three's materials), deleted with the three world draw.
 */
import { GLOW_GAIN_NIGHT, glowGain, glowRecord, type GlowRecord } from '@ac/world-geom/records/glow.js';
import { skyLights as sharedLights, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface GlowHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: GlowRecord;
  /** The sky lights record the sun is read from (tests inject). Default: the shared one. */
  lights?: SkyLightsRecord;
  /** Seconds, monotonic (tests inject a fake clock). Default: performance.now() / 1000. */
  now?: () => number;
}

/** A full swing of the weapon gain (0 to GLOW_GAIN_NIGHT) takes this long (seconds); a smaller swing takes proportionally less. */
export const WEAPON_GAIN_RAMP_S = 0.4;

export class GlowHost {
  private readonly record: GlowRecord;
  private readonly lights: SkyLightsRecord;
  private readonly now: () => number;
  /** The ramped weapon gain and when it last moved. */
  private wgNow = 0;
  private wgAt = 0;
  /** The gain the last frame wrote (0: off). */
  gain = 0;
  /** The weapon glow gain the last frame wrote (0: off). */
  weaponGain = 0;

  constructor(opts: GlowHostOptions = {}) {
    this.record = opts.record ?? glowRecord;
    this.lights = opts.lights ?? sharedLights;
    this.now = opts.now ?? ((): number => performance.now() / 1000);
  }

  /** The frame hook's `before`: write this frame's gain. */
  frame(ctx: GfxFrameContext): void {
    let g = 0, wg = 0;
    if (ctx.effects.lights) {
      const sealed = ctx.env.sealedInterior();
      const d = this.lights.sunDir;
      const len = Math.hypot(d[0], d[1], d[2]);
      const day = glowGain(len > 1e-9 ? d[1] / len : 0, this.lights.sunIntensity);
      if (!sealed) g = day;
      wg = sealed || ctx.env.indoorView() ? GLOW_GAIN_NIGHT : day;
    }
    // Ramp between two non-zero targets; 0 (the effect off) and the first frame of the effect are exact.
    const t = this.now();
    if (wg > 0 && this.wgNow > 0) {
      const step = (Math.max(0, t - this.wgAt) / WEAPON_GAIN_RAMP_S) * GLOW_GAIN_NIGHT;
      wg = this.wgNow < wg ? Math.min(wg, this.wgNow + step) : Math.max(wg, this.wgNow - step);
    }
    this.wgNow = wg; this.wgAt = t;
    this.gain = this.record.gain = g;
    this.weaponGain = this.record.weaponGain = wg;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.gain = 0; this.record.weaponGain = 0; }
}

export const installGlow: GfxFeatureInstaller = (rt) => {
  const host = new GlowHost();
  // Not `rendersWithThree`: the gain is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'glow', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('glow', () => ({ gain: host.gain, weaponGain: host.weaponGain }));
};
