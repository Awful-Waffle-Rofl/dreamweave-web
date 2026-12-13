import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { MotionManager } from './MotionManager.js';
import type { SequenceMotion } from './SequenceFrame.js';
import { setPartHost, type PartHost } from '../models/ElidedParts.js';

/**
 * 30 Hz limb posing (H8, default on since H14): another object's part pose is recomposed at most once per MIN_QUANTUM (1/30 s), the way retail's
 * `CPhysics::UseTime @ 00509950` only runs `update_object @ 00515d10` once that much time has accumulated, and its parts read
 * `CSequence::get_curr_animframe @ 00524970` (the whole keyframe, floor of the frame number, no blend) from there. Between ticks the part nodes and
 * `posedFrames()` keep the last pose, so three and the acgl2 feed see no change. The sequence itself still steps every frame (root motion, hooks and
 * the body's step smoothing are untouched); only the recompose is quantised.
 *
 * Who is exempt: an entity whose `everyFrame` is true. That is the default of a new entity, and it is what the host leaves on the local player's own
 * character and on what that character wields (ServerObjectManager hands every OTHER object to the 30 Hz path). The own character keeps the smooth pose:
 * it is the one object the player watches, and its body is the one drawn with the step smoother.
 *
 * Knobs: `?animquantum=0` (`setAnimQuantum(false)`) turns the quantum off for everyone; `?animquantum=all` (`setAnimQuantumAll(true)`) quantises the
 * exempt entities too (a test knob). `setAnimQuantumBlend(true)` keeps the keyframe blend inside the 30 Hz pose (default off: whole keyframes, as retail).
 */
export const POSE_MIN_QUANTUM = 1 / 30;
let poseQuantumOn = true;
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
 * Collect a setup group's DIRECT `part_N` children, indexed by N (holes are
 * null). SetupModelRenderer adds every part straight to the root group
 * (placement frames are model-local absolute, not nested), while wielded-
 * item meshes attached UNDER a part carry their own `part_N`-named
 * sub-parts — a deep traverse would let an item's `part_0` shadow the
 * owner's `part_0` (BUG.own-objdescevent-dropped).
 */
export function collectPartObjects(group: THREE.Object3D): (THREE.Object3D | null)[] {
  const partMap = new Map<number, THREE.Object3D>();
  let maxIndex = -1;
  for (const child of group.children) {
    const match = child.name.match(/^part_(\d+)$/);
    if (match) {
      const idx = parseInt(match[1], 10);
      partMap.set(idx, child);
      if (idx > maxIndex) maxIndex = idx;
    }
  }
  const parts: (THREE.Object3D | null)[] = [];
  for (let i = 0; i <= maxIndex; i++) parts.push(partMap.get(i) ?? null);
  return parts;
}

/**
 * Apply per-part Frame transforms (AC axes, model-local — what
 * CPartArray::SetFrame writes into each CPhysicsPart) to the collected part
 * objects, converting AC Z-up to Three.js Y-up (swap Y and Z).
 */
export function applyPartTransforms(partObjects: readonly (THREE.Object3D | null)[], transforms: readonly Frame[]): void {
  const count = Math.min(transforms.length, partObjects.length);
  for (let i = 0; i < count; i++) {
    const obj = partObjects[i];
    const frame = transforms[i];
    if (!obj || !frame) continue;
    obj.position.set(frame.origin.x, frame.origin.z, frame.origin.y);
    obj.quaternion.set(
      -frame.orientation.x,
      -frame.orientation.z,
      -frame.orientation.y,
      frame.orientation.w,
    );
  }
}

/**
 * AnimatedEntity — bridges animation playback to a Three.js Group.
 *
 * Takes a Three.js Group (from SetupModelRenderer) whose children are
 * named `part_0`, `part_1`, etc., and a MotionManager that produces
 * per-part Frame transforms each tick. Applies interpolated transforms
 * to child meshes each frame.
 */
export class AnimatedEntity {
  group: THREE.Group;
  readonly motionManager: MotionManager;
  private partObjects: THREE.Object3D[] = [];
  /** The pose last written onto the parts by `updateQuantised` (copies: the player's own buffer changes on its next step), and the time carried since. */
  private readonly held: Frame[] = [];
  private heldLen = 0;
  private poseCarry = 0;
  private heldGen = 0;
  /**
   * True (the default) = pose from the sequence every frame. The host clears it on every object that is not the local player's character or
   * something that character wields, which puts them on the 30 Hz path (`update` -> `updateQuantised`). See the note at POSE_MIN_QUANTUM.
   */
  everyFrame = true;

  /**
   * ElidedParts: a dormant part that becomes a node mid-life (an emitter rides it) joins this entity's part array
   * already posed from the sequence's current frame, so it follows the animation from then on.
   */
  private readonly partHost: PartHost = {
    // The pose the nodes were last given: the held 30 Hz pose when there is one, else the live frames.
    frameOf: (index) => this.posedFrames()[index],
    partAdded: (index, node) => { this.partObjects[index] = node; },
  };

