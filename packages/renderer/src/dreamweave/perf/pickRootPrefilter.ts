/**
 * DreamWeave perf (PERF.hover-pick-prefilter, 2026-12-03): skip, in ServerObjectManager.pickAtScreenPos, every
 * server object root that three's recursive raycast cannot hit, without walking the root's tree.
 *
 * The hover find runs that pick every frame while the pointer is on the canvas (main.ts runHoverFind). Stock, it
 * calls `raycaster.intersectObject(root, true)` on every visible server object: three recurses the whole tree
 * (parts, degrade levels, held copies; about 2,450 nodes and 1,355 meshes at the census's Holtburg spot) and
 * runs Mesh.raycast's bounding-sphere test on every mesh, hidden ones included (three has no `visible` test).
 * Almost every root fails that test on every mesh, so it contributes nothing. Measured cost and saving:
 * tools/bench-hover-pick.ts.
 *
 * What this does instead, per root:
 *   - a flat list of the root's tree (the root and every descendant, preorder), kept per root and rebuilt only
 *     after a `childadded` / `childremoved` event anywhere in that tree (each node in a list carries one shared
 *     listener); walking a flat array touches far less memory than three's recursion over `children`;
 *   - for each node, live: its `raycast`, its `layers` against the raycaster's, and RaycastBroadPhase.rayMayHit,
 *     the exact early-out three's own Mesh / InstancedMesh raycast takes before it reads a triangle.
 * The root is skipped only when no node could produce a hit; any root with one candidate gets the stock
 * `intersectObject(root, true)`, so its hits, their order and the held-copy resolution are three's own.
 *
 * Identical result by construction: a skipped root is one whose stock intersectObject returns [] (each node's
 * raycast is the base no-op, is not layer-tested, or returns before pushing a hit), and pickAtScreenPos ignores
 * a root with no hits. Conservative everywhere else: any raycast implementation other than Object3D's, Mesh's
 * and InstancedMesh's is a candidate; a mesh whose bounding sphere was never computed is a candidate (so this
 * pass never computes one where three would not have); nodes under a raycast that stops propagation stay in the
 * list (more candidates, never fewer). Visibility below the root is not read, as three does not read it.
 *
 * `?pickprefilter=0` turns it off; off in the upstream edition (pagePerfSwitch).
 */
import * as THREE from 'three';
import { rayMayHit } from '../../world/RaycastBroadPhase.js';
import { pagePerfSwitch } from './perfSwitch.js';

/** The DreamWeave edition's default: on (exact; measured in tools/bench-hover-pick.ts). */
export const PICK_PREFILTER_DREAMWEAVE_DEFAULT = true;
/** `?pickprefilter=`: the server-object pick's root pre-filter. */
export const pickPrefilterOn: () => boolean = pagePerfSwitch('pickprefilter', PICK_PREFILTER_DREAMWEAVE_DEFAULT);

let override: boolean | null = null;
/** Tests and benches: force the pre-filter on or off (null: the page switch). */
export function setPickPrefilterOverride(on: boolean | null): void { override = on; }
/** Whether pickAtScreenPos pre-filters its roots. */
export function pickPrefilterEnabled(): boolean { return override ?? pickPrefilterOn(); }

const BASE_RAYCAST = THREE.Object3D.prototype.raycast;
const MESH_RAYCAST = THREE.Mesh.prototype.raycast;
const INSTANCED_RAYCAST = THREE.InstancedMesh.prototype.raycast;

interface RootEntry { nodes: THREE.Object3D[]; dirty: boolean }

/** Root -> its flat tree. */
const entries = new WeakMap<THREE.Object3D, RootEntry>();
/**
 * Node -> every root whose list has held it. A node can sit in more than one list (a server object's root hung
 * under another's tree), and a stale membership only marks a list dirty for nothing, so roots are only added.
 */
const nodeRoots = new WeakMap<THREE.Object3D, THREE.Object3D[]>();
/** Nodes that already carry the structure listener. */
const listening = new WeakSet<THREE.Object3D>();

function onStructure(e: { target: THREE.Object3D }): void {
  const roots = nodeRoots.get(e.target);
  if (!roots) return;
  for (let i = 0; i < roots.length; i++) {
    const entry = entries.get(roots[i]);
    if (entry) entry.dirty = true;
  }
}

/** Counters (tests, benches): lists built, nodes tested, roots skipped / handed to three. */
export const pickPrefilterStats = { builds: 0, nodesTested: 0, rootsSkipped: 0, rootsKept: 0 };

function build(root: THREE.Object3D, entry: RootEntry): void {
  const nodes = entry.nodes;
  nodes.length = 0;
  const stack: THREE.Object3D[] = [root];
  while (stack.length) {
    const o = stack.pop()!;
    nodes.push(o);
    const roots = nodeRoots.get(o);
    if (!roots) nodeRoots.set(o, [root]);
    else if (!roots.includes(root)) roots.push(root);
    if (!listening.has(o)) {
      listening.add(o);
      o.addEventListener('childadded', onStructure as never);
      o.addEventListener('childremoved', onStructure as never);
    }
    const ch = o.children;
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
  }
  entry.dirty = false;
  pickPrefilterStats.builds++;
}

/** The root's flat tree, rebuilt when its structure changed since the last build. */
export function flatTree(root: THREE.Object3D): readonly THREE.Object3D[] {
  let entry = entries.get(root);
  if (!entry) { entry = { nodes: [], dirty: true }; entries.set(root, entry); }
  if (entry.dirty) build(root, entry);
  return entry.nodes;
}

/** False only when no node of `node`'s kind could add a hit for this ray (three's own early-outs, exactly). */
function nodeMayHit(o: THREE.Object3D, raycaster: THREE.Raycaster): boolean {
  const raycast = o.raycast;
  if (raycast === BASE_RAYCAST) return false;
  if (!o.layers.test(raycaster.layers)) return false;
  if (raycast === MESH_RAYCAST) {
    const m = o as THREE.Mesh;
    if (m.material !== undefined && m.geometry.boundingSphere === null) return true;
    return rayMayHit(o, raycaster);
  }
  if (raycast === INSTANCED_RAYCAST) {
    const m = o as THREE.InstancedMesh;
    if (m.material !== undefined && m.boundingSphere === null) return true;
    return rayMayHit(o, raycaster);
  }
  return true;
}

/**
 * True when `raycaster.intersectObject(root, true)` may return a hit; false only when it surely returns none.
 * pickAtScreenPos skips the root on false (and the pre-filter on).
 */
export function rootMayBeHit(root: THREE.Object3D, raycaster: THREE.Raycaster): boolean {
  const nodes = flatTree(root);
  for (let i = 0; i < nodes.length; i++) {
    if (nodeMayHit(nodes[i], raycaster)) {
      pickPrefilterStats.nodesTested += i + 1;
      pickPrefilterStats.rootsKept++;
      return true;
    }
  }
  pickPrefilterStats.nodesTested += nodes.length;
  pickPrefilterStats.rootsSkipped++;
  return false;
}
