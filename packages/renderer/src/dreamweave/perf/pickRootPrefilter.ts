/**
 * DreamWeave perf (PERF.hover-pick-prefilter, 2026-12-03): skip, in ServerObjectManager.pickAtScreenPos, every
 * server object root that three's recursive raycast cannot hit, without walking the root's tree.
 *
 * The hover find runs that pick every frame while the pointer is on the canvas (main.ts runHoverFind). Stock, it
 * calls the drawn-only raycast (world/DrawnPick.intersectDrawn, three's `intersectObject(root, true)` minus hidden
 * subtrees) on every visible server object: it recurses the whole visible tree (parts, degrade levels, held copies;
 * about 2,450 nodes and 1,355 meshes at the census's Holtburg spot, before hidden subtrees were skipped) and runs
 * Mesh.raycast's bounding-sphere test on every mesh it reaches. Almost every root fails that test on every mesh, so it
 * contributes nothing. Measured cost and saving:
 * tools/bench-hover-pick.ts.
 *
 * What this does instead, per root:
 *   - a flat list of the root's tree (the root and every descendant, preorder), kept per root and rebuilt only
 *     after a `childadded` / `childremoved` event anywhere in that tree (each node in a list carries one shared
 *     listener); walking a flat array touches far less memory than three's recursion over `children`;
 *   - for each node, live: its `visible` (a hidden node is skipped with its whole subtree, via the subtree end stored
 *     beside the list, as intersectDrawn skips it), its `raycast`, its `layers` against the raycaster's, and
 *     RaycastBroadPhase.rayMayHit, the exact early-out three's own Mesh / InstancedMesh raycast takes before it reads a
 *     triangle.
 * The root is skipped only when no node could produce a hit; any root with one candidate gets
 * `intersectDrawn(root)`, so its hits, their order and the held-copy resolution are three's own.
 *
 * Identical result by construction: a skipped root is one whose intersectDrawn returns [] (each node is hidden, its
 * raycast is the base no-op, is not layer-tested, or returns before pushing a hit), and pickAtScreenPos ignores
 * a root with no hits. Conservative everywhere else: any raycast implementation other than Object3D's, Mesh's
 * and InstancedMesh's is a candidate; a mesh whose bounding sphere was never computed is a candidate (so this
 * pass never computes one where three would not have); nodes under a raycast that stops propagation stay in the
 * list (more candidates, never fewer). `visible` is read live, so a flip needs no rebuild.
 *
 * A root whose tree churns (dirty on CHURN_STREAK calls with no CHURN_CLEAN_RESET clean calls in a row between them) goes straight to the drawn-only raycast (intersectDrawn) for CHURN_COOLDOWN
 * calls instead of being rebuilt every call. Limit: a `children` array edited in place (not through add / remove /
 * attach / clear) fires no event, so the list would not follow it; no server-object tree is edited that way.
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

interface RootEntry {
  nodes: THREE.Object3D[];
  /** ends[i]: the index just past node i's subtree (preorder), where a hidden node's walk resumes. Same length as `nodes`. */
  ends: number[];
  dirty: boolean;
  /** Lists built for this root (tests, benches). */
  builds: number;
  /** Pre-filter calls that found the list dirty since the last CHURN_CLEAN_RESET clean calls in a row. */
  dirtyStreak: number;
  /** Clean calls in a row. */
  cleanRun: number;
  /** Calls left in which the root goes straight to three (a churning tree: rebuilding would cost more). */
  cooldown: number;
}

/**
 * A root found dirty on this many consecutive calls is churning (children added or removed every frame): building
 * its list each call costs about 1.8x the raycast of it (review of 6366d48, measured against three's own), so for CHURN_COOLDOWN calls the
 * root is handed to the drawn-only raycast unfiltered (the same result, without the filter), then tried again.
 */
export const CHURN_STREAK = 3;
export const CHURN_COOLDOWN = 60;
/**
 * Clean calls in a row that end a streak. More than one, because a frame can pick twice (a click and the hover
 * find) and the second call of a churning frame is clean; a reset on every clean call never let the guard fire.
 */
export const CHURN_CLEAN_RESET = 4;

/** Root -> its flat tree. */
const entries = new WeakMap<THREE.Object3D, RootEntry>();
/**
 * Node -> every root whose list has held it, held WEAKLY. A node can sit in more than one list (a server object's
 * root hung under another's tree), and a stale membership only marks a list dirty for nothing. Held items outlive
 * their holder's appearance rebuilds (ServerObjectManager takeHeldAttachments / restoreHeldAttachments), so a strong
 * reference here would pin every replaced root and its whole tree for as long as the item lives; dead refs are
 * pruned whenever the array is visited.
 */
