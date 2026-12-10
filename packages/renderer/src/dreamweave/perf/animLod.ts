/**
 * DreamWeave perf (perf-lab candidate `anim-lod`, `?animlod=<metres>`): a creature that is NOT engaged and is farther from the player than a
 * distance lever stops animating, and so do looping DAT statics. One setting, default 80 m in DreamWeave; 0 or `off` turns it off (the
 * ablation switch for perf-ablate).
 *
 * Why. At the ml-density-100 combat view 98 creatures stand about, roughly 10 engaged; every one steps its sequence and recomputes every part
 * matrix each frame, and 401 looping statics (two setup ids) do the same (perf-lab combat recon: updateAnimations 3.3 ms, render.matrix 2.4 ms, of
 * which creature parts 71% and animated statics 20% of the visits). Skipping that work is the saving; making it cheaper was measured neutral.
 *
 * What FROZEN means (creatures: ServerObjectManager.updateAnimations; statics: StaticAnimationDriver.update):
 *   - the sequence is not stepped and the parts are not re-posed (no hooks fire either: footsteps and swing sounds of an object more than 80 m away
 *     are inaudible, and the retail 96 m activity gate, activityGate.ts, already skips the same step beyond 96 m);
 *   - the part matrices are not recomposed: every part below the root gets `matrixAutoUpdate = false` after one last compose (freezePoseNodes), so
 *     the scene's per-frame walk (three's, or the creature walk's) only recurses and multiplies when the root moves. The root keeps
 *     `matrixAutoUpdate`, so its position and heading go on updating;
 *   - a creature still gets its position: the MoveTo step and the physics step (RemotePhysics.update with no sequence offset, so the server's
 *     position nodes still interpolate the body) and the mesh sync run as for any object. Only a standing creature is ever held, though: one
 *     that walks, or is moved by a server position, is engaged (below), so a held body never glides on frozen legs.
 * Unfreezing (inside `lever - hysteresis`, or the creature becomes engaged) re-enables the compose and takes one ordinary step in the same
 * frame: nothing catches up and nothing pops, the sequence simply continues from where it stopped (the same rule as the 96 m gate, whose
 * reactivation retail does not catch up either).
 *
 * Who is NEVER frozen (an engaged signal; see EngagedSignals and animLodEngaged):
 *   - the local player, any player (ObjectDescriptionFlag.Player), and the player's selected or current target;
 *   - an object with motions pending (an action: a swing or a cast on ANYONE arrives as the creature's own action motion; also a link, a death
 *     fall, a style change: `MotionManager.motionsPending`), a streamed animation that missed and awaits its retry, or one that is holding for
 *     an animation;
 *   - the moment a creature dies (`justDied`: one engaged moment, then the 3 s tail; it may freeze again once the death has played and
 *     refreezes holding the Dead pose; a revive re-arms it);
 *   - an object in a combat stance (a style other than the table's default and NonCombat);
 *   - a creature that is MOVING (locomotion only: a walk or run, forward or backward, a sidestep or a turn; held postures such as Sitting,
 *     Sleeping and Crouch are standing and freeze) or DISPLACED (its body translated more than 5 cm or turned more than ~0.04 rad from where
 *     it was last seen standing, whatever the grounded flag says, so fliers thaw too) - owner ruling 2026-12-10;
 *   - and any object engaged within the last ENGAGED_HOLD_S seconds.
 * Of these, combat stance, moving and displaced count only inside the retail 96 m activity gate (the `stepped` test in
 * ServerObjectManager.animLodUpdate; activityGate.ts): beyond it nothing of the creature is stepped, so there is nothing to thaw. The
 * displacement anchor still follows the body there, so a creature that crosses back in has no stale displacement. A server motion for a
 * frozen creature reaches its MotionManager at once (applyParsedMotion), so the next frame sees `motionsPending` and wakes it.
 *
 * Hysteresis: freeze beyond the lever, unfreeze inside `lever - HYSTERESIS_M`.
 *
 * Switch. `?animlod=<metres>`: `0` / `off` / `false` / `no` turns it off on every build; a positive number sets the lever and is honoured only where
 * URL overrides are (a dev server or a VITE_ACJS_URL_OVERRIDES=1 build); otherwise the DreamWeave edition's 80 m, and off in the upstream edition.
 * `setAnimLodOverride` (acDebug.setAnimLod, the perf-lab `anim.lod.off` row) changes the lever live; the value is read every frame, and a creature
 * frozen when it goes to 0 thaws on its next update.
 */
