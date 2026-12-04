import * as THREE from 'three';
import { partSkipOn } from '../dreamweave/perf/perfSwitch.js';

/**
 * PERF.hidden-subtree-matrix-skip (2026-10-31) — the per-frame matrix walk
 * skips what nothing draws.
 *
 * `WebGLRenderer.render` calls `scene.updateMatrixWorld()` every frame, and
 * three walks EVERY node, visible or not: it re-composes each local matrix
 * and re-multiplies each world matrix. At Holtburg 4,672 of 7,714 nodes sit
 * under hidden top-level objects (interior cells out of the PVS, NPCs in
 * those cells, static setups past their degrade distance, idle emitters,
 * portal punches), and the walk was 8% of a 4× CPU-throttled town frame.
 * projectObject already skips them for drawing.
 *
 * Here the scene's own walk stops at a HIDDEN TOP-LEVEL child: that child's
 * own matrices stay current (anything reading an object's root position —
 * DegradeLod.objectPosition, cell visibility — sees this frame's value),
 * but its descendants are left as they were and the child is marked stale.
 * The descendants are brought up to date the moment the child is shown
 * again (an accessor on `visible`: a forced subtree update, before any
 * consumer that frame reads them — DegradeLod, picking, the indoor view's
 * second pass, which renders with scene.matrixWorldAutoUpdate off), and the
 * walk forces them on the next frame anyway.
 *
 * Kept exactly as three does it:
 *   - nodes whose class overrides updateMatrixWorld (ParticleSystem's
 *     object, ObjectLights) run their override every frame, hidden or not:
 *     those overrides re-sync their own visibility and instances;
 *   - hidden nodes BELOW a visible top-level object are walked as before,
 *     except the nested part skip below;
 *   - an explicit `scene.updateMatrixWorld(true)` updates everything;
 *   - `getWorldPosition` / `updateWorldMatrix(true, …)` walk the parent chain
 *     themselves and stay exact.
 *
 * DreamWeave nested part skip (2026-12-03, `?partskip=0` turns it off): inside a
 * VISIBLE server object (a root tagged by markNestedSkipRoot), the walk does not
 * visit a hidden plain mesh leaf, or a hidden plain Group whose children are all
 * plain mesh leaves (nestedSkippable): the level-0 meshes DegradeLod swapped out
 * and the `lod_N` holders of levels not drawn. Such a node is marked stale and
 * its `visible` accessor is hooked, so showing it refreshes its matrices before
 * anything can draw it. Lights, particles (InstancedMesh), skinned meshes, held
 * copies (`userData.wieldedGuid`) and anything with an updateMatrixWorld or
 * raycast of its own stay on the normal walk.
 *
 * The one other reader of those matrices is picking: three's Raycaster has no
 * `visible` test (three r186 `intersect`), and pickAtScreenPos ray-casts a
 * visible object's whole subtree, hidden meshes included. intersectObjectFresh
 * gives the same hit list: it walks the subtree as three's `intersect` does, and
 * at a stale node either refreshes it (when the ray may reach it) or leaves it
 * out (when the ray provably misses the bounding sphere three's Mesh.raycast
 * tests first with the FRESH matrix, so a fresh cast would add nothing). The
 * bound is a parent-frame sphere cached per node and rebuilt whenever the
 * node's local transforms, children or geometry spheres change, so an idle
 * hover over a crowd refreshes nothing it cannot hit.
 */

const STALE = Symbol('acSubtreeStale');
const VISIBLE = Symbol('acVisible');
const HOOKED = Symbol('acVisibleHooked');
const ROOT = Symbol('acNestedSkipRoot');
const BOUND = Symbol('acStaleBound');
/** On a tagged root: nodes its last walk left stale (0 or unset: nothing to refresh, picking casts as three does). */
const STALE_COUNT = Symbol('acNestedStaleCount');

