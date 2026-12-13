import * as THREE from 'three';
import { nearCasterRecord, shadowPassGate, sunShadowsLive } from '../gfx/shadows/live.js';
import { CASTER_ANGLE_SLACK, CASTER_SLACK_M, inCasterVolume, type NearCasterVolume } from './offscreenObjects.js';

/**
 * A5.5 - three.js stops posing the objects acgl2 draws.
 *
 * Under `?acgl2=1` a server object acgl2 poses and files is drawn by acgl2; three still ran its per-object work for it every frame:
 * `applyPartTransforms` (a position and quaternion write on every part node, each firing the quaternion change callback) and the scene's
 * matrix walk over every `part_N` subtree (about 47 nodes for a creature), for nodes that are hidden for the main pass. This module is the
 * switch for that work. A root is "pose-skipped" while:
 *   - `AnimatedEntity.update` still steps the animation (hooks, sounds, root motion, `partFramesOf` for the acgl2 feed) but does not write the part nodes;
 *   - the owned matrix walk (`creatureWalk.ts`) updates the root and its non-part children but does not descend into `part_N`.
 * The part nodes then hold the pose they had when the skip began (their world matrices are stale too).
 *
 * WHO MAY READ A SKIPPED PART, and what each reader gets (the audit of A5.5; every line was traced to its call, not inferred from a miss):
 *   - The acgl2 feed reads the ROOT (`mesh.position`, `quaternion`, `scale`: `writeEntry`), the part frames from the animation player
 *     (`partFramesOf`) and `userData` of the parts (`partStateOf`). None of them is a part matrix.
 *   - Emitters that ride a part (`PhysicsScriptPlayer.makeEmitterFrameSource.getFrame`) compose the part's world matrix from its local
 *     transform (`updateWorldMatrix(true, false)`): they call `ensureThreePoseFor` first, which poses the object from the animation's current
 *     frame and un-skips it.
 *   - The nametag height (measured once per object through `Box3.setFromObject`, which composes from locals) and `objectScreenPoint` call it too.
 *   - three's sun shadow pass casts server objects (the caster exclusion covers terrain, buildings and statics only) from the part world
 *     matrices, so a root is skipped only when it cannot be a caster this frame: no pass expected (`sunShadowsLive.on && shadowPassGate.on`),
 *     or, with the pass on, a creature outside the near cascade's caster volume (`mayCastShadow`). A wrong guess is corrected by the net the
 *     feed hangs on `nearCasterPoseNet`, which runs after the cascade is fitted and before any caster draws.
 *   - Picking: `ServerObjectManager.pickNearest` is given a `skip` for every object acgl2 drew (A5.3), so a skipped root is never ray-tested;
 *     with the feed detached nothing is skipped.
 *   - Held items: acgl2 attaches its own copy; the host's `wielded_*` copy under the part is hidden and is not read. A holder with a light
 *     on a copy is never taken by acgl2 (`heldEligible`), so its parts are never skipped.
 *   - `DegradeLod.updateParts` decomposes part world matrices to choose three's level holders. For a skipped root those are hidden meshes, so a
 *     stale choice draws nothing; the un-skip refreshes the matrices, so the next frame's choice is right.
 *   - `ObjectLightCarrier.sync` reads the OWNER (the object root) only.
 * Everything else that touches a part node goes through `ensureThreePoseFor` or does not run while the object is acgl2's.
 *
 * Un-skipping (`wakeThreePose`) is exact and immediate: it poses the parts from the animation's current frame, clears the flag and brings the
 * subtree's matrices up to date. The feed calls it whenever it gives an object back to three (unfile, teardown, fault, release, a knob), before
 * three's main pass.
 */

const SKIPPED: unique symbol = Symbol('dwThreePoseSkipped');
const SOURCE: unique symbol = Symbol('dwThreePoseSource');

type PoseRoot = THREE.Object3D & { [SKIPPED]?: true; [SOURCE]?: () => void };

/** Roots that are pose-skipped now (the net and the knob wake them without a walk of the scene). */
const skippedRoots = new Set<THREE.Object3D>();

/** Counters for tests and the perf tools: roots skipped now, and wakes since the page started. */
export const threePoseStats = { skipped: 0, wakes: 0 };