import * as THREE from 'three';
import { MotionCommand } from '../../animation/MotionCommands.js';
import { isDreamWeave } from '../edition.js';
import { holdOwnedRoot, markFrozenIdentityLeaf } from './creatureWalk.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/** The DreamWeave default lever, metres. The owner tunes it; do not change it without them. */
export const ANIM_LOD_DREAMWEAVE_DEFAULT_M = 80;
/** A frozen object unfreezes once it is this much (m) inside the lever (capped at a quarter of it for a tiny lever). */
export const ANIM_LOD_HYSTERESIS_M = 5;
/** An engaged object stays unfrozen this long (s) after its last sign of engagement. */
export const ANIM_LOD_ENGAGED_HOLD_S = 3;

const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);

export interface AnimLodInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(). */
  urlOverrides: boolean;
}

/** The lever (metres, 0 = off) a page's URL and edition give. Pure: the tests call it. */
export function parseAnimLodParam(i: AnimLodInputs): number {
  const raw = new URLSearchParams(i.search).get('animlod');
  const v = raw === null ? null : raw.trim().toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return 0;
  if (v !== null && i.urlOverrides) {
    const n = Number(v);
    if (v !== '' && Number.isFinite(n) && n > 0) return n;
  }
  return i.dreamWeave ? ANIM_LOD_DREAMWEAVE_DEFAULT_M : 0;
}

let page: number | null = null;
let override: number | null = null;

/** The lever in force, metres; 0 = off. Read once from the URL, unless acDebug overrides it. */
export function animLodDistance(): number {
  if (override !== null) return override;
  page ??= parseAnimLodParam({
    search: typeof location !== 'undefined' ? location.search : '',
    dreamWeave: isDreamWeave(),
    urlOverrides: urlOverridesEnabled(),
  });
  return page;
}

/** acDebug / tests: set the lever (metres; 0 or a non-finite or negative value = off), or null to hand it back to the page. */
export function setAnimLodOverride(m: number | null): void {
  override = m === null ? null : (Number.isFinite(m) && m > 0 ? m : 0);
}
export function animLodOverride(): number | null { return override; }

/** What a frame did, for stats() / acDebug and the perf-lab control. Gauges are the last frame's; freezes / thaws run since the last report. */
export const animLodStats = {
  frozenCreatures: 0,
  animatedCreatures: 0,
  frozenStatics: 0,
  animatedStatics: 0,
  freezes: 0,
  thaws: 0,
};

/** Read the counters; the running ones (freezes, thaws) are reset by the read, the gauges are not. */
export function readAnimLodStats(): typeof animLodStats & { lever: number; animated: number; frozen: number } {
  const out = {
    ...animLodStats,
    lever: animLodDistance(),
    animated: animLodStats.animatedCreatures + animLodStats.animatedStatics,
    frozen: animLodStats.frozenCreatures + animLodStats.frozenStatics,
  };
  animLodStats.freezes = 0;
  animLodStats.thaws = 0;
  return out;
}

/** The distance (m) at which a frozen object unfreezes. */
export function animLodThawDistance(lever: number): number {
  return lever - Math.min(ANIM_LOD_HYSTERESIS_M, lever * 0.25);
}

/**
 * Whether an object `distSq` (m squared) from the player is frozen by distance: past the lever, or, if it was already frozen, still outside the
 * thaw distance. Lever <= 0 (off) and an unusable distance (NaN) never freeze. Engagement is a separate test (animLodEngaged).
 */
export function animLodFrozen(wasFrozen: boolean, distSq: number, lever: number): boolean {
  if (!(lever > 0) || !(distSq >= 0)) return false;
  const edge = wasFrozen ? animLodThawDistance(lever) : lever;
  return distSq > edge * edge;
}