/** A stale node's ray bound in its parent's frame, and the inputs it was built from. */
interface StaleBound {
  cx: number; cy: number; cz: number; r: number;
  /** TRS of the node then each child, then each mesh's bounding sphere (center, radius). */
  nums: Float64Array;
  /** The children, then each mesh's geometry and raycast. */
  refs: unknown[];
}

type Node = THREE.Object3D & {
  [STALE]?: boolean; [VISIBLE]?: boolean; [HOOKED]?: boolean; [ROOT]?: boolean; [BOUND]?: StaleBound; [STALE_COUNT]?: number;
  pivot?: THREE.Vector3 | null;
};

const baseUpdateMatrixWorld = THREE.Object3D.prototype.updateMatrixWorld;
const MESH_RAYCAST = THREE.Mesh.prototype.raycast;
const NODE_RAYCAST = THREE.Object3D.prototype.raycast;

/** True when this node's class (or the node itself) replaces three's updateMatrixWorld. */
function overridesUpdate(o: THREE.Object3D): boolean {
  return o.updateMatrixWorld !== baseUpdateMatrixWorld;
}

/** Update `o`'s own local / world matrices exactly as Object3D.updateMatrixWorld does, without its children. Returns the force to hand them. */
function updateOwn(o: THREE.Object3D, force: boolean): boolean {
  if (o.matrixAutoUpdate) o.updateMatrix();
  if (o.matrixWorldNeedsUpdate || force) {
    if (o.matrixWorldAutoUpdate === true) {
      if (o.parent === null) o.matrixWorld.copy(o.matrix);
      else o.matrixWorld.multiplyMatrices(o.parent.matrixWorld, o.matrix);
    }
    o.matrixWorldNeedsUpdate = false;
    return true;
  }
  return force;
}

/** Shown again after a skipped stretch: bring the whole subtree up to date now. */
function hookVisible(child: Node): void {
  if (child[HOOKED]) return;
  child[HOOKED] = true;
  child[VISIBLE] = child.visible;
  Object.defineProperty(child, 'visible', {
    configurable: true,
    enumerable: true,
    get(this: Node) { return this[VISIBLE] === true; },
    set(this: Node, v: boolean) {
      const was = this[VISIBLE] === true;
      this[VISIBLE] = v;
      if (v && !was && this[STALE]) {
        this[STALE] = false;
        this.updateMatrixWorld(true);
      }
    },
  });
}

/** Number of top-level subtrees the last walk skipped (diagnostics / tests). */
export function skippedSubtreeCount(scene: THREE.Scene): number {
  return (scene.userData.acSkippedSubtrees as number | undefined) ?? 0;
}

/** Nodes inside visible server objects the last walk did not visit (nested part skip; diagnostics / tests). */
export function skippedNestedNodeCount(scene: THREE.Scene): number {
  return (scene.userData.acSkippedNestedNodes as number | undefined) ?? 0;
}

/** Tag a server object's root: inside it, while it is a visible top-level child, the nested part skip applies. */
export function markNestedSkipRoot(root: THREE.Object3D): void {
  (root as Node)[ROOT] = true;
}

/** Whether `o` carries markNestedSkipRoot's tag. */
export function isNestedSkipRoot(o: THREE.Object3D): boolean {
  return (o as Node)[ROOT] === true;
}

/**
 * Force the nested part skip on or off for this scene (tests, the draw census, live A/B probes through
 * `scene.userData.acNestedPartSkip`); null goes back to the page switch (`?partskip=`, DreamWeave default on).
 */
export function setNestedPartSkip(scene: THREE.Scene, on: boolean | null): void {
  if (on === null) delete scene.userData.acNestedPartSkip;
  else scene.userData.acNestedPartSkip = on;
}

/** Whether this scene's walk applies the nested part skip now. */
export function nestedPartSkipActive(scene: THREE.Object3D): boolean {
  const o = scene.userData.acNestedPartSkip as boolean | undefined;
  return o ?? partSkipOn();
}

