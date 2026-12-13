/**
 * Enhanced Graphics Phase 4: sun shadows (gfx-wave-c-plan.md 3.1). High only.
 *
 * - Casters (casters.ts): `surfaceMeshHooks.prepared` flags each mesh at creation while shadows are wanted; the
 *   first frame after shadows turn on traverses the scene once for meshes created before. When shadows leave the
 *   effects in force the hook stays for SH_FREE_AFTER_MS (a shed restores without a traversal), then goes with the
 *   near-only set; back at Classic (NO_EFFECTS) both go at once and the maps are freed. The runtime does not tell a
 *   phase the CHOSEN effects, so the debounce stands in for "shadows not chosen". The near-only set is pruned of
 *   meshes no longer in the scene every SH_PRUNE_EVERY_FRAMES frames, whatever the gate, and every
 *   SH_PRUNE_EVERY_FRAMES frame steps that do not draw (the pipeline's `idle`: a norender page, a hidden tab).
 * - The pass (pass.ts): two private cascade lights, drawn by three's caster renderer once per Enhanced frame in
 *   this phase's frame hook `before`; `after` turns the receiver off.
 * - The receiver (receiver.ts): step `shadows`, compiled only while the chosen preset has shadows.
 * - Debug: switch `shadowAlphaCasters` (gfx-ab `fx:shadows-opaque`) and report `shadows` (per-cascade draw calls
 *   and triangles, read by gfx-ab's cost phase).
 */
import * as THREE from 'three';
import { surfaceMeshHooks } from '../../../models/MaterialFactory.js';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { casterSwitches, clearNearOnly, flagCaster, flagScene, pruneNearOnly, resolveCasters } from './casters.js';
import { SH_FREE_AFTER_MS, SH_PRUNE_EVERY_FRAMES } from './constants.js';
import { ShadowFrame, type ShadowFrameOptions } from './pass.js';
import { createShadowsStep } from './receiver.js';
import { addSunAimHook, SUN_AIM_DEBUG_SWITCH } from './sunAim.js';
import { sunShadowsLive } from './live.js';
import { SHADOW_INDOOR_SKIP_DEBUG_SWITCH } from './indoorSkip.js';

const anyEffect = (e: Readonly<GfxEffects>): boolean => Object.values(e).some((v) => v === true);

/** The surface-mesh hook this phase sets (exported for tests). */
export const SHADOW_CASTER_HOOK = (mesh: THREE.Mesh): void => { flagCaster(mesh); };

/** The caster bookkeeping: whether the hook is set and whether the scene still needs its one traversal. */
export class ShadowCasterHook {
  private wantRetrofit = false;
  /** How many retro-fit traversals ran (tests). */
  traversals = 0;

  get installed(): boolean { return surfaceMeshHooks.prepared === SHADOW_CASTER_HOOK; }

  /** Shadows turned on: set the hook and traverse once on the next frame (only if the hook was not already set). */
  enable(): void {
    if (this.installed) return;
    surfaceMeshHooks.prepared = SHADOW_CASTER_HOOK;
    this.wantRetrofit = true;
  }

  /** Shadows no longer wanted: clear the hook and the near-only set (a later enable traverses again). */
  disable(): void {
    if (this.installed) surfaceMeshHooks.prepared = null;
    this.wantRetrofit = false;
    clearNearOnly();
  }

  /** In the frame hook: the one pending traversal. */
  frame(scene: THREE.Object3D): void {
    if (!this.wantRetrofit) return;
    this.wantRetrofit = false;
    this.traversals++;
    flagScene(scene);
  }
}

/** The phase's per-frame work, exported for tests (installShadows wires one). */
export function createShadowsPhase(opts: ShadowFrameOptions = {}): {
  frame: ShadowFrame; casters: ShadowCasterHook;
  before(ctx: GfxFrameContext): void; after(): void; idle(scene: THREE.Object3D): void; effects(e: Readonly<GfxEffects>): void;
} {
  const frame = new ShadowFrame(opts);
  const casters = new ShadowCasterHook();
  const now = opts.now ?? (() => performance.now());
  /** When shadows went out of the effects in force with the hook still set (ms), or null. */
  let hookOffSince: number | null = null;
  /** Frame steps that did not draw (idle): the prune's clock on a page that draws seldom or never. */
  let idleSteps = 0;
  return {
    frame, casters,
    before(ctx) {
      // Whatever the gate (Medium, night, a dungeon): the near-only set never outgrows the scene.
      if (ctx.frame % SH_PRUNE_EVERY_FRAMES === 0) pruneNearOnly(ctx.scene);
      if (ctx.effects.shadows) {
        hookOffSince = null;
        casters.frame(ctx.scene);
        resolveCasters(ctx.scene, ctx.env);
      } else if (casters.installed) {
        // Shadows are out of the effects in force: a shed keeps the hook for the debounce (so a restore does not
        // traverse again); past it, as when the player chose a preset without shadows, the hook goes.
        const t = now();
        if (hookOffSince === null) hookOffSince = t;
        else if (t - hookOffSince >= SH_FREE_AFTER_MS) { casters.disable(); hookOffSince = null; }
      }
      frame.render(ctx);
    },
    after() { frame.endFrame(); },
    // A norender agent page or a hidden tab steps without drawing, so `before` (and its prune) never runs while
    // flagCaster keeps adding every new mesh: the maps held every deleted object's meshes, materials and textures.
    idle(scene) { if (++idleSteps % SH_PRUNE_EVERY_FRAMES === 0) pruneNearOnly(scene); },
    effects(e) {
      // The effects in force: the pass draws only with `shadows` (ShadowFrame.gate), so only then may a hidden caster drop a shadow.
      sunShadowsLive.on = e.shadows === true;
      if (e.shadows) casters.enable();
      else if (!anyEffect(e)) { casters.disable(); frame.free(); }
    },
  };
}

/** The shadow phase each runtime's installShadows made, for installSunAim. */
const phases = new WeakMap<object, { frame: ShadowFrame }>();

export const installShadows: GfxFeatureInstaller = (rt) => {
  const phase = createShadowsPhase();
  phases.set(rt, phase);
  rt.shader.add(createShadowsStep(phase.frame.uniforms, (ctx) => phase.frame.gate(ctx)));
  rt.pipeline.addFrameHook({ id: 'shadows', before: (ctx) => phase.before(ctx), after: () => phase.after(), idle: (scene) => phase.idle(scene) });
  rt.onEffects((e) => phase.effects(e));
  rt.debugSwitch('shadowAlphaCasters', (on) => { casterSwitches.alphaCasters = on; });
  rt.debugSwitch(SHADOW_INDOOR_SKIP_DEBUG_SWITCH, (on) => { phase.frame.indoorSkipDebug = on; });
  rt.debugInfo('shadows', () => phase.frame.report());
};

/**
 * The light half of the High sun aim (sunAim.ts): a frame hook that points the sun light at the disc for the rest of
 * the frame and puts it back after. Installed right after installShadows and after installLights (whose daylight gain
 * reads the retail light), before clouds and water; a runtime without installShadows gets nothing.
 */
export const installSunAim: GfxFeatureInstaller = (rt) => {
  const phase = phases.get(rt);
  if (!phase) return;
  addSunAimHook(rt, phase.frame);
  rt.debugSwitch(SUN_AIM_DEBUG_SWITCH, (on) => { phase.frame.aimEnabled = on; });
};
