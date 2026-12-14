import type * as THREE from 'three';

/**
 * C1a-2: an object's OWN part state (its root, and the local player's model) is the `ObjectRecord`'s part slots now (models/PartRecordLink.ts, `recordPart`); the feed reads no part node
 * of an object for it. This watch remains for the held copies (`wielded_<n>` nodes, three's until C1b-1) and for the root's held-copy node list, and goes with them.
 *
 * Whether the part state of one object (a root, or the `wielded_<n>` node of a held copy: the node whose `part_N` children carry the per-part flags
 * `acPartHidden`, `acPartTranslucencyQ`, `acPartUndrawn` and `acScriptPartMaterial`) has changed since its reader last looked.
 *
 * The acgl2 object feed reads those flags for every object every frame (`Acgl2ObjectFeed`); walking every part of every creature to learn that nothing
 * changed costs more than the rest of the feed together in a crowd. A reader makes a watch for the node and re-walks only when it is dirty. It is dirty when
 *   - a writer of the flags called {@link notePartState} (`setPartTranslucency`, `setPartMaterialValue`, the inherit / morph / draw-all helpers: every writer in
 *     the renderer goes through ObjectTranslucency or PartMaterialState, which call it), or
 *   - a child was added to or removed from the node or from one of its parts (three.js fires `childadded` / `childremoved`, listened for on the node and its parts).
 *
 * A NEW writer of those flags must call `notePartState(node)` after writing (any node at or below the part: every ancestor's watch is marked), or the feed will not see the change until the structure next changes. Several readers may watch one node (each has its own flags). The
 * differential tests in tests/verify-acgl2-part-watch.ts run the real writers against an unwatched feed and compare what the layer receives.
 */
export class PartWatch {
  /** The flags may have changed: the reader's derived answer is stale. */
  state = true;
  /** The node's or a part's children changed: the reader's lists of parts (and whatever hangs on them) are stale too. */
  struct = true;
  private readonly onChild = (): void => { this.state = true; this.struct = true; };
  private listening: THREE.Object3D[] = [];
  private disposed = false;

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
    if (this.disposed) return;
    this.disposed = true;
    const list = this.listening;
    for (let i = 0; i < list.length; i++) {
      list[i].removeEventListener('childadded', this.onChild);
      list[i].removeEventListener('childremoved', this.onChild);
    }
    list.length = 0;
    const all = watches.get(this.owner);
    if (all !== undefined) { const i = all.indexOf(this); if (i >= 0) all.splice(i, 1); }
    live--;
  }
}

/** Every live watch on a node: each reader owns one (a second feed, or a second record for the same node, must not strand the first). */
const watches = new WeakMap<THREE.Object3D, PartWatch[]>();
/** Watches created and not disposed: while none exists a writer's note costs one comparison. */
let live = 0;

/** A fresh watch on `owner`, added to the ones already there. The caller disposes it. */
export function watchPartState(owner: THREE.Object3D): PartWatch {
  const w = new PartWatch(owner);
  const all = watches.get(owner);
  if (all === undefined) watches.set(owner, [w]); else all.push(w);
  live++;
  return w;
}

/**
 * A writer changed the part-state flags on `node` (a part, one of a part's meshes, or anything deeper, such as a mesh in a level holder): mark every watch on
 * an ancestor dirty (the object root, and a held copy's `wielded_<n>` node when the part belongs to the item). Allocates nothing.
 */
export function notePartState(node: THREE.Object3D): void {
  if (live === 0) return;
  for (let n = node.parent; n !== null; n = n.parent) {
    const all = watches.get(n);
    if (all !== undefined) for (let i = 0; i < all.length; i++) all[i].state = true;
  }
}