  constructor(group: THREE.Group, portalDb: DatDatabase) {
    this.group = group;
    this.motionManager = new MotionManager(portalDb);

    // Collect part children sorted by part index
    this.collectParts();
    setPartHost(group, this.partHost);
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
   * Advance animation by deltaTime and apply part transforms to meshes.
   * `motion` collects the object's root motion (see AnimationPlayer.update).
   */
  update(deltaTime: number, motion?: SequenceMotion): void {
    if (poseQuantumOn && (!this.everyFrame || quantumAll)) { this.updateQuantised(deltaTime, motion); return; }
    this.motionManager.update(deltaTime, motion);

    const transforms = this.motionManager.getPartTransforms();
    if (transforms.length === 0) return;

    // This write is not the held pose: an object that drops out of the quantised path (the catch-all loop's `update`) must not leave its
    // held copy behind for `posedFrames` to hand the acgl2 feed while the nodes show something newer.
    this.dropHeld();
    this.applyPartTransforms(transforms);
  }

  /**
   * `update` on the 30 Hz path (`update` calls it for every entity that is not `everyFrame`): the sequence steps now, the parts are recomposed only
   * once at least POSE_MIN_QUANTUM has accumulated (the carry then restarts, as `CPhysicsObj::update_object`'s does). The first pose after a
   * (re)bind is written at once.
   */
  updateQuantised(deltaTime: number, motion?: SequenceMotion): void {
    this.motionManager.update(deltaTime, motion);
    if (this.heldGen !== quantumGen) { this.dropHeld(); this.heldGen = quantumGen; }
    this.poseCarry += deltaTime;
    if (this.heldLen > 0 && this.poseCarry < POSE_MIN_QUANTUM) return;
    this.poseCarry = 0;
    // The retail pose: the whole keyframe, read without a copy (holdAndApply copies it into the held pose).
    const transforms = quantumBlend ? this.motionManager.getPartTransforms() : this.motionManager.getKeyframePose();
    if (transforms.length === 0) return;
    this.holdAndApply(transforms);
  }

  /**
   * The part frames the parts were last posed with: the held copy when `updateQuantised` has posed this entity, else the player's current ones.
   * Valid until the next pose; read, never kept.
   */
  posedFrames(): readonly Frame[] {
    return this.heldLen > 0 && poseQuantumOn && this.heldGen === quantumGen ? this.held : this.motionManager.getPartTransforms();
  }

  private holdAndApply(transforms: readonly Frame[]): void {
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
    applyPartTransforms(this.partObjects, held);
  }

  /** Forget the held pose: the next `updateQuantised` writes one at once (a rebuilt group's parts have not been posed). */
  private dropHeld(): void {
    this.heldLen = 0;
    this.poseCarry = 0;
  }

  /**
   * Pose the parts from the sequence's CURRENT frame without advancing it: no step, no hooks, no root motion.
   * Retail does this on every `CPhysicsObj::set_frame` / `add_obj_to_cell` / `InitObjectEnd` (`CPartArray::SetFrame @ 00519310`
   * -> `UpdateParts @ 005190f0` reads `CSequence::get_curr_animframe @ 00524970`, the placement frame only when the sequence has
   * no animation), and `DoObjDescChanges @ 00519210` swaps the parts but leaves the sequence, so a rebuilt part shows the
   * pose the object already had. An object the 96 m activity gate holds inactive never reaches `update()`, so the creation and
   * the appearance rebuild pose it through this.
   */
  poseCurrent(): void {
    const transforms = this.motionManager.getPartTransforms();
    if (transforms.length === 0) return;
    if (this.heldLen > 0 && this.heldGen === quantumGen) { this.poseCarry = 0; this.holdAndApply(quantumBlend ? transforms : this.motionManager.getKeyframePose()); return; }
    this.applyPartTransforms(transforms);
  }

  /**
   * Apply per-part Frame transforms to Three.js child objects.
   * Converts AC coordinate system (Z-up) to Three.js (Y-up).
   */
  private applyPartTransforms(transforms: Frame[]): void {
    applyPartTransforms(this.partObjects, transforms);
  }

  /**
   * Re-collect part bindings after the group's `part_N` children were
   * replaced in place (BUG.own-objdescevent-dropped — appearance updates
   * transplant new part meshes into the same Group; without this the
   * animation keeps posing the removed, disposed parts).
   */
  refreshParts(): void {
    this.dropHeld();
    this.collectParts();
  }

  /**
   * Drive a rebuilt Group (a remote object's appearance update builds a new
   * one — ServerObjectManager.updateAppearance) with the same MotionManager:
   * retail DoObjDescChanges swaps only the parts, the CPhysicsObj's motion
   * state carries on. Without this the animation keeps posing the discarded
   * group and the visible character slides around in its rest pose.
   */
  rebind(group: THREE.Group): void {
    setPartHost(this.group, null);
    this.dropHeld();
    this.group = group;
    this.collectParts();
    setPartHost(group, this.partHost);
  }

  /**
   * Collect child objects sorted by part index from the group.
   *
   * Only DIRECT children are considered: SetupModelRenderer adds all parts
   * straight to the root group (placement frames are model-local absolute,
   * not nested), while wielded-item meshes attached UNDER a part carry
   * their own `part_N`-named sub-parts — a deep traverse would let an
   * item's `part_0` shadow the player's `part_0` when parts are collected
   * after a wield attachment (BUG.own-objdescevent-dropped).
   */
  private collectParts(): void {
    // Parts are named 'part_0', 'part_1', etc.
    this.partObjects = collectPartObjects(this.group).map((p) => p ?? null!);
  }
}
