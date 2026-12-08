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
export const creatureWalkStats = { walks: 0 };

const baseUpdateMatrixWorld = THREE.Object3D.prototype.updateMatrixWorld;

type Owned = THREE.Object3D & { [OWNED_WALK]?: true };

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
  const children = n.children;
  for (let i = 0, l = children.length; i < l; i++) {
    const c = children[i];
    if (delegates(c)) { c.updateMatrixWorld(force); continue; }
    // An identity leaf: compose would write the identity and set matrixWorldNeedsUpdate, so its world matrix is always rewritten
    // to parent world x identity, which is the parent's world matrix.
    if (c.children.length === 0 && c.matrixAutoUpdate && identityLocal(c)) {
      c.matrix.identity();
      if (c.matrixWorldAutoUpdate === true) c.matrixWorld.copy(n.matrixWorld);
      c.matrixWorldNeedsUpdate = false;
      continue;
    }
    walkOwned(c, force);
  }
}

function ownedUpdateMatrixWorld(this: THREE.Object3D, force?: boolean): void {
  if (!creatureWalkOn()) { baseUpdateMatrixWorld.call(this, force); return; }
  creatureWalkStats.walks++;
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