/** The node's local matrix is compose(position, quaternion, scale) and its world matrix parent * local. */
function plainTransform(o: Node): boolean {
  return o.matrixAutoUpdate === true && o.matrixWorldAutoUpdate === true && (o.pivot === null || o.pivot === undefined)
    && o.updateMatrixWorld === baseUpdateMatrixWorld && o.userData.wieldedGuid === undefined;
}

/** A plain three Mesh with no children (not instanced, skinned or batched: those have their own raycast). */
function plainMeshLeaf(o: Node): boolean {
  return o.children.length === 0 && o.raycast === MESH_RAYCAST && plainTransform(o);
}

/** The shape the nested skip and its pick bound cover, whatever the node's visibility. */
function skippableShape(o: Node): boolean {
  if (plainMeshLeaf(o)) return true;
  const ch = o.children;
  if (ch.length === 0 || o.raycast !== NODE_RAYCAST || !plainTransform(o)) return false;
  for (let i = 0, l = ch.length; i < l; i++) if (!plainMeshLeaf(ch[i] as Node)) return false;
  return true;
}

/**
 * The nested part skip's rule for a child inside a tagged visible root: hidden, and a plain mesh leaf or a plain
 * Group/Object3D whose children are all plain mesh leaves. Exported for the draw census's model.
 */
export function nestedSkippable(o: THREE.Object3D): boolean {
  return !o.visible && skippableShape(o as Node);
}

/** A tagged root's walk: three's updateMatrixWorld, minus the nestedSkippable children. Returns nodes skipped. */
function walkTagged(o: Node, force: boolean): number {
  force = updateOwn(o, force);
  let skipped = 0;
  const ch = o.children;
  for (let i = 0, l = ch.length; i < l; i++) {
    const c = ch[i] as Node;
    if (c.updateMatrixWorld !== baseUpdateMatrixWorld) {
      c.updateMatrixWorld(force);
    } else if (!c.visible && skippableShape(c)) {
      if (c[STALE] !== true) { c[STALE] = true; hookVisible(c); }
      skipped += 1 + c.children.length;
    } else if (c[STALE] === true) {
      // Stale but no longer skippable (shown outside the accessor's reach, or its shape changed): bring it up to date.
      c[STALE] = false;
      skipped += walkTagged(c, true);
    } else {
      skipped += walkTagged(c, force);
    }
  }
  return skipped;
}

/** Install the hidden-subtree skip on the world scene. Idempotent. */
export function installHiddenSubtreeMatrixSkip(scene: THREE.Scene): void {
  if (scene.userData.acHiddenSubtreeSkip) return;
  scene.userData.acHiddenSubtreeSkip = true;
  for (const c of scene.children) hookVisible(c as Node);
  scene.addEventListener('childadded', (e) => hookVisible((e as unknown as { child: Node }).child));

  scene.updateMatrixWorld = function updateMatrixWorldSkippingHidden(this: THREE.Scene, force?: boolean): void {
    if (force) { baseUpdateMatrixWorld.call(this, true); return; }
    const childForce = updateOwn(this, false);
    const nested = nestedPartSkipActive(this);
    let skipped = 0;
    let nestedSkipped = 0;
    const children = this.children;
    for (let i = 0, l = children.length; i < l; i++) {
      const child = children[i] as Node;
      if (child.visible || overridesUpdate(child)) {
        const stale = child[STALE] === true;
        child[STALE] = false;
        if (nested && child[ROOT] === true && !overridesUpdate(child)) {
          const n = walkTagged(child, childForce || stale);
          child[STALE_COUNT] = n;
          nestedSkipped += n;
        } else {
          if (child[ROOT] === true) child[STALE_COUNT] = 0;
          child.updateMatrixWorld(childForce || stale);
        }
      } else {
        updateOwn(child, childForce);
        if (child.children.length > 0) { child[STALE] = true; skipped++; }
      }
    }
    this.userData.acSkippedSubtrees = skipped;
    this.userData.acSkippedNestedNodes = nestedSkipped;
  };
}

// --- picking -------------------------------------------------------------------------------------------------------

