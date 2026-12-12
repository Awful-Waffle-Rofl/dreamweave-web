import type * as THREE from 'three';
import type { PlacedObject, StaticKind } from '@ac/acgl2';

/**
 * The calls the host makes into acgl2's world model (M1-5). acgl2 owns the real method names; this is the narrow seam the
 * renderer codes against until they land (a fake in tests, an adapter over `Acgl2` in install.ts).
 *
 * - `loadLandblock` / `unloadLandblock`: a terrain landblock's heights became loaded / went away (the file id, 0xXXYYFFFF, as
 *   TerrainManager.update reports it). Fired when the DATA loads, which for a deferred arrival is before three's own visuals.
 * - `setStatics` / `clearStatics`: the objects one block shows through the static, building and scenery pools (the same
 *   `blockKey` the streamer hands the pools, and the same world matrices, f64, the renderer's Y-up space).
 */
export interface Acgl2WorldFeed {
  loadLandblock(fileId: number): void;
  unloadLandblock(fileId: number): void;
  setStatics(blockKey: number, kind: StaticKind, objects: readonly PlacedObject[]): void;
  clearStatics(blockKey: number, kind: StaticKind): void;
}

/** The slice of the streamer's BlockInstancePool the tee decorates (world/LandblockObjectStreamer.ts). */
export interface BlockPoolLike {
  addBlock(blockKey: number, entries: { objId: number; matrix: THREE.Matrix4 }[]): void;
  removeBlock(blockKey: number): void;
  setVisible(visible: boolean): void;
}

/**
 * Records what the world has loaded and forwards it to acgl2 once there is an acgl2 to forward to. acgl2 is built lazily (first
 * enable), long after the first landblocks streamed in, so the hub keeps the current set and REPLAYS it on `attach`. Memory:
 * one 128-byte matrix per placed object, only on pages that installed the hub (debug builds). A target that throws is reported
 * through `onError` and never reaches the caller: the feed is acgl2's problem, never the page's.
 */
export class Acgl2FeedHub implements Acgl2WorldFeed {
  private target: Acgl2WorldFeed | null = null;
  private readonly landblocks = new Set<number>();
  private readonly statics = new Map<StaticKind, Map<number, PlacedObject[]>>();

  constructor(private readonly onError: (where: string, err: unknown) => void = () => {}) {}

  /** Replay everything loaded so far into `target`, then forward live. A second attach replaces the target (no second replay of the old one). */
  attach(target: Acgl2WorldFeed): void {
    this.target = target;
    this.guard('replay', () => {
      for (const id of this.landblocks) target.loadLandblock(id);
      for (const [kind, blocks] of this.statics) for (const [key, objs] of blocks) target.setStatics(key, kind, objs);
    });
  }

  detach(): void { this.target = null; }

  get attached(): boolean { return this.target !== null; }
  /** Loaded landblock ids / per-kind block counts, for the debug report and tests. */
  get counts(): { landblocks: number; scenery: number; static: number; building: number } {
    const n = (k: StaticKind): number => this.statics.get(k)?.size ?? 0;
    return { landblocks: this.landblocks.size, scenery: n('scenery'), static: n('static'), building: n('building') };
  }

  loadLandblock(fileId: number): void {
    this.landblocks.add(fileId);
    this.guard('loadLandblock', () => this.target?.loadLandblock(fileId));
  }

  unloadLandblock(fileId: number): void {
    this.landblocks.delete(fileId);
    this.guard('unloadLandblock', () => this.target?.unloadLandblock(fileId));
  }

  setStatics(blockKey: number, kind: StaticKind, objects: readonly PlacedObject[]): void {
    let blocks = this.statics.get(kind);
    if (!blocks) this.statics.set(kind, blocks = new Map());
    blocks.set(blockKey, objects as PlacedObject[]);
    this.guard(`setStatics(${kind})`, () => this.target?.setStatics(blockKey, kind, objects));
  }

  clearStatics(blockKey: number, kind: StaticKind): void {
    this.statics.get(kind)?.delete(blockKey);
    this.guard(`clearStatics(${kind})`, () => this.target?.clearStatics(blockKey, kind));
  }

  private guard(where: string, fn: () => void): void {
    try { fn(); } catch (err) { this.onError(where, err); }
  }
}

/**
 * Decorate a block pool so every add / remove is also told to the feed. The real pool runs FIRST, so a throwing feed never
 * leaves three's own world half-built. `entries` are the renderer's world matrices (f64, Y-up), copied out here because the
 * pool owns and reuses its own arrays.
 */
export function teeBlockPool(pool: BlockPoolLike, kind: StaticKind, feed: Acgl2WorldFeed): BlockPoolLike {
  return {
    addBlock(blockKey, entries) {
      pool.addBlock(blockKey, entries);
      const objects: PlacedObject[] = new Array(entries.length);
      for (let i = 0; i < entries.length; i++) {
        const m = new Float64Array(16);
        entries[i].matrix.toArray(m as unknown as number[]);
        objects[i] = { objId: entries[i].objId, m };
      }
      feed.setStatics(blockKey, kind, objects);
    },
    removeBlock(blockKey) {
      pool.removeBlock(blockKey);
      feed.clearStatics(blockKey, kind);
    },
    setVisible(visible) { pool.setVisible(visible); },
  };
}

/** What TerrainRenderer reports after TerrainManager.update (terrain/TerrainRenderer.ts `setLandblockObserver`). */
export type LandblockObserver = (loaded: readonly number[], unloaded: readonly number[]) => void;

export function landblockObserverFor(feed: Acgl2WorldFeed): LandblockObserver {
  return (loaded, unloaded) => {
    for (const id of unloaded) feed.unloadLandblock(id);
    for (const id of loaded) feed.loadLandblock(id);
  };
}