const nodeRoots = new WeakMap<THREE.Object3D, WeakRef<THREE.Object3D>[]>();
/** Nodes that already carry the structure listener. */
const listening = new WeakSet<THREE.Object3D>();

function onStructure(e: { target: THREE.Object3D }): void {
  const roots = nodeRoots.get(e.target);
  if (!roots) return;
  let w = 0;
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i].deref();
    if (!root) continue;
    roots[w++] = roots[i];
    const entry = entries.get(root);
    if (entry) entry.dirty = true;
  }
  roots.length = w;
}

/** Add `root` to `o`'s roots once, dropping collected ones. */
function noteRoot(o: THREE.Object3D, root: THREE.Object3D): void {
  const roots = nodeRoots.get(o);
  if (!roots) { nodeRoots.set(o, [new WeakRef(root)]); return; }
  let w = 0, has = false;
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i].deref();
    if (!r) continue;
    if (r === root) has = true;
    roots[w++] = roots[i];
  }
  roots.length = w;
  if (!has) roots.push(new WeakRef(root));
}

/** Counters (tests, benches): lists built, nodes tested, roots skipped / handed to three. */
export const pickPrefilterStats = { builds: 0, nodesTested: 0, rootsSkipped: 0, rootsKept: 0, rootsChurnPassed: 0 };

function build(root: THREE.Object3D, entry: RootEntry): void {
  const nodes = entry.nodes;
  const ends = entry.ends;
  nodes.length = 0;
  ends.length = 0;
  const stack: THREE.Object3D[] = [root];
  const depths: number[] = [0];
  /** Indices of the open ancestors of the node being added, shallowest first. */
  const open: number[] = [];
  const openDepth: number[] = [];
  while (stack.length) {
    const o = stack.pop()!;
    const depth = depths.pop()!;
    // Every open node at this depth or deeper has its subtree end here.
    while (open.length && openDepth[openDepth.length - 1] >= depth) { ends[open.pop()!] = nodes.length; openDepth.pop(); }
    open.push(nodes.length);
    openDepth.push(depth);
    ends.push(0);
    nodes.push(o);
    noteRoot(o, root);
    if (!listening.has(o)) {
      listening.add(o);
      o.addEventListener('childadded', onStructure as never);
      o.addEventListener('childremoved', onStructure as never);
    }
    const ch = o.children;
    for (let i = ch.length - 1; i >= 0; i--) { stack.push(ch[i]); depths.push(depth + 1); }
  }
  while (open.length) ends[open.pop()!] = nodes.length;
  entry.dirty = false;
  entry.builds++;
  pickPrefilterStats.builds++;
}

/** The root's flat tree, rebuilt when its structure changed since the last build. */
export function flatTree(root: THREE.Object3D): readonly THREE.Object3D[] {
  const entry = entryOf(root);
  if (entry.dirty) build(root, entry);
  return entry.nodes;
}

function entryOf(root: THREE.Object3D): RootEntry {
  let entry = entries.get(root);
  if (!entry) { entry = { nodes: [], ends: [], dirty: true, builds: 0, dirtyStreak: 0, cleanRun: 0, cooldown: 0 }; entries.set(root, entry); }
  return entry;
}

/** Lists built for `root` so far (tests, benches). */
export function rootListBuilds(root: THREE.Object3D): number {
  return entries.get(root)?.builds ?? 0;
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
 * True when `intersectDrawn(raycaster, root)` may return a hit; false only when it surely returns none.
 * pickAtScreenPos skips the root on false (and the pre-filter on).
 */
export function rootMayBeHit(root: THREE.Object3D, raycaster: THREE.Raycaster): boolean {
  const entry = entryOf(root);
  if (entry.cooldown > 0) { entry.cooldown--; pickPrefilterStats.rootsChurnPassed++; return true; }
  if (entry.dirty) {
    if (++entry.dirtyStreak >= CHURN_STREAK) {
      entry.dirtyStreak = 0;
      entry.cleanRun = 0;
      entry.cooldown = CHURN_COOLDOWN;
      pickPrefilterStats.rootsChurnPassed++;
      return true;
    }
    entry.cleanRun = 0;
    build(root, entry);
  } else if (++entry.cleanRun >= CHURN_CLEAN_RESET) {
    entry.dirtyStreak = 0;
  }
  const nodes = entry.nodes;
  const ends = entry.ends;
  for (let i = 0; i < nodes.length;) {
    const o = nodes[i];
    if (!o.visible) { i = ends[i]; continue; }
    if (nodeMayHit(o, raycaster)) {
      pickPrefilterStats.nodesTested += i + 1;
      pickPrefilterStats.rootsKept++;
      return true;
    }
    i++;
  }
  pickPrefilterStats.nodesTested += nodes.length;
  pickPrefilterStats.rootsSkipped++;
  return false;
}