/** Register how to pose `root`'s parts from its animation's CURRENT frame (no step, no hooks). Without a source a root is never skipped. */
export function registerThreePoseSource(root: THREE.Object3D, pose: () => void): void {
  (root as PoseRoot)[SOURCE] = pose;
}

/** Forget `root`'s source (its animation moved to another group): a skipped root is woken first. */
export function clearThreePoseSource(root: THREE.Object3D): void {
  wakeThreePose(root);
  delete (root as PoseRoot)[SOURCE];
}

export function hasThreePoseSource(root: THREE.Object3D): boolean { return (root as PoseRoot)[SOURCE] !== undefined; }

/** True while `root`'s part nodes are not being posed or walked. */
export function isThreePoseSkipped(root: THREE.Object3D): boolean { return (root as PoseRoot)[SKIPPED] === true; }

/**
 * Start (or stop) skipping `root`'s part poses. Starting needs a registered source; stopping is `wakeThreePose` (poses, then clears).
 * Returns whether the root is skipped afterwards.
 */
export function setThreePoseSkipped(root: THREE.Object3D, on: boolean): boolean {
  const r = root as PoseRoot;
  if (!on) { wakeThreePose(root); return false; }
  if (r[SKIPPED] === true) return true;
  if (r[SOURCE] === undefined) return false;
  r[SKIPPED] = true;
  skippedRoots.add(root);
  threePoseStats.skipped = skippedRoots.size;
  return true;
}

/** Pose `root` from its animation's current frame, refresh its subtree's matrices and stop skipping it. A root that is not skipped costs one property read. */
export function wakeThreePose(root: THREE.Object3D): void {
  const r = root as PoseRoot;
  if (r[SKIPPED] !== true) return;
  delete r[SKIPPED];
  skippedRoots.delete(root);
  threePoseStats.skipped = skippedRoots.size;
  threePoseStats.wakes++;
  r[SOURCE]?.();
  root.updateMatrixWorld(true);
}

/** Wake every skipped root (the feed's release, a knob, a failure of the net). */
export function wakeAllThreePose(): void {
  if (skippedRoots.size === 0) return;
  for (const root of [...skippedRoots]) wakeThreePose(root);
}

/** For a reader holding a part (or any node under a server object): wake the skipped root above it, if any. Walks the parents only when something is skipped. */
export function ensureThreePoseFor(node: THREE.Object3D | null | undefined): void {
  if (skippedRoots.size === 0) return;
  for (let n: THREE.Object3D | null | undefined = node; n; n = n.parent) {
    if ((n as PoseRoot)[SKIPPED] === true) { wakeThreePose(n); return; }
  }
}

// ---- the shadow rule ------------------------------------------------------------------------------------------------------------------------

/** How far (m) a creature's parts can reach from its root origin, for the volume test: a generous fixed bound (offscreenObjects measures it per root; this is only the pose rule). */
export const CREATURE_REACH_M = 12;

const _sphere = new THREE.Sphere();
const _volume: NearCasterVolume = { center: new THREE.Vector3(), sun: new THREE.Vector3(0, 1, 0), radius: 0, pullback: 0, centerDepth: 0 };

/**
 * Whether three's sun shadow pass may draw this root's parts as casters. False when no pass is expected; with the pass on, a non-creature may (it can
 * cast in the far cascade) and a creature only inside the near cascade's caster volume (creature parts cast nowhere else, shadows/casters.ts). The root's
 * position is its world position (server-object roots sit directly under the scene, the block origin included).
 */
export function mayCastShadow(root: THREE.Object3D, creature: boolean): boolean {
  if (!(sunShadowsLive.on && shadowPassGate.on)) return false;
  if (!creature || !nearCasterRecord.valid) return true;
  const r = nearCasterRecord;
  _volume.center.set(r.cx, r.cy, r.cz);
  _volume.sun.set(r.sx, r.sy, r.sz);
  _volume.radius = r.radius;
  _volume.pullback = r.pullback;
  _volume.centerDepth = r.centerDepth;
  _sphere.center.copy(root.position);
  _sphere.radius = CREATURE_REACH_M * Math.max(1, root.scale.x);
  return inCasterVolume(_sphere, _volume.center, _volume, CASTER_SLACK_M + (r.radius + r.pullback) * CASTER_ANGLE_SLACK);
}