/** The signals that keep a creature animating whatever its distance. */
export interface EngagedSignals {
  /** The local player, or any player (ObjectDescriptionFlag.Player). */
  isPlayer: boolean;
  /** The player's selected target (or current target). */
  selected: boolean;
  /**
   * A motion the frozen sequence would never show: MotionManager.motionsPending (an action, a link or a chain playing or queued), a
   * held animation, a streamed animation that missed and is waiting for its retry, or a death (a Dead substate with no link into it
   * sets none of the others).
   */
  motionsPending: boolean;
  /** The object is in a combat stance (a style other than the table default and NonCombat). */
  combatStance: boolean;
  /** The object's motion state is locomotion: a walk or run, a sidestep or a turn (animLodMoving); a held posture is not. */
  moving: boolean;
  /** The object's body translated or turned since the last time it was seen standing (animLodDisplaced): a server position update. */
  displaced: boolean;
}

/** A body moved less than this (m) from its anchor is standing (terrain settling, float noise); a walk covers it in a few frames. */
export const ANIM_LOD_MOVE_EPS_M = 0.05;
/** 1 - cos^2(angle / 2) of a turn from the anchor orientation that counts as turning: about 0.04 rad. */
export const ANIM_LOD_TURN_EPS = 4e-4;

/** Where an object stood when it was last seen standing still (AC axes, as RemotePhysicsObject.pos / orient). */
export interface MoveAnchor { x: number; y: number; z: number; qw: number; qx: number; qy: number; qz: number }

export function newMoveAnchor(pos: { x: number; y: number; z: number }, q: { w: number; x: number; y: number; z: number }): MoveAnchor {
  return { x: pos.x, y: pos.y, z: pos.z, qw: q.w, qx: q.x, qy: q.y, qz: q.z };
}

/**
 * Whether the body has translated (more than ANIM_LOD_MOVE_EPS_M) or turned (more than ANIM_LOD_TURN_EPS) from its anchor. When it has,
 * the anchor moves to where it is now, so a continuing move keeps reporting itself and a stop stops reporting. This is what notices a
 * server position update (UpdatePosition, interpolation) that moves a creature whose motion state still says it is standing.
 */
export function animLodDisplaced(a: MoveAnchor, pos: { x: number; y: number; z: number }, q: { w: number; x: number; y: number; z: number }): boolean {
  const dx = pos.x - a.x, dy = pos.y - a.y, dz = pos.z - a.z;
  const dot = q.w * a.qw + q.x * a.qx + q.y * a.qy + q.z * a.qz;
  const norm = (q.w * q.w + q.x * q.x + q.y * q.y + q.z * q.z) * (a.qw * a.qw + a.qx * a.qx + a.qy * a.qy + a.qz * a.qz);
  const turned = norm > 0 && 1 - (dot * dot) / norm > ANIM_LOD_TURN_EPS;
  if (!turned && dx * dx + dy * dy + dz * dz <= ANIM_LOD_MOVE_EPS_M * ANIM_LOD_MOVE_EPS_M) return false;
  a.x = pos.x; a.y = pos.y; a.z = pos.z; a.qw = q.w; a.qx = q.x; a.qy = q.y; a.qz = q.z;
  return true;
}

/** The forward commands that carry a creature somewhere: not a held posture (Sitting, Sleeping, Crouch ...) or any other standing substate. */
const LOCOMOTION: ReadonlySet<number> = new Set([
  MotionCommand.WalkForward, MotionCommand.WalkBackwards, MotionCommand.RunForward,
  MotionCommand.SideStepRight, MotionCommand.SideStepLeft, MotionCommand.TurnRight, MotionCommand.TurnLeft,
]);

/** Locomotion: a walk / run forward or backward, or a sidestep or a turn in motion. A creature holding a posture is standing. */
export function animLodMoving(ms: { forward: number; sidestep: number; turn: number } | undefined): boolean {
  return ms !== undefined && (LOCOMOTION.has(ms.forward) || ms.sidestep !== 0 || ms.turn !== 0);
}

/**
 * The exemption main.ts installs on the object manager: the player's selected object and current target keep animating at any
 * distance. Both are read live on every call (a selection changes between frames); guid 0 (nothing selected) is never exempt.
 */
export function makeAnimLodExempt(selected: () => number, target: () => number): (guid: number) => boolean {
  return (guid) => guid !== 0 && (guid === selected() || guid === target());
}

/**
 * The one call main.ts makes: installs the selected/target exemption on the object manager. `target` may be null (no target; the
 * game's current-target guid is `number | null`), which reads as 0. Both getters are read live on every call.
 */
