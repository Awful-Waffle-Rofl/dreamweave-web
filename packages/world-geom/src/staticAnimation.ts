/**
 * A DAT static's default animation, stepped without a scene graph (the pose math of the renderer's StaticAnimationDriver, three-free).
 *
 * Retail: every DAT static whose Setup has a DefaultAnimation is a looping CPhysicsObj. CPartArray::InitDefaults @ 00518980 appends
 * AnimData(default_anim_id, low 0, high -1, 30 fps); CPhysics::UseTime @ 00509950 calls animate_static_object @ 00513df0 each
 * quantum: CPartArray::Update(dt) (no root motion), the parts' frames, then process_hooks. A step longer than HUGE_QUANTUM (2 s)
 * only resets the clock. The three.js renderer's driver (world/StaticAnimationDriver.ts) owns the scene-graph side (finding the
 * part objects, the animation LOD freeze, DAT streaming); the acgl2 renderer reuses this for the part frames.
 *
 * A part frame is the AC-axes model-local Frame the animation plays (`Frame`: origin and orientation, Z-up). To pose a part, convert
 * it with acFrameMatrix (acFrame.ts) or, as the renderer does onto an Object3D, position (x, z, y) and quaternion (-x, -z, -y, w).
 * The returned array is the player's own cache: valid until the next step, copy it to keep it.
 */
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { AnimationPlayer, type HookCallback } from './AnimationPlayer.js';

/** CPhysicsObj::animate_static_object: a step longer than HUGE_QUANTUM resets the clock without advancing. */
export const HUGE_QUANTUM = 2;

/** Whether a quantum advances a static's animation: positive and no longer than HUGE_QUANTUM. */
export function staticStepAllowed(dt: number): boolean {
  return dt > 0 && !(dt > HUGE_QUANTUM);
}

export class StaticDefaultAnimation {
  readonly player = new AnimationPlayer();

  /** Starts the loop at frame 0 (CPartArray::InitDefaults: AnimData(anim, low 0, high -1, 30 fps), looping). `anim` must have frames. */
  constructor(anim: Animation, onHook?: HookCallback) {
    this.player.play(anim, 0, -1, 30, 1.0, true);
    if (onHook) this.player.onHook(onHook);
  }

  /** The part frames of the current pose (frame 0 right after construction). */
  pose(): Frame[] {
    return this.player.getPartTransforms();
  }

  /** `step(buf[i])` without boxing the quantum (AnimationPlayer.updateFrom): the per-frame path of a renderer that must not allocate. */
  stepFrom(buf: Float64Array, i: number): Frame[] {
    this.player.updateFrom(buf, i);
    return this.player.getPartTransforms();
  }

  /** Advance the loop by `dt` seconds (the caller applies `staticStepAllowed`) and return the new part frames. Hooks fire during the step. */
  step(dt: number): Frame[] {
    this.player.update(dt);
    return this.player.getPartTransforms();
  }
}
