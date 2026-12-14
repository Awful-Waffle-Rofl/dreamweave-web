import type * as THREE from 'three';
import type { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';

/**
 * The calls the host makes into acgl2's world model. acgl2 reads statics, buildings and scenery from the client dats ITSELF, so
 * the host feeds it only WHICH landblocks are loaded and which of them have their objects shown:
 *
 * - `loadBlock(fileId, withObjects)`: a terrain landblock's data loaded (the file id, 0xXXYYFFFF, as TerrainManager.update
 *   reports it); `withObjects` when its objects are already shown too.
 * - `setObjectsLoaded(fileId, on)`: the block's objects moved in or out of the object ring (its terrain stays).
 * - `unloadBlock(fileId)`: the terrain went away (and with it the block's objects).
 */
export interface Acgl2WorldFeed {
  /** False when the block was not loaded (no file, or the world is full and the block is not nearer than the farthest loaded one). */
  loadBlock(fileId: number, withObjects: boolean): boolean;
  setObjectsLoaded(fileId: number, on: boolean): void;
  unloadBlock(fileId: number): void;
}

/** The streamer's block key ((bx << 8) | by) as the landblock file id (0xXXYYFFFF). */
export function fileIdOfBlockKey(blockKey: number): number {
  return ((((blockKey >> 8) & 0xff) << 24) | ((blockKey & 0xff) << 16) | 0xffff) >>> 0;
}

/** The slice of the streamer's BlockInstancePool the objects signal decorates (world/LandblockObjectStreamer.ts). */
export interface BlockPoolLike {
  addBlock(blockKey: number, entries: { objId: number; matrix: THREE.Matrix4 }[]): void;
  removeBlock(blockKey: number): void;
  setVisible(visible: boolean): void;
}

/**
 * Records what the world has loaded and forwards it to acgl2 once there is an acgl2 to forward to. acgl2 is built lazily (first
 * enable), long after the first landblocks streamed in, so the hub keeps the current state and REPLAYS it on `attach`. Memory:
 * two small sets, only on pages that installed the hub (debug builds). A target that throws is reported through `onError` and
 * never reaches the caller: the feed is acgl2's problem, never the page's.
 *
 * State model: a block is LOADED while its terrain is, and has OBJECTS while the streamer shows its object pools. The target is told
 * `loadBlock(id, objects)` when the terrain arrives (with whatever the object state is then), `setObjectsLoaded` only for blocks the
 * target already has terrain for, and `unloadBlock` when the terrain goes. An objects signal for a block with no terrain yet is
 * remembered and applied when the terrain loads.
 */
export class Acgl2FeedHub {
  private target: Acgl2WorldFeed | null = null;
  private readonly terrain = new Set<number>();
  private readonly objects = new Set<number>();
  /** Blocks whose last loadBlock the target refused (terrain missing in acgl2 until a later request succeeds or the block unloads). */
  private readonly refusedIds = new Set<number>();

  constructor(
    private readonly onError: (where: string, err: unknown) => void = () => {},
    /** The terrain streamer's load / unload log (C3-tr): `sync` drains it into this hub. Absent: terrain reaches the hub only through terrainLoaded / terrainUnloaded. */
    private readonly landblocks: LandblockEvents | null = null,
  ) {}

  /** The drain sink, built once: `sync` runs every frame and must not allocate a closure each time. */
  private readonly drainSink = (fileId: number, loaded: boolean): void => { if (loaded) this.terrainLoaded(fileId); else this.terrainUnloaded(fileId); };

  /**
   * Follow the landblock events record: every block the terrain streamer loaded or unloaded since the last call reaches `terrainLoaded` / `terrainUnloaded`, in order.
   * Called once per frame and before `attach` replays, so the hub's state is current when the world is first fed. A target that throws is reported through `onError`
   * (terrainLoaded / terrainUnloaded guard it) and never stops the drain.
   */
  sync(): void {
    this.landblocks?.drain(this.drainSink);
  }

  /** Replay everything loaded so far into `target`, then forward live. A second attach replaces the target (no second replay of the old one). */
  attach(target: Acgl2WorldFeed): void {
    this.sync();
    this.target = target;
    for (const id of this.terrain) this.guard('replay', () => this.request(id));
  }

  detach(): void { this.target = null; }

  get attached(): boolean { return this.target !== null; }
  /** Loaded terrain blocks / blocks with their objects shown, for the debug report and tests. */
  get counts(): { landblocks: number; objects: number; refused: number } {
    let objects = 0;
    for (const id of this.objects) if (this.terrain.has(id)) objects++;
    return { landblocks: this.terrain.size, objects, refused: this.refusedIds.size };
  }

  /** Debug: ask the target for the objects of every block whose terrain is loaded (the probe's "every block with objects" experiment). */
  forceObjects(): number {
    for (const id of this.terrain) this.guard('forceObjects', () => { if (this.refusedIds.has(id) || !this.target) this.request(id); else this.target.setObjectsLoaded(id, true); });
    return this.terrain.size;
  }

  terrainLoaded(fileId: number): void {
    this.terrain.add(fileId);
    this.guard('loadBlock', () => this.request(fileId));
  }

  terrainUnloaded(fileId: number): void {
    this.terrain.delete(fileId);
    this.refusedIds.delete(fileId);
    this.guard('unloadBlock', () => this.target?.unloadBlock(fileId));
  }

  objectsShown(fileId: number, on: boolean): void {
    if (on) this.objects.add(fileId); else this.objects.delete(fileId);
    if (!this.terrain.has(fileId)) return;
    this.guard('setObjectsLoaded', () => { if (this.refusedIds.has(fileId) || !this.target) { this.request(fileId); return; } this.target.setObjectsLoaded(fileId, on); });
  }

  /** Ask the target to load a block with its current object state and record whether it took it. */
  private request(fileId: number): void {
    const t = this.target;
    if (!t) return;
    if (t.loadBlock(fileId, this.objects.has(fileId))) this.refusedIds.delete(fileId); else this.refusedIds.add(fileId);
  }

  private guard(where: string, fn: () => void): void {
    try { fn(); } catch (err) { this.onError(where, err); }
  }
}

/**
 * Decorate the STATICS pool so its add / remove (a block's objects shown / hidden) also tell the hub. The real pool runs FIRST, so a
 * throwing hub never leaves three's own world half-built. The three object pools of a block (statics, buildings, scenery) are added
 * and removed together by the streamer, so one of them stands for all.
 */
export function teeObjectsSignal(pool: BlockPoolLike, hub: Acgl2FeedHub): BlockPoolLike {
  return {
    addBlock(blockKey, entries) { pool.addBlock(blockKey, entries); hub.objectsShown(fileIdOfBlockKey(blockKey), true); },
    removeBlock(blockKey) { pool.removeBlock(blockKey); hub.objectsShown(fileIdOfBlockKey(blockKey), false); },
    setVisible(visible) { pool.setVisible(visible); },
  };
}
