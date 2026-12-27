import type { PoseEnds } from '@ac/world-geom';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { MotionManager } from './MotionManager.js';
import type { SequenceMotion } from './SequenceFrame.js';

/**
 * 30 Hz limb posing (H8; OFF by default since the acgl2 frame-time headroom, opt in with `?animquantum=1`): when on, another object's part pose is recomposed at most once per MIN_QUANTUM (1/30 s), the way retail's
 * `CPhysics::UseTime @ 00509950` only runs `update_object @ 00515d10` once that much time has accumulated, and its parts read
 * `CSequence::get_curr_animframe @ 00524970` (the whole keyframe, floor of the frame number, no blend) from there. Between ticks `posedFrames()` keeps the last pose, so the acgl2 feed sees no change. The sequence itself still steps every frame (root motion, hooks and
 * the body's step smoothing are untouched); only the recompose is quantised.
 *
 * Who is exempt: an entity whose `everyFrame` is true. That is the default of a new entity, and it is what the host leaves on the local player's own
 * character and on what that character wields (ServerObjectManager hands every OTHER object to the 30 Hz path). The own character keeps the smooth pose:
 * it is the one object the player watches, and its body is the one drawn with the step smoother.
 *
 * Default: the quantum is off, so every entity poses every frame with the keyframe blend, as the own character does. Knobs: `?animquantum=1` (`setAnimQuantum(true)`) turns the quantum on; `?animquantum=all` (`setAnimQuantumAll(true)`) turns it on and quantises the
 * exempt entities too (a test knob). `?animquantum=blend` (`setAnimQuantumBlend(true)`) turns it on and keeps the keyframe blend inside the 30 Hz pose (default off: whole keyframes, as retail).
 */
export const POSE_MIN_QUANTUM = 1 / 30;
let poseQuantumOn = false;
let quantumAll = false;
let quantumBlend = false;
/** Bumped by every change of a knob: an entity's held pose from before it is stale (the nodes were posed by the other path since). */
let quantumGen = 0;
export function setAnimQuantum(on: boolean): boolean {
  if (poseQuantumOn !== !!on) quantumGen++;
  poseQuantumOn = !!on;
  return poseQuantumOn;
}
export function animQuantumEnabled(): boolean {
  return poseQuantumOn;
}
/** Test knob: the entities that pose every frame (the own character and what it wields) are quantised too. */
export function setAnimQuantumAll(on: boolean): boolean {
  if (quantumAll !== !!on) quantumGen++;
  quantumAll = !!on;
  return quantumAll;
}
export function animQuantumAll(): boolean {
  return quantumAll;
}
/** Whether the 30 Hz pose keeps the keyframe blend (default false: whole keyframes, retail). */
export function setAnimQuantumBlend(on: boolean): boolean {
  if (quantumBlend !== !!on) quantumGen++;
  quantumBlend = !!on;
  return quantumBlend;
}
export function animQuantumBlend(): boolean {
  return quantumBlend;
}

/**
 * AnimatedEntity - one object's animation: a MotionManager that steps the sequence and produces per-part Frames (AC axes, model-local; what
 * CPartArray::SetFrame writes into each CPhysicsPart). It owns no scene node: the object's `ObjectRecord` is written from `posedFrames()` by the host
 * (`ServerObjectManager.partFramesOf` -> `writePartFrames`), and acgl2 draws from the record. The animation is the same whatever the object's appearance:
 * an ObjDesc rebuild changes the parts, not the sequence.
 */
export class AnimatedEntity {
  readonly motionManager: MotionManager;
  /** The pose last written by `updateQuantised` (copies: the player's own buffer changes on its next step), and the time carried since. */
  private readonly held: Frame[] = [];
  private heldLen = 0;
  private poseCarry = 0;
  private heldGen = 0;
  /**
   * True (the default) = pose from the sequence every frame. The host clears it on every object that is not the local player's character or
   * something that character wields, which puts them on the 30 Hz path (`update` -> `updateQuantised`). See the note at POSE_MIN_QUANTUM.
   */
  everyFrame = true;

  constructor(portalDb: DatDatabase) {
    this.motionManager = new MotionManager(portalDb);
  }

