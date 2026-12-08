/**
 * The radar's dungeon-map lifecycle (main.ts feeds it the player's cell once a frame).
 *
 * RadarDungeonTracker decides WHICH landblock's map the radar shows: only a dungeon cell (isDungeonCell: an
 * interior cell that does not see outside; a hut or shop interior is not one) gets a map, and the map belongs
 * to the cell's landblock. Entering a dungeon landblock asks the builder once; staying in it asks again only
 * while the builder has nothing yet (null means "not ready", see DungeonLayerBuilder); outdoors, in a building
 * interior or on another landblock drops the layer, so coming back to a landblock never reuses a stale one.
 *
 * DungeonLayerBuilder makes the map off the frame and in time slices: the landblock's cells are made resident first
 * (the UB Dungeon Maps window does the same: host.ensureDungeon), then the geometry is built (createDungeonMapBuilder)
 * and baked (DungeonRadarLayer.bakeStep) a few cells at a time, each slice in its own scheduled task (idle time where
 * the host has it), so entering even the biggest dungeon never makes a long task and the radar draws without the map
 * until it is ready. A build abandoned (another landblock requested, or released) stops at its next slice and its
 * layer is never returned.
 */
import { isDungeonCell, type DungeonMapBuilder, type DungeonMap } from '../maps/dungeonMapModel.js';
import type { DungeonRadarLayer } from './DungeonRadarLayer.js';

export class RadarDungeonTracker {
  private landblock: number | null = null;
  private layer: DungeonRadarLayer | null = null;

  /**
   * `build` returns the layer for a landblock, or null while it has none yet (asked again on the next update).
   * `release` runs whenever the tracked landblock is dropped (outdoors, building interior, other landblock).
   */
  constructor(
    private readonly build: (landblock: number) => DungeonRadarLayer | null,
    private readonly release: () => void = () => {},
  ) {}

  /** The layer the tracker holds right now (null while none: outdoors, or still building). */
  get current(): DungeonRadarLayer | null {
    return this.layer;
  }

  /** The layer for the player's dungeon landblock, or null outside one. Allocation-free once built. */
  update(cellId: number, cellFlags: number | null): DungeonRadarLayer | null {
    if (!isDungeonCell(cellId, cellFlags)) {
      this.drop();
      return null;
    }
    const landblock = (cellId & 0xffff0000) >>> 0;
    if (landblock !== this.landblock) {
      this.drop();
      this.landblock = landblock;
    }
    if (this.layer === null) this.layer = this.build(landblock);
    return this.layer;
  }

  /** Drops the tracked landblock and its layer (releasing the builder), whatever the next cell is. */
  reset(): void {
    this.drop();
  }

  private drop(): void {
    if (this.landblock === null) return;
    this.landblock = null;
    this.layer?.dispose?.(); // frees the layer's map bitmap (a fake layer in a test may have none)
    this.layer = null;
    this.release();
  }
}

export interface DungeonLayerBuilderDeps {
  /** Makes the landblock's cells resident (UB host.ensureDungeon); undefined when everything is already loaded. */
  ensure?: (landblock: number) => Promise<unknown> | undefined;
  /** The landblock's map builder (createDungeonMapBuilder over the cell source). */
  createMapBuilder: (landblock: number) => DungeonMapBuilder;
  /** The layer for a finished map, its bake deferred (`new DungeonRadarLayer(map, undefined, true)`); the builder runs bakeStep. */
  makeLayer: (map: DungeonMap) => DungeonRadarLayer;
  /**
   * Runs one slice later, never inside the frame that asked, with the slice's remaining time in ms
   * (requestIdleCallback's timeRemaining where available, a few ms otherwise).
   */
  schedule: (run: (timeRemaining: () => number) => void) => void;
}

export class DungeonLayerBuilder {
  private landblock: number | null = null;
  private layer: DungeonRadarLayer | null = null;
  private ticket = 0;

  constructor(private readonly deps: DungeonLayerBuilderDeps) {}