const _local = new THREE.Matrix4();
const _child = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _centers: number[] = [];

function trsCount(o: Node): number {
  return 10 * (1 + o.children.length) + 4 * (o.children.length === 0 ? 1 : o.children.length);
}

/** The node's meshes: itself (a leaf) or its children. */
function meshesOf(o: Node): readonly THREE.Object3D[] {
  return o.children.length === 0 ? [o] : o.children;
}

function sphereOf(m: THREE.Object3D): THREE.Sphere {
  const g = (m as THREE.Mesh).geometry;
  if (g.boundingSphere === null) g.computeBoundingSphere(); // what three's Mesh.raycast does first
  return g.boundingSphere!;
}

function writeTrs(o: THREE.Object3D, a: Float64Array, k: number): number {
  const p = o.position, q = o.quaternion, s = o.scale;
  a[k++] = p.x; a[k++] = p.y; a[k++] = p.z;
  a[k++] = q.x; a[k++] = q.y; a[k++] = q.z; a[k++] = q.w;
  a[k++] = s.x; a[k++] = s.y; a[k++] = s.z;
  return k;
}

function sameTrs(o: THREE.Object3D, a: Float64Array, k: number): boolean {
  const p = o.position, q = o.quaternion, s = o.scale;
  return a[k] === p.x && a[k + 1] === p.y && a[k + 2] === p.z
    && a[k + 3] === q.x && a[k + 4] === q.y && a[k + 5] === q.z && a[k + 6] === q.w
    && a[k + 7] === s.x && a[k + 8] === s.y && a[k + 9] === s.z;
}

/** The node's bound, built from its current local transforms (no matrix of the node is written). */
function buildBound(o: Node): StaleBound {
  const ms = meshesOf(o);
  const nums = new Float64Array(trsCount(o));
  const refs: unknown[] = [];
  let k = writeTrs(o, nums, 0);
  for (const c of o.children) { refs.push(c); k = writeTrs(c, nums, k); }
  _local.compose(o.position, o.quaternion, o.scale);
  _centers.length = 0;
  let sx = 0, sy = 0, sz = 0;
  for (const m of ms) {
    refs.push((m as THREE.Mesh).geometry, m.raycast);
    const sph = sphereOf(m);
    nums[k++] = sph.center.x; nums[k++] = sph.center.y; nums[k++] = sph.center.z; nums[k++] = sph.radius;
    const l = m === o ? _local : _child.compose(m.position, m.quaternion, m.scale).premultiply(_local);
    _v.copy(sph.center).applyMatrix4(l);
    // |radius|: three squares the radius in every sphere test, so an empty geometry's -1 acts as 1.
    _centers.push(_v.x, _v.y, _v.z, Math.abs(sph.radius) * l.getMaxScaleOnAxis());
    sx += _v.x; sy += _v.y; sz += _v.z;
  }
  const n = ms.length;
  const cx = sx / n, cy = sy / n, cz = sz / n;
  let r = 0;
  for (let i = 0; i < _centers.length; i += 4) {
    const dx = _centers[i] - cx, dy = _centers[i + 1] - cy, dz = _centers[i + 2] - cz;
    const e = Math.sqrt(dx * dx + dy * dy + dz * dz) + _centers[i + 3];
    if (!(e <= r)) r = e; // NaN propagates: the gate then never rules the node out
  }
  return { cx, cy, cz, r, nums, refs };
}

function boundStillValid(o: Node, b: StaleBound): boolean {
  if (!skippableShape(o)) return false;
  const ch = o.children;
  const a = b.nums;
  if (a.length !== trsCount(o) || !sameTrs(o, a, 0)) return false;
  let k = 10, j = 0;
  for (let i = 0; i < ch.length; i++, k += 10) if (b.refs[j++] !== ch[i] || !sameTrs(ch[i], a, k)) return false;
  for (const m of meshesOf(o)) {
    if (b.refs[j++] !== (m as THREE.Mesh).geometry || b.refs[j++] !== m.raycast) return false;
    const s = sphereOf(m);
    if (a[k] !== s.center.x || a[k + 1] !== s.center.y || a[k + 2] !== s.center.z || a[k + 3] !== s.radius) return false;
    k += 4;
  }
  return true;
}

