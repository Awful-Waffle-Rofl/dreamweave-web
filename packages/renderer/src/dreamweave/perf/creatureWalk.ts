/**
 * DreamWeave perf (creature walk, `?creaturewalk=`): a server object's subtree gets its own matrix walk in place of three's
 * recursive `Object3D.updateMatrixWorld`.
 *
 * Why. A crowd's cost in the scene's per-frame matrix walk is per object, not per draw: at the ml-fight-replay view (213 server
 * objects) hiding them all removed 5.58 ms of render.matrix (perf-lab ml-fight-replay ablate.json, objects.hidden). A creature
 * here is a root, one Group per part (`part_N`, posed by the animation) and one Mesh per surface under each part (ModelRenderer
 * .createMesh), about 47-49 nodes (tools/bench-creature-walk.ts --census). Half of those nodes are the per-surface Meshes, whose
 * local transform is the identity: three still composes that identity every frame and multiplies the part's world matrix by it,
 * and reaches each node through a virtual method call.
 *
 * What changes. `ownObjectWalk(root)` gives the root an instance `updateMatrixWorld`. With the switch on it runs `walkOwned`, which
 * computes exactly what three's walk computes, node for node, in a plain recursive function:
 *   - every node: `updateMatrix()` when matrixAutoUpdate, world = parent world x local when matrixWorldNeedsUpdate or forced (and
 *     matrixWorldAutoUpdate), the same force handed down, matrixWorldNeedsUpdate cleared - three r186's own order;
 *   - a LEAF whose local transform is the identity (position 0, quaternion identity, scale 1) and that has no override: its local
 *     matrix is set to the identity (what compose would write) and its world matrix is a copy of its parent's (what the multiply by
 *     the identity gives, up to the sign of a zero element);
 *   - a node whose class or instance replaces updateMatrixWorld (ObjectLightCarrier, a particle system, another owned root) is
 *     handed to its own method with the force three would hand it, and its subtree is its own business, as in three.
 * The walk runs at the same moment three's did (inside the scene's walk at render time, through HiddenSubtreeMatrixSkip), so every
 * reader sees the same matrices at the same point of the frame: DegradeLod (last frame's, as before), the object batch's instance
 * sync (this frame's, from onBeforeRender), picking, nameplates, the shadow pass, frustum culling.
 *
 * Switch. On in DreamWeave; `?creaturewalk=0` runs three's own walk (the instance method then forwards to Object3D's). The value is
 * read on every call, so `setCreatureWalkOverride` (acDebug.setCreatureWalk, the perf-lab `creature.walk.off` row) flips it live: both
 * paths produce the same matrices, so a flip changes nothing but the cost. Roots are marked with OWNED_WALK so HiddenSubtreeMatrixSkip
 * still skips a hidden owned root (it treats overriding nodes as always-walk) and MatrixInvariant still checks it.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';
import { isDreamWeave } from '../edition.js';
import { isThreePoseSkipped } from './threePose.js';

/** Marks a root whose updateMatrixWorld is the owned walk (not a behaviour of its own): skip-when-hidden and the invariant treat it as plain. */
export const OWNED_WALK: unique symbol = Symbol('dwOwnedWalk');