export function installAnimLodExempt(
  som: { animLodExempt: ((guid: number) => boolean) | null },
  selected: () => number,
  target: () => number | null,
): void {
  som.animLodExempt = makeAnimLodExempt(selected, () => target() ?? 0);
}

/**
 * A node hung under a creature's (or a static's) skeleton that the animation does not pose: a wielded item's held copy, a particle
 * or spell-effect emitter, a light, a sprite. Other code moves these by writing their local transform, so the freeze leaves them
 * (and what hangs below them) on three's default walk.
 */
export function isAttachedNode(n: THREE.Object3D): boolean {
  if (n.userData?.wieldedGuid !== undefined) return true;
  const name = n.name;
  if (name.startsWith('wielded_') || name.startsWith('particle')) return true;
  const t = n as THREE.Object3D & { isLight?: boolean; isPoints?: boolean; isSprite?: boolean };
  return t.isLight === true || t.isPoints === true || t.isSprite === true;
}

/** True when any signal keeps the object animating. */
export function animLodEngaged(s: EngagedSignals): boolean {
  return s.isPlayer || s.selected || s.motionsPending || s.combatStance || s.moving || s.displaced;
}

/**
 * Freeze the pose of a subtree: compose every descendant's local matrix from its current transform once (so the matrix agrees with the pose
 * even if the last walk was skipped, e.g. a hidden subtree), then stop recomposing it. The root keeps its own auto-update. Returns the nodes
 * to hand to thawPoseNodes. A node added later is not in the list and keeps three's default.
 */
export function freezePoseNodes(root: THREE.Object3D, opts?: { self?: boolean; world?: boolean }): THREE.Object3D[] {
  const nodes: THREE.Object3D[] = [];
  const hold = (c: THREE.Object3D): void => {
    if (!c.matrixAutoUpdate) return;
    c.updateMatrix();
    c.matrixAutoUpdate = false;
    nodes.push(c);
    if (c.children.length === 0 && isIdentityMatrix(c.matrix)) markFrozenIdentityLeaf(c, true);
  };
  const visit = (n: THREE.Object3D): void => {
    for (let i = 0, l = n.children.length; i < l; i++) {
      const c = n.children[i];
      if (isAttachedNode(c)) continue; // not posed by the animation: it keeps three's default walk, with whatever hangs under it
      hold(c);
      visit(c);
    }
  };
  visit(root);
  if (opts?.self === true) hold(root);
  holdOwnedRoot(root, true);
  if (opts?.world === true) {
    // The root never moves (a placed static): compute every world matrix once, then keep the walk from multiplying them again. The page's
    // scene hands three's walk force every frame, which re-multiplies every node whose matrixAutoUpdate is off; matrixWorldAutoUpdate off is what
    // skips the multiply (the same flag freezeStaticTransform uses).
    root.updateMatrixWorld(true);
    const all = opts.self === true ? nodes : [...nodes];
    for (let i = 0; i < all.length; i++) {
      const n = all[i] as THREE.Object3D & { [WORLD_HELD]?: true };
      if (n.matrixWorldAutoUpdate === true) { n.matrixWorldAutoUpdate = false; n[WORLD_HELD] = true; }
    }
  }
  return nodes;
}

const WORLD_HELD: unique symbol = Symbol('dwAnimLodWorldHeld');

function isIdentityMatrix(m: THREE.Matrix4): boolean {
  const e = m.elements;
  return e[0] === 1 && e[5] === 1 && e[10] === 1 && e[15] === 1
    && e[1] === 0 && e[2] === 0 && e[3] === 0 && e[4] === 0 && e[6] === 0 && e[7] === 0
    && e[8] === 0 && e[9] === 0 && e[11] === 0 && e[12] === 0 && e[13] === 0 && e[14] === 0;
}

/** Undo freezePoseNodes: the next walk recomposes the nodes from their (re-posed) local transforms. */
export function thawPoseNodes(nodes: readonly THREE.Object3D[], root?: THREE.Object3D): void {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    n.matrixAutoUpdate = true;
    n.matrixWorldNeedsUpdate = true;
    markFrozenIdentityLeaf(n, false);
    const h = n as THREE.Object3D & { [WORLD_HELD]?: true };
    if (h[WORLD_HELD]) { n.matrixWorldAutoUpdate = true; delete h[WORLD_HELD]; }
  }
  if (root) holdOwnedRoot(root, false);
}