/**
 * False only when, with the node's matrices brought up to date, three's Mesh.raycast of every mesh in it would
 * return at its bounding-sphere test (the ray misses each world sphere): world radius = r * maxScale(parent * local)
 * <= r * maxScale(local) * norm(parent), bounded by the parent's 3x3 Frobenius norm, plus a rounding margin.
 */
function staleMayBeHit(o: Node, raycaster: THREE.Raycaster): boolean {
  if (o.visible || o.parent === null) return true;
  let b = o[BOUND];
  if (b === undefined || !boundStillValid(o, b)) {
    if (!skippableShape(o)) return true;
    b = buildBound(o);
    o[BOUND] = b;
  }
  const e = o.parent.matrixWorld.elements;
  const x = e[0] * b.cx + e[4] * b.cy + e[8] * b.cz + e[12];
  const y = e[1] * b.cx + e[5] * b.cy + e[9] * b.cz + e[13];
  const z = e[2] * b.cx + e[6] * b.cy + e[10] * b.cz + e[14];
  const frob = Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2] + e[4] * e[4] + e[5] * e[5] + e[6] * e[6] + e[8] * e[8] + e[9] * e[9] + e[10] * e[10]);
  const rw = frob * b.r;
  const r = rw + 1e-6 * (Math.abs(x) + Math.abs(y) + Math.abs(z) + rw + 1);
  const d = raycaster.ray.distanceSqToPoint(_v.set(x, y, z));
  return !(d > r * r);
}

/** three r186 Raycaster `intersect`, with stale nested nodes refreshed or (when out of the ray's reach) left out. */
function intersectFresh(o: Node, raycaster: THREE.Raycaster, out: THREE.Intersection[]): void {
  if (o[STALE] === true) {
    if (!staleMayBeHit(o, raycaster)) return;
    o[STALE] = false;
    o.updateMatrixWorld(true);
  }
  let propagate = true;
  if (o.layers.test(raycaster.layers)) {
    const result = (o.raycast as (r: THREE.Raycaster, i: THREE.Intersection[]) => unknown)(raycaster, out);
    if (result === false) propagate = false;
  }
  if (propagate) {
    const ch = o.children;
    for (let i = 0, l = ch.length; i < l; i++) intersectFresh(ch[i] as Node, raycaster, out);
  }
}

function ascSort(a: THREE.Intersection, b: THREE.Intersection): number { return a.distance - b.distance; }

/**
 * `raycaster.intersectObject(root, true)` for a VISIBLE server object, giving the hit list three's full walk would.
 * The root-level gate: an untagged root, one whose last walk left nothing stale, or one still stale from a hidden
 * stretch is cast by three as it is. Exact as long as nothing writes a stale node's local transform, or moves a stale
 * node to another parent, between the walk and the pick (DegradeLod writes only the shown level's holder); after such
 * a move three's own matrices are equally out of date until the next walk.
 */
export function intersectObjectFresh(raycaster: THREE.Raycaster, root: THREE.Object3D, out: THREE.Intersection[] = []): THREE.Intersection[] {
  const r = root as Node;
  if (r[ROOT] !== true || r[STALE] === true || !(r[STALE_COUNT]! > 0)) return raycaster.intersectObject(root, true, out);
  // The root itself is never a nested-stale node; its descendants may be.
  let propagate = true;
  if (r.layers.test(raycaster.layers)) {
    const result = (r.raycast as (rc: THREE.Raycaster, i: THREE.Intersection[]) => unknown)(raycaster, out);
    if (result === false) propagate = false;
  }
  if (propagate) {
    const ch = r.children;
    for (let i = 0, l = ch.length; i < l; i++) intersectFresh(ch[i] as Node, raycaster, out);
  }
  out.sort(ascSort);
  return out;
}