  /** The layer for `landblock` when it is ready, else null (the first call for a landblock starts the build). */
  request(landblock: number): DungeonRadarLayer | null {
    if (landblock === this.landblock) return this.layer;
    this.landblock = landblock;
    this.layer = null;
    const ticket = ++this.ticket;
    let mapBuilder: DungeonMapBuilder | null = null;
    let baking: DungeonRadarLayer | null = null;
    const slice = (timeRemaining: () => number): void => {
      if (ticket !== this.ticket) return; // abandoned: another landblock, or released
      try {
        if (!baking) {
          mapBuilder ??= this.deps.createMapBuilder(landblock);
          const r = mapBuilder.step(timeRemaining);
          if (r === 'pending') { this.deps.schedule(slice); return; }
          if (r === null) return; // no cells: the radar draws without a map
          baking = this.deps.makeLayer(r);
        }
        if (!baking.bakeStep(timeRemaining)) { this.deps.schedule(slice); return; }
        this.layer = baking;
      } catch {
        this.layer = null; // a bad cell must not break the frame; the radar just draws without the map
      }
    };
    const start = (): void => this.deps.schedule(slice);
    let pending: Promise<unknown> | undefined;
    try { pending = this.deps.ensure?.(landblock); } catch { pending = undefined; }
    if (pending) pending.then(start, start); // a failed load draws what is resident, as the UB window does
    else start();
    return null;
  }

  /** Forgets the landblock and abandons a build still in flight. */
  release(): void {
    this.landblock = null;
    this.layer?.dispose?.(); // frees the released layer's map bitmap
    this.layer = null;
    this.ticket++;
  }
}

/** A real cell whose flags read null (not resident) is read again no sooner than this many ms later. */
export const FLAGS_RETRY_MS = 250;

/**
 * What the frame loop calls once a frame: the tracker plus the cell's EnvCell flags and the player's landblock-local
 * position. The flags are read when the cell CHANGES, never per frame (reading one parses the cell, and a cell the DAT
 * does not have yet counts a miss), and only for a real EnvCell id. A landblock-only id (low word 0xFFFE / 0xFFFF, a
 * dungeon's 0xXXYYFFFF) names no cell, so its flags stay null, which counts as a dungeon (UB's missing-cell rule).
 * A REAL cell whose flags read null is not resident yet: the answer is null (no map, no build started) and the read is
 * retried every FLAGS_RETRY_MS, so a building interior is never taken for a dungeon and a missing cell is not asked for
 * every frame. Position is from the LIVE world coordinates, in the landblock frame of `cellId` (MovementSync.frameOf's
 * rule for interiors), so the map cannot lag the dots.
 */
export class RadarDungeonInput {
  /** The player in the tracked landblock's frame, metres; valid after update(). */
  px = 0;
  py = 0;
  pz = 0;
  private cellId = 0;
  private flags: number | null = null;
  /** True once `flags` is settled for `cellId`. */
  private flagsKnown = false;
  private nextReadAt = 0;
  /**
   * Flags already read, by cell id (a cell's flags never change): crossing back into a known cell reads nothing, where the
   * read parses the whole EnvCell. Only a read that returned flags is kept, never a null (the retry rule), and a session's end clears it.
   */
  private readonly knownFlags = new Map<number, number>();

