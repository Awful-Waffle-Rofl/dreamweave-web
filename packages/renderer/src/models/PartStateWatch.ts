import type * as THREE from 'three';

/**
 * Whether the part state of one object (a root, or the `wielded_<n>` node of a held copy: the node whose `part_N` children carry the per-part flags
 * `acPartHidden`, `acPartTranslucencyQ`, `acPartUndrawn` and `acScriptPartMaterial`) has changed since its reader last looked.
 *
 * The acgl2 object feed reads those flags for every object every frame (`Acgl2ObjectFeed`); walking every part of every creature to learn that nothing
 * changed costs more than the rest of the feed together in a crowd. A reader makes a watch for the node and re-walks only when it is dirty. It is dirty when
 *   - a writer of the flags called {@link notePartState} (`setPartTranslucency`, `setPartMaterialValue`, the inherit / morph / draw-all helpers: every writer in
 *     the renderer goes through ObjectTranslucency or PartMaterialState, which call it), or
 *   - a child was added to or removed from the node or from one of its parts (three.js fires `childadded` / `childremoved`, listened for on the node and its parts).
 *
 * A NEW writer of those flags must call `notePartState(node)` after writing, or the feed will not see the change until the structure next changes. The
 * differential tests in tests/verify-acgl2-part-watch.ts run the real writers against an unwatched feed and compare what the layer receives.
 */
export class PartWatch {
  /** The flags may have changed: the reader's derived answer is stale. */
  state = true;
  /** The node's or a part's children changed: the reader's lists of parts (and whatever hangs on them) are stale too. */
  struct = true;
  private readonly onChild = (): void => { this.state = true; this.struct = true; };
  private listening: THREE.Object3D[] = [];

  constructor(readonly owner: THREE.Object3D) {}

  /** (Re)listen for structure changes on the owner and its current children. Idempotent: three adds a listener only once. Not per frame: run it when `struct` was set. */
  listen(): void {
    const owner = this.owner;
    const list = this.listening;
    list.length = 0;
    owner.addEventListener('childadded', this.onChild);
    owner.addEventListener('childremoved', this.onChild);
    list.push(owner);
    const kids = owner.children;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      k.addEventListener('childadded', this.onChild);
      k.addEventListener('childremoved', this.onChild);
      list.push(k);
    }
  }

  /** Stop listening (the reader dropped the object). Children that left the node since the last `listen` keep a listener that only sets two flags on a watch nobody reads. */
  dispose(): void {
    const list = this.listening;
    for (let i = 0; i < list.length; i++) {
      list[i].removeEventListener('childadded', this.onChild);
      list[i].removeEventListener('childremoved', this.onChild);
    }
    list.length = 0;
    if (watches.get(this.owner) === this) watches.delete(this.owner);
  }
}

const watches = new WeakMap<THREE.Object3D, PartWatch>();

/** A fresh watch on `owner`, replacing (and disposing) any earlier one: one reader per node. */
export function watchPartState(owner: THREE.Object3D): PartWatch {
  const old = watches.get(owner);
  if (old) old.dispose();
  const w = new PartWatch(owner);
  watches.set(owner, w);
  return w;
}

/**
 * A writer changed the part-state flags on `node` (a part, or one of a part's meshes): mark the watch of the node the part hangs on dirty. The part's parent is
 * the object (or the held copy's `wielded_<n>` node); a mesh's grandparent is. Both are tried, so a writer need not know which it holds.
 */
export function notePartState(node: THREE.Object3D): void {
  const p = node.parent;
  if (p === null) return;
  const a = watches.get(p);
  if (a !== undefined) a.state = true;
  const g = p.parent;
  if (g === null) return;
  const b = watches.get(g);
  if (b !== undefined) b.state = true;
}
