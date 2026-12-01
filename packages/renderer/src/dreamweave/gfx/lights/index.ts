/**
 * Enhanced Graphics Phase 3: outdoor lamps and torches, and elemental-weapon lights.
 *
 * - Outdoor statics: the streamer's world hooks feed `staticLightIndex` (staticLights.ts) at load time,
 *   whatever the preset; this installer only gives it the Setup lookup.
 * - Weapons: WeaponLightTracker (weaponLights.ts) finds glowing wielded items from the server objects.
 * - Each Enhanced frame (`prepareLights`, run once per frame from whichever asks first: the scaffold's
 *   `needsRawLight` or this phase's frame hook): update the camera's matrices, gather the candidates (no
 *   static light while the viewer is in a sealed interior), pick the nearest DW_L_MAX, and upload them
 *   with the daylight gain (lightSet.ts).
 * - The step (`lights`) is compiled into every Enhanced program and switched by uniforms only: with the
 *   effect off, or no light near, `dwLCount` is 0 and the scaffold keeps the retail line.
 */
import type { GfxEffects } from '../contract.js';
import type { GfxWorldEnv } from '../env.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { createLightsStep, daylightGain, DW_L_MAX, selectLights, writeLightUniforms } from './lightSet.js';
import { staticLightIndex, type StaticLightIndex, type WorldLight } from './staticLights.js';
import { WeaponLightTracker } from './weaponLights.js';

/** The per-frame state of the light set. Exported for tests. */
export class LightsFrame {
  readonly weapons = new WeaponLightTracker();
  private lastFrame = -1;
  private count = 0;
  private readonly candidates: WorldLight[] = [];
  private readonly picked: WorldLight[] = [];

  constructor(private readonly statics: Pick<StaticLightIndex, 'all'>) {}

  /** This frame's light count (0 before any prepare). */
  get live(): number { return this.count; }

  /** Build and upload this frame's set once; later calls in the same frame return the same count. */
  prepare(ctx: GfxFrameContext): number {
    if (ctx.frame === this.lastFrame) return this.count;
    this.lastFrame = ctx.frame;
    if (!ctx.effects.lights) {
      if (this.weapons.count) this.weapons.reset();
      return this.count = writeLightUniforms([], null, 0);
    }
    const env = ctx.env;
    // The uniforms are view space: the camera must be this frame's, not the last draw's.
    ctx.camera.updateMatrixWorld();
    const cands = this.candidates;
    cands.length = 0;
    if (!env.sealedInterior()) for (const l of this.statics.all()) cands.push(l);
    this.weapons.collect(env, ctx.frame, cands);
    const cam = ctx.camera.matrixWorld.elements;
    selectLights(cands, { x: cam[12], y: cam[13], z: cam[14] }, DW_L_MAX, this.picked);
    return this.count = writeLightUniforms(this.picked, ctx.camera.matrixWorldInverse, daylightGain(env.sun()));
  }

  /** Back to nothing (lights off, or Classic). */
  reset(): void {
    this.weapons.reset();
    this.lastFrame = -1;
    this.count = writeLightUniforms([], null, 0);
  }
}

export const installLights: GfxFeatureInstaller = (rt) => {
  staticLightIndex.setResolver((id) => rt.env().loadSetupModel(id));
  const frame = new LightsFrame(staticLightIndex);
  rt.shader.add(createLightsStep((ctx) => frame.prepare(ctx)));
  rt.pipeline.addFrameHook({ id: 'lights', before: (ctx) => { frame.prepare(ctx); } });
  rt.onEffects((e: Readonly<GfxEffects>, _env: GfxWorldEnv) => {
    if (!e.lights) frame.reset();
  });
};
