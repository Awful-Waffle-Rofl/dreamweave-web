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

/**
 * Records what the world has loaded and forwards it to acgl2 once there is an acgl2 to forward to. acgl2 is built lazily (first
 * enable), long after the first landblocks streamed in, so the hub keeps the current state and REPLAYS it on `attach`. Memory:
 * two small sets, only on pages that installed the hub (debug builds). A target that throws is reported through `onError` and
 * never reaches the caller: the feed is acgl2's problem, never the page's.
 *
 * State model: a block is LOADED while its terrain is, and has OBJECTS while the streamer shows its objects (LandblockObjectStreamer, `objectsShown`). The target is told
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
  // Paced mode (coverLoad.ts): while the world is covered, loads and unloads wait here and are handed over one at a time (`stepLoad`, `stepUnload`).
  private paced = false;
  /** Blocks the target was asked to load and not since told to unload. */
  private readonly handed = new Set<number>();
  private readonly waitLoad = new Set<number>();
  private readonly waitUnload = new Set<number>();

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

  /** On: terrain loads and unloads queue for `stepLoad` / `stepUnload`. Off (the default): whatever is queued is handed over now, unloads first. */
  setPaced(on: boolean): void {
    this.paced = on;
    if (on) return;
    while (this.stepUnload()) { /* the next one */ }
    for (const id of [...this.waitLoad]) this.hand(id);
  }

  /** Queued loads and unloads. */
  get queuedLoads(): number { return this.waitLoad.size; }
  get queuedUnloads(): number { return this.waitUnload.size; }

  /** Terrain events the streamer logged and no `sync` has read yet. */
  get unsynced(): number { return this.landblocks?.pending ?? 0; }

  /** Queued loads within `maxRing` blocks (Chebyshev) of block (bx, by). */
  queuedNear(bx: number, by: number, maxRing: number): number {
    let n = 0;
    for (const id of this.waitLoad) if (Math.max(Math.abs(((id >>> 24) & 0xff) - bx), Math.abs(((id >>> 16) & 0xff) - by)) <= maxRing) n++;
    return n;
  }

  /** Hand over one queued unload. False when none waits. */
  stepUnload(): boolean {
    for (const id of this.waitUnload) {
      this.waitUnload.delete(id);
      this.handed.delete(id);
      this.guard('unloadBlock', () => this.target?.unloadBlock(id));
      return true;
    }
    return false;
  }

  /** Hand over the queued load nearest block (bx, by), if it is within `maxRing` blocks of it. False when there is none. */
  stepLoad(bx: number, by: number, maxRing = Infinity): boolean {
    let best = -1, ring = Infinity, d2 = Infinity;
    for (const id of this.waitLoad) {
      const dx = ((id >>> 24) & 0xff) - bx, dy = ((id >>> 16) & 0xff) - by;
      const r = Math.max(Math.abs(dx), Math.abs(dy)), q = dx * dx + dy * dy;
      if (r < ring || (r === ring && q < d2)) { best = id; ring = r; d2 = q; }
    }
    if (best < 0 || ring > maxRing) return false;
    this.hand(best);
    return true;
  }

  private hand(id: number): void {
    this.waitLoad.delete(id);
    this.guard('loadBlock', () => {
      const had = this.handed.has(id);
      this.request(id);
      // A block reloaded before its unload was handed over is still held, possibly with objects it should no longer show.
      if (had && !this.objects.has(id)) this.target?.setObjectsLoaded(id, false);
    });
  }

  /** Replay everything loaded so far into `target`, then forward live. A second attach replaces the target (no second replay of the old one). */
  attach(target: Acgl2WorldFeed): void {
    this.sync();
    this.target = target;
    this.forgetQueues();
    for (const id of this.terrain) { if (this.paced) this.waitLoad.add(id); else this.guard('replay', () => this.request(id)); }
  }

  detach(): void { this.target = null; this.forgetQueues(); }

  private forgetQueues(): void { this.handed.clear(); this.waitLoad.clear(); this.waitUnload.clear(); }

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
    if (this.paced && this.target) { this.waitUnload.delete(fileId); this.waitLoad.add(fileId); return; }
    this.guard('loadBlock', () => this.request(fileId));
  }

  terrainUnloaded(fileId: number): void {
    this.terrain.delete(fileId);
    this.refusedIds.delete(fileId);
    if (this.paced && this.target) {
      this.waitLoad.delete(fileId);
      if (this.handed.has(fileId)) this.waitUnload.add(fileId);
      return;
    }
    this.handed.delete(fileId);
    this.guard('unloadBlock', () => this.target?.unloadBlock(fileId));
  }

  objectsShown(fileId: number, on: boolean): void {
    if (on) this.objects.add(fileId); else this.objects.delete(fileId);
    if (!this.terrain.has(fileId) || this.waitLoad.has(fileId)) return; // a queued load reads the object state when it is handed over
    this.guard('setObjectsLoaded', () => { if (this.refusedIds.has(fileId) || !this.target) { this.request(fileId); return; } this.target.setObjectsLoaded(fileId, on); });
  }

  /** Ask the target to load a block with its current object state and record whether it took it. */
  private request(fileId: number): void {
    const t = this.target;
    if (!t) return;
    this.handed.add(fileId);
    if (t.loadBlock(fileId, this.objects.has(fileId))) this.refusedIds.delete(fileId); else this.refusedIds.add(fileId);
  }

  private guard(where: string, fn: () => void): void {
    try { fn(); } catch (err) { this.onError(where, err); }
  }
}