  /**
   * Initialize animation from the model's default MotionTable.
   * Returns true if MotionTable was loaded and default stance started.
   */
  initFromMotionTable(motionTableId: number): boolean {
    if (!motionTableId) return false;

    const mt = this.motionManager.loadMotionTable(motionTableId);
    if (!mt) return false;

    return this.motionManager.setDefaultStance(1.0);
  }

  /**
   * Advance animation by deltaTime. `posedFrames()` then holds the pose.
   * `motion` collects the object's root motion (see AnimationPlayer.update).
   */
  update(deltaTime: number, motion?: SequenceMotion): void {
    if (poseQuantumOn && (!this.everyFrame || quantumAll)) { this.updateQuantised(deltaTime, motion); return; }
    this.motionManager.update(deltaTime, motion);

    // This write is not the held pose: an object that drops out of the quantised path (the catch-all loop's `update`) must not leave its
    // held copy behind for `posedFrames` to hand the acgl2 feed while the sequence shows something newer.
    this.dropHeld();
  }

  /**
   * `update` on the 30 Hz path (`update` calls it for every entity that is not `everyFrame`): the sequence steps now, the pose is recomposed only
   * once at least POSE_MIN_QUANTUM has accumulated (the carry then restarts, as `CPhysicsObj::update_object`'s does). The first pose after a
   * drop is written at once.
   */
  updateQuantised(deltaTime: number, motion?: SequenceMotion): void {
    this.motionManager.update(deltaTime, motion);
    if (this.heldGen !== quantumGen) { this.dropHeld(); this.heldGen = quantumGen; }
    this.poseCarry += deltaTime;
    if (this.heldLen > 0 && this.poseCarry < POSE_MIN_QUANTUM) return;
    this.poseCarry = 0;
    // The retail pose: the whole keyframe, read without a copy (hold copies it into the held pose).
    const transforms = quantumBlend ? this.motionManager.getPartTransforms() : this.motionManager.getKeyframePose();
    if (transforms.length === 0) return;
    this.hold(transforms);
  }

  /**
   * The part frames the object is posed with: the held copy when `updateQuantised` has posed this entity, else the player's current ones.
   * Valid until the next pose; read, never kept.
   */
  posedFrames(): readonly Frame[] {
    return this.heldLen > 0 && poseQuantumOn && this.heldGen === quantumGen ? this.held : this.motionManager.getPartTransforms();
  }

  /** The frame arrays `posedFrames()` lies between, without blending them (the off-camera cull's reach, dreamweave/perf/offCameraPose.ts). */
  poseEnds(out: PoseEnds): void {
    if (this.heldLen > 0 && poseQuantumOn && this.heldGen === quantumGen) { out.from = this.held; out.to = this.held; return; }
    this.motionManager.poseEnds(out);
  }

  private hold(transforms: readonly Frame[]): void {
    const n = transforms.length;
    const held = this.held;
    for (let i = 0; i < n; i++) {
      const f = transforms[i];
      if (!f) { held[i] = f; continue; }
      let h = held[i];
      if (!h) { h = held[i] = { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } as Frame; }
      h.origin.x = f.origin.x; h.origin.y = f.origin.y; h.origin.z = f.origin.z;
      h.orientation.x = f.orientation.x; h.orientation.y = f.orientation.y; h.orientation.z = f.orientation.z; h.orientation.w = f.orientation.w;
    }
    held.length = n;
    this.heldLen = n;
  }

  /** Forget the held pose: the next `updateQuantised` writes one at once. */
  private dropHeld(): void {
    this.heldLen = 0;
    this.poseCarry = 0;
  }

  /**
   * The object shows the sequence's CURRENT frame without advancing it: no step, no hooks, no root motion, and no held 30 Hz pose (the next
   * `updateQuantised` writes one at once). Retail does this on every `CPhysicsObj::set_frame` / `add_obj_to_cell` / `InitObjectEnd`
   * (`CPartArray::SetFrame @ 00519310` -> `UpdateParts @ 005190f0` reads `CSequence::get_curr_animframe @ 00524970`, the placement frame only when the
   * sequence has no animation), and `DoObjDescChanges @ 00519210` swaps the parts but leaves the sequence, so a rebuilt part shows the pose the object
   * already had. An object the 96 m activity gate holds inactive never reaches `update()`, so the creation and the appearance rebuild call this.
   */
  poseCurrent(): void {
    this.dropHeld();
  }
}
