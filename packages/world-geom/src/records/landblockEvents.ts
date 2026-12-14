/**
 * Landblock events record (C3-tr): which terrain landblocks the host loaded and unloaded, and the far-terrain LOD scheme in force.
 * Three-free: it imports only world-geom's own farLod type (see ./README.md).
 *
 * The host's terrain streamer (renderer terrain/TerrainStreamer.ts) APPENDS an event for every block TerrainManager.update loaded or unloaded (and for
 * every loaded block when the streamer is cleared); acgl2's feed hub DRAINS the log once per frame and before it first attaches (feed.ts `Acgl2FeedHub.sync`).
 * It replaces the observer callback TerrainRenderer used to call (`setLandblockObserver`): the log is plain data, so a reader never runs inside the writer.
 *
 * Order is preserved across calls: a block unloaded and loaded again between two drains reads back as unload then load, which is the state the writer left.
 * Ids are the landblock file id (0xXXYYFFFF) as TerrainManager reports it; the log is typed arrays that double when full, so streaming allocates only while it grows.
 *
 * Also held here, because it is the one record the terrain side owns:
 *   - `farLodScheme`: the far-terrain LOD scheme in force (the Distant Terrain Detail row through the Classic rule). Written by the far-terrain driver
 *     (dreamweave/gfx/farTerrain.ts, through `setFarLodScheme`), read by the frame input (`FrameInput.farLodScheme`); acgl2's World re-plans every block's level when it changes.
 */
import type { FarLodScheme } from '../farLod.js';

export class LandblockEvents {
  private ids = new Uint32Array(64);
  private loadedFlags = new Uint8Array(64);
  private head = 0;
  private count = 0;

  /** The far-terrain LOD scheme in force. Retail until the driver says otherwise. */
  farLodScheme: FarLodScheme = 'retail';

  /** Writer: the far-terrain driver. An unchanged value does nothing. */
  setFarLodScheme(scheme: FarLodScheme): void {
    if (this.farLodScheme !== scheme) this.farLodScheme = scheme;
  }

  /** Events not yet drained. */
  get pending(): number { return this.count - this.head; }

  /** Append "loaded" for each id, in order. */
  pushLoaded(ids: readonly number[]): void { for (let i = 0; i < ids.length; i++) this.push(ids[i], 1); }

  /** Append "unloaded" for each id, in order. */
  pushUnloaded(ids: readonly number[]): void { for (let i = 0; i < ids.length; i++) this.push(ids[i], 0); }

  /**
   * Hand every pending event to `sink` in the order it was appended, then forget them. An event is forgotten before its sink call, so a sink that throws
   * loses that one event only: the events after it stay pending for the next drain. Returns how many events the sink was given.
   */
  drain(sink: (fileId: number, loaded: boolean) => void): number {
    let n = 0;
    try {
      while (this.head < this.count) {
        const i = this.head++;
        n++;
        sink(this.ids[i], this.loadedFlags[i] === 1);
      }
    } finally {
      if (this.head >= this.count) { this.head = 0; this.count = 0; }
    }
    return n;
  }

  private push(fileId: number, loaded: 0 | 1): void {
    if (this.count === this.ids.length) this.grow();
    this.ids[this.count] = fileId;
    this.loadedFlags[this.count] = loaded;
    this.count++;
  }

  private grow(): void {
    // Drop the drained prefix while growing, so a long-lived log never keeps dead entries.
    const live = this.count - this.head;
    const cap = Math.max(64, live * 2);
    const ids = new Uint32Array(cap), flags = new Uint8Array(cap);
    ids.set(this.ids.subarray(this.head, this.count));
    flags.set(this.loadedFlags.subarray(this.head, this.count));
    this.ids = ids; this.loadedFlags = flags;
    this.head = 0; this.count = live;
  }
}
