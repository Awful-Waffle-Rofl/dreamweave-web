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

  private drop(): void {
    if (this.landblock === null) return;
    this.landblock = null;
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
    this.layer = null;
    this.ticket++;
  }
}

/**
 * What the frame loop calls once a frame: the tracker plus the cell's EnvCell flags and the player's landblock-local
 * position. The flags are read when the cell CHANGES, never per frame (reading one parses the cell), and only for a real
 * EnvCell id: a landblock-only id (low word 0xFFFE / 0xFFFF, a dungeon's 0xXXYYFFFF) names no cell, so its flags stay
 * null, which counts as a dungeon (UB's missing-cell branch). Position is from the LIVE world coordinates, in the
 * landblock frame of `cellId` (MovementSync.frameOf's rule for interiors), so the map cannot lag the dots.
 */
export class RadarDungeonInput {
  /** The player in the tracked landblock's frame, metres; valid after update(). */
  px = 0;
  py = 0;
  pz = 0;
  private cellId = 0;
  private flags: number | null = null;

  constructor(
    private readonly tracker: RadarDungeonTracker,
    /** The cell's EnvCell flags, or null when the cell is unknown (main.ts: envCellRenderer.loadEnvCell). */
    private readonly readFlags: (cellId: number) => number | null,
  ) {}

  /** `cellId` the player's cell (0 outdoors); world x / z in metres (AC x east, AC y north), `feetY` the feet height. */
  update(cellId: number, worldX: number, worldZ: number, feetY: number): DungeonRadarLayer | null {
    if (cellId !== this.cellId) {
      this.cellId = cellId;
      const low = cellId & 0xffff;
      this.flags = low >= 0x100 && low < 0xfffe ? this.readFlags(cellId) : null;
    }
    this.px = worldX - ((cellId >>> 24) & 0xff) * 192;
    this.py = worldZ - ((cellId >>> 16) & 0xff) * 192;
    this.pz = feetY;
    return this.tracker.update(cellId, this.flags);
  }
}

