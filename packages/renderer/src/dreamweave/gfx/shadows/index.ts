/**
 * Enhanced Graphics Phase 4: sun shadows (gfx-wave-c-plan.md 3.1). High only.
 *
 * - Casters (casters.ts): `surfaceMeshHooks.prepared` flags each mesh at creation while Enhanced has had shadows
 *   on since it attached; the first frame after shadows turn on traverses the scene once for meshes created
 *   before. Back at Classic (NO_EFFECTS) the hook is cleared and the maps are freed.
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
import { casterSwitches, flagCaster, flagScene } from './casters.js';
import { ShadowFrame, type ShadowFrameOptions } from './pass.js';
import { createShadowsStep } from './receiver.js';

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

  /** Back at Classic: clear the hook (a later enable traverses again). */
  disable(): void {
    if (this.installed) surfaceMeshHooks.prepared = null;
    this.wantRetrofit = false;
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
  before(ctx: GfxFrameContext): void; after(): void; effects(e: Readonly<GfxEffects>): void;
} {
  const frame = new ShadowFrame(opts);
  const casters = new ShadowCasterHook();
  return {
    frame, casters,
    before(ctx) {
      if (ctx.effects.shadows) casters.frame(ctx.scene);
      frame.render(ctx);
    },
    after() { frame.endFrame(); },
    effects(e) {
      if (e.shadows) casters.enable();
      else if (!anyEffect(e)) { casters.disable(); frame.free(); }
    },
  };
}

export const installShadows: GfxFeatureInstaller = (rt) => {
  const phase = createShadowsPhase();
  rt.shader.add(createShadowsStep(phase.frame.uniforms, (ctx) => phase.frame.gate(ctx)));
  rt.pipeline.addFrameHook({ id: 'shadows', before: (ctx) => phase.before(ctx), after: () => phase.after() });
  rt.onEffects((e) => phase.effects(e));
  rt.debugSwitch('shadowAlphaCasters', (on) => { casterSwitches.alphaCasters = on; });
  rt.debugInfo('shadows', () => phase.frame.report());
};