  constructor(
    private readonly tracker: RadarDungeonTracker,
    /** The cell's EnvCell flags, or null when the cell is unknown (main.ts: envCellRenderer.loadEnvCell). */
    private readonly readFlags: (cellId: number) => number | null,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** `cellId` the player's cell (0 outdoors); world x / z in metres (AC x east, AC y north), `feetY` the feet height. */
  update(cellId: number, worldX: number, worldZ: number, feetY: number): DungeonRadarLayer | null {
    this.px = worldX - ((cellId >>> 24) & 0xff) * 192;
    this.py = worldZ - ((cellId >>> 16) & 0xff) * 192;
    this.pz = feetY;
    if (cellId !== this.cellId) {
      this.cellId = cellId;
      this.flagsKnown = false;
      this.flags = null;
      this.nextReadAt = 0;
      const known = this.knownFlags.get(cellId);
      if (known !== undefined) { this.flags = known; this.flagsKnown = true; }
    }
    if (!this.flagsKnown) {
      const low = cellId & 0xffff;
      if (low >= 0x100 && low < 0xfffe) {
        const t = this.now();
        if (t < this.nextReadAt) return null;
        this.flags = this.readFlags(cellId);
        if (this.flags === null) { this.nextReadAt = t + FLAGS_RETRY_MS; return null; }
        this.knownFlags.set(cellId, this.flags);
      }
      this.flagsKnown = true; // read, or a landblock id / outdoor cell that names no EnvCell
    }
    return this.tracker.update(cellId, this.flags);
  }

  /** A new character session: drops the layer and abandons any build (the tracker's release), so the next update starts over. */
  reset(): void {
    this.tracker.reset();
    this.cellId = 0;
    this.flags = null;
    this.flagsKnown = false;
    this.nextReadAt = 0;
    this.knownFlags.clear();
  }
}

/** The forced-slice budget: a slice the browser ran after its timeout (no idle time) and the no-rIC fallback get this many ms. */
export const FORCED_SLICE_MS = 4;
/** Where requestIdleCallback is missing (Safari), slices are spaced at least this far apart (one frame), never run back to back. */
export const FALLBACK_SLICE_DELAY_MS = 16;
/** requestIdleCallback's own deadline: a slice runs within this long even on a page that never idles. */
export const IDLE_TIMEOUT_MS = 200;
/**
 * Once a slice has been FORCED (its idle callback timed out: the page has no idle time), the next slice's deadline is one
 * frame, not IDLE_TIMEOUT_MS: the largest dungeon (0x00D1) takes about 108 slices, and at 200 ms each a never-idle page
 * (throttled 4x) showed the map 18-21 s after arrival. Each forced slice is still at most FORCED_SLICE_MS, so the cost
 * on a busy page is one 4 ms task per frame while the build runs; a slice that gets real idle time puts the long deadline back.
 */
export const BUSY_TIMEOUT_MS = 16;

interface IdleDeadlineLike { didTimeout: boolean; timeRemaining(): number }
interface SchedulerGlobal {
  requestIdleCallback?: (cb: (d: IdleDeadlineLike) => void, o?: { timeout: number }) => number;
  setTimeout: (cb: () => void, ms: number) => unknown;
}

/**
 * DungeonLayerBuilderDeps.schedule for a browser: one slice per idle period, with the idle period's own timeRemaining.
 * A slice the browser forced after its timeout (a busy page has no idle time) gets FORCED_SLICE_MS so it still advances,
 * and the slices after it ask for a BUSY_TIMEOUT_MS deadline until one gets real idle time. Without requestIdleCallback
 * (Safari) a slice runs after FALLBACK_SLICE_DELAY_MS with the same fixed budget: the delay is never 0, or the slices would
 * run back to back and starve the page. (Mirrors HudPrewarm's idleSchedule.)
 */
export function createSliceScheduler(
  g: SchedulerGlobal = globalThis as unknown as SchedulerGlobal,
  now: () => number = () => performance.now(),
): (run: (timeRemaining: () => number) => void) => void {
  let busy = false; // the last slice was forced: the page has no idle time
  return (run) => {
    const fixed = (): void => { const end = now() + FORCED_SLICE_MS; run(() => end - now()); };
    if (typeof g.requestIdleCallback === 'function') {
      g.requestIdleCallback((d) => {
        busy = d.didTimeout;
        if (d.didTimeout) fixed(); else run(() => d.timeRemaining());
      }, { timeout: busy ? BUSY_TIMEOUT_MS : IDLE_TIMEOUT_MS });
    } else {
      g.setTimeout(fixed, FALLBACK_SLICE_DELAY_MS);
    }
  };
}