/** On in DreamWeave pending the live A/B; `?creaturewalk=0` turns it off on every build. */
export const CREATURE_WALK_DREAMWEAVE_DEFAULT = true;
const creatureWalkPage: () => boolean = pagePerfSwitch('creaturewalk', CREATURE_WALK_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** Tools, tests and acDebug: force the walk on or off (null: the page's switch). Takes effect on the next walk. */
export function setCreatureWalkOverride(on: boolean | null): void { override = on; }
/** The override in force (null: none). */
export function creatureWalkOverride(): boolean | null { return override; }
/** `?creaturewalk=`: whether owned roots run the owned walk this frame. */
export function creatureWalkOn(): boolean { return override ?? creatureWalkPage(); }

/** Owned-walk calls since the last read (the perf-lab control counts them per frame). */
export const creatureWalkStats = { walks: 0, poseSkippedWalks: 0 };

const baseUpdateMatrixWorld = THREE.Object3D.prototype.updateMatrixWorld;

/** A leaf the animation LOD holds whose local matrix is the identity (animLod.freezePoseNodes marks it): its world matrix is its parent's. */
const FROZEN_IDENTITY: unique symbol = Symbol('dwFrozenIdentity');
/** A root the animation LOD holds: what its world matrix was last computed from (28 numbers: valid, position, quaternion, scale, has-parent, parent world matrix). */
const FROZEN_REST: unique symbol = Symbol('dwFrozenRest');

type Owned = THREE.Object3D & { [OWNED_WALK]?: true; [FROZEN_IDENTITY]?: true; [FROZEN_REST]?: Float64Array };

/** Mark (or unmark) a held leaf whose local matrix is the identity: the walk then copies its parent's world matrix only when that changed. */
export function markFrozenIdentityLeaf(n: THREE.Object3D, on: boolean): void {
  if (on) (n as Owned)[FROZEN_IDENTITY] = true;
  else delete (n as Owned)[FROZEN_IDENTITY];
}

/**
 * Hold (or release) an owned root for the animation LOD. A held root whose local transform AND parent world matrix are unchanged since its
 * world matrix was last computed does not recompose or re-multiply, whatever force it is handed: its world matrix cannot have changed, and
 * neither can a held part's below it. (The page's scene composes its own matrix every frame, so three hands every top-level object force
 * every frame; without this the force would re-multiply every held node anyway.) Its subtree is still visited, so a node that asks (an
 * unfrozen child, a node added later) recomputes. A root that is not an owned walk root is left alone.
 */
export function holdOwnedRoot(root: THREE.Object3D, held: boolean): void {
  if (!isOwnedWalkRoot(root)) return;
  if (held) { if ((root as Owned)[FROZEN_REST] === undefined) (root as Owned)[FROZEN_REST] = new Float64Array(28); }
  else delete (root as Owned)[FROZEN_REST];
}

/** True for a root ownObjectWalk installed. */
export function isOwnedWalkRoot(o: THREE.Object3D): boolean { return (o as Owned)[OWNED_WALK] === true; }

/** True when `o` must be handed to its own updateMatrixWorld (a class or instance override other than the owned walk). */
function delegates(o: THREE.Object3D): boolean {
  return o.updateMatrixWorld !== baseUpdateMatrixWorld && (o as Owned)[OWNED_WALK] !== true;
}

/** Quaternion's stored components (three keeps them in `_x`.. `_w` behind accessors; read directly, as compose's own getters return them). */
type RawQuaternion = { _x: number; _y: number; _z: number; _w: number };

/** `n`'s local transform is the identity, as compose would read it. */
function identityLocal(n: THREE.Object3D): boolean {
  const p = n.position, s = n.scale;
  if (p.x !== 0 || p.y !== 0 || p.z !== 0 || s.x !== 1 || s.y !== 1 || s.z !== 1) return false;
  const q = n.quaternion as unknown as RawQuaternion;
  return q._w === 1 && q._x === 0 && q._y === 0 && q._z === 0;
}

/** Three r186 Object3D.updateMatrixWorld(force) for `n` and its subtree, without the per-node method dispatch. */
export function walkOwned(n: THREE.Object3D, force: boolean): void {
  if (n.matrixAutoUpdate) n.updateMatrix();
  if (n.matrixWorldNeedsUpdate || force) {
    if (n.matrixWorldAutoUpdate === true) {
      if (n.parent === null) n.matrixWorld.copy(n.matrix);
      else n.matrixWorld.multiplyMatrices(n.parent.matrixWorld, n.matrix);
    }
    n.matrixWorldNeedsUpdate = false;
    force = true;
  }
  walkChildren(n, force);
}

/** The children half of walkOwned: `n`'s own matrices are final, `force` is what three hands its children. */
function walkChildren(n: THREE.Object3D, force: boolean): void {
  const children = n.children;
  for (let i = 0, l = children.length; i < l; i++) {
    const c = children[i];
    if (delegates(c)) { c.updateMatrixWorld(force); continue; }
    if (c.children.length === 0) {
      // An identity leaf: compose would write the identity and set matrixWorldNeedsUpdate, so its world matrix is always rewritten
      // to parent world x identity, which is the parent's world matrix.
      if (c.matrixAutoUpdate) {
        if (identityLocal(c)) {
          c.matrix.identity();
          if (c.matrixWorldAutoUpdate === true) c.matrixWorld.copy(n.matrixWorld);
          c.matrixWorldNeedsUpdate = false;
          continue;
        }
      } else if ((c as Owned)[FROZEN_IDENTITY] === true) {
        // A held identity leaf: its matrix is not recomposed, and its world matrix follows its parent's only when that was rewritten.
        if (force || c.matrixWorldNeedsUpdate) {
          if (c.matrixWorldAutoUpdate === true) c.matrixWorld.copy(n.matrixWorld);
          c.matrixWorldNeedsUpdate = false;
        }
        continue;
      }
    }
    walkOwned(c, force);
  }
}

/** A held root's local transform and its parent's world matrix equal the ones its world matrix was computed from. */
function restUnchanged(n: THREE.Object3D, r: Float64Array): boolean {
  if (r[0] !== 1) return false;
  const p = n.position, q = n.quaternion as unknown as RawQuaternion, s = n.scale;
  if (!(r[1] === p.x && r[2] === p.y && r[3] === p.z && r[4] === q._x && r[5] === q._y && r[6] === q._z && r[7] === q._w
    && r[8] === s.x && r[9] === s.y && r[10] === s.z)) return false;
  const par = n.parent;
  if (par === null) return r[11] === 0;
  if (r[11] !== 1) return false;
  const e = par.matrixWorld.elements;
  for (let i = 0; i < 16; i++) if (r[12 + i] !== e[i]) return false;
  return true;
}

function captureRest(n: THREE.Object3D, r: Float64Array): void {
  const p = n.position, q = n.quaternion as unknown as RawQuaternion, s = n.scale;
  r[0] = 1; r[1] = p.x; r[2] = p.y; r[3] = p.z; r[4] = q._x; r[5] = q._y; r[6] = q._z; r[7] = q._w; r[8] = s.x; r[9] = s.y; r[10] = s.z;
  const par = n.parent;
  if (par === null) { r[11] = 0; return; }
  r[11] = 1;
  const e = par.matrixWorld.elements;
  for (let i = 0; i < 16; i++) r[12 + i] = e[i];
}

/** A `part_N` node (a direct child of a server object's root): what the pose skip (threePose.ts) leaves out of the walk. */
function isPartNode(c: THREE.Object3D): boolean { return c.name.length > 5 && c.name.startsWith('part_'); }

/**
 * walkOwned for a root whose part poses are skipped (A5.3 -> A5.5, threePose.ts): the root's own matrices and every child that is not a `part_N`
 * node (object lights, anchors) are walked as ever; the part subtrees are left as they were, stale until the root wakes.
 */
function walkOwnedSkippingParts(n: THREE.Object3D, force: boolean): void {
  if (n.matrixAutoUpdate) n.updateMatrix();
  if (n.matrixWorldNeedsUpdate || force) {
    if (n.matrixWorldAutoUpdate === true) {
      if (n.parent === null) n.matrixWorld.copy(n.matrix);
      else n.matrixWorld.multiplyMatrices(n.parent.matrixWorld, n.matrix);
    }
    n.matrixWorldNeedsUpdate = false;
    force = true;
  }
  const children = n.children;
  for (let i = 0, l = children.length; i < l; i++) {
    const c = children[i];
    if (isPartNode(c)) continue;
    if (delegates(c)) { c.updateMatrixWorld(force); continue; }
    walkOwned(c, force);
  }
}

function ownedUpdateMatrixWorld(this: THREE.Object3D, force?: boolean): void {
  if (!creatureWalkOn()) { baseUpdateMatrixWorld.call(this, force); return; }
  creatureWalkStats.walks++;
  const rest = (this as Owned)[FROZEN_REST];
  if (isThreePoseSkipped(this)) {
    creatureWalkStats.poseSkippedWalks++;
    walkOwnedSkippingParts(this, force === true);
    // The part world matrices are no longer what the rest capture says: the first walk after the wake must be a full one.
    if (rest !== undefined) rest[0] = 0;
    return;
  }
  if (rest !== undefined) {
    // A held root at rest (same local transform and parent world as its last walk): its world matrix is current whatever force it was handed,
    // so skip its compose and multiply, and with them the forced multiply of every held node below it. Anything else walks as a stock root does.
    if (this.matrixAutoUpdate && !this.matrixWorldNeedsUpdate && restUnchanged(this, rest)) { walkChildren(this, false); return; }
    walkOwned(this, force === true);
    captureRest(this, rest);
    return;
  }
  walkOwned(this, force === true);
}

/** Whether roots built now get the owned walk: always in DreamWeave (the switch then decides per frame), or when a tool forced it. */
function installs(): boolean { return override !== null || isDreamWeave(); }

/**
 * Give a server object's root the owned walk (idempotent). The root stays an ordinary Object3D: clones (the examine figure) copy no
 * instance method and walk the stock way.
 */
export function ownObjectWalk(root: THREE.Object3D | null | undefined): void {
  if (!root || isOwnedWalkRoot(root) || !installs()) return;
  if (root.updateMatrixWorld !== baseUpdateMatrixWorld) return; // a class with its own walk keeps it
  (root as Owned)[OWNED_WALK] = true;
  root.updateMatrixWorld = ownedUpdateMatrixWorld;
}
