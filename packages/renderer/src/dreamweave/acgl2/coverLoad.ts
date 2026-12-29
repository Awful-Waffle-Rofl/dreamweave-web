/**
 * Covered loading: feed acgl2 the destination while the portal tunnel covers the world, a few milliseconds a frame.
 *
 * acgl2 learns of landblocks from `Acgl2FeedHub.sync`, whose only per-frame caller is the world draw, and the draw is skipped under the
 * tunnel. Without this, the first frame drawn again unloaded the old area and built every block, model and texture of the new one at once.
 *
 * While covered (and afterwards until the queues are empty) the hub queues its loads and unloads and acgl2 queues the object builds
 * (`setDeferredBuilds`); each frame runs steps for the budget less what last frame's uploads took, at least one:
 *   1. unloads, when fewer block slots are free than loads are waiting;
 *   2. the blocks under and next to the player (`COVER_NEAR_RING`): handed over, then built a model at a time;
 *   3. env cells, those of the near blocks first;
 *   4. the other unloads, then the other blocks outward from the player.
 * A frame that shows the world finishes step 2 and the near env cells whatever it costs: what the player stands in and next to is never
 * left unbuilt for a frame that is drawn uncovered. (A dungeon is one landblock, so all its cells are near.) Pending uploads are issued at
 * the end of each covered frame (no draw does it).
 *
 * "Near" is measured from the PLAYER's block (in a dungeon, the dungeon's landblock), never the camera's: `playerFocus`.
 */
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import type { Acgl2FeedHub } from './feed.js';
import type { Acgl2CellFeedHub, CellFrameSources } from './cellFeed.js';

/** `?coverload=0` turns it off (today's behaviour); on by default in the DreamWeave edition. */
export const coverLoadOn: () => boolean = pagePerfSwitch('coverload', true);

/** The time a paced frame gives to steps, ms, while the main thread draws the tunnel (or the world). */
export const COVER_LOAD_BUDGET_MS = 8;

/**
 * The same while something off the main thread draws the tunnel (`tunnelDrawnByWorker`) and no world is drawn: a first visit's work then
 * fits today's hold, and a frame stays short enough for the network and sound that still run here.
 */
export const COVER_LOAD_WORKER_BUDGET_MS = 24;

/** With a worker drawing, the arrival ring's pump takes up to 40 ms of a frame: this and that pump together stay near this many ms (`spentElsewhere`). */
export const COVER_FRAME_WORKER_LIMIT_MS = 44;

/** "Stands in and next to": blocks within this Chebyshev distance of the player's. The tunnel waits for these only. */
export const COVER_NEAR_RING = 1;

/** The block the player is in: the dungeon's landblock in a dungeon (dungeon coordinates lie far outside its square), else the block under them. */
export function playerFocus(out: { bx: number; by: number }, inDungeon: boolean, dungeonCellId: number, worldX: number, worldZ: number): void {
  const dungeon = inDungeon && dungeonCellId !== 0;
  out.bx = dungeon ? (dungeonCellId >>> 24) & 0xff : Math.floor(worldX / 192) & 0xff;
  out.by = dungeon ? (dungeonCellId >>> 16) & 0xff : Math.floor(worldZ / 192) & 0xff;
}

/** `?coverloadms=N` (URL overrides only): another budget, for measuring. */
export function coverLoadBudget(search: string, urlOverrides: boolean): number {
  const raw = urlOverrides ? Number(new URLSearchParams(search).get('coverloadms') ?? NaN) : NaN;
  return Number.isFinite(raw) && raw >= 0 ? raw : COVER_LOAD_BUDGET_MS;
}

/** The part of `Acgl2` the pacer drives. */
export interface CoverLoadTarget {
  setFocus(landblockId: number): void;
  setDeferredBuilds(on: boolean): void;
  stepBuild(maxRing?: number): boolean;
  queuedBuilds(maxRing?: number): number;
  owedBlocks(maxRing?: number): number;
  readonly freeBlockSlots: number;
}

export interface CoverLoadDeps {
  hub: Acgl2FeedHub;
  /** Null while acgl2 is not built, is off or lacks the deferred builds. */
  target(): CoverLoadTarget | null;
  /** The env-cell feed, or null when there is none attached. */
  cells(): { hub: Acgl2CellFeedHub; sources: CellFrameSources } | null;
  /** The player's block (`playerFocus`): the destination from the arrival frame on. */
  focus(): { bx: number; by: number };
  /** Issue pending uploads without drawing, when any are owed. */
  settle(): void;
  clock(): number;
  onError(where: string, err: unknown): void;
}

export interface CoverLoadReadings {
  /** Frames that ran steps, and steps run (cells included). */
  frames: number;
  steps: number;
  /** The longest single step and the longest frame's steps plus uploads, ms. */
  longestStepMs: number;
  longestFrameMs: number;
  /** Near steps and near env cells a frame that showed the world had to finish at once. */
  nearFlushed: number;
}

export class CoverLoad {
  budgetMs = COVER_LOAD_BUDGET_MS;
  workerBudgetMs = COVER_LOAD_WORKER_BUDGET_MS;
  /** Set by the host: true while the tunnel is drawn off the main thread, so a covered frame may take `workerBudgetMs`. */
  tunnelDrawnByWorker: () => boolean = () => false;
  /** What other loading took of this frame, ms (`spentElsewhere`). */
  private elsewhereMs = 0;
  /** What the last frame's uploads took: the next frame's steps get that much less. */
  private uploadMs = 0;
  private on = false;
  private cellsNear = 0;
  private cellsLeft = 0;
  private bx = 0;
  private by = 0;
  readonly readings: CoverLoadReadings = { frames: 0, steps: 0, longestStepMs: 0, longestFrameMs: 0, nearFlushed: 0 };

  constructor(private readonly deps: CoverLoadDeps, private readonly enabled: () => boolean = coverLoadOn, search = typeof location !== 'undefined' ? location.search : '') {
    this.budgetMs = coverLoadBudget(search, urlOverridesEnabled());
  }

  /** Loads are queued now (covered, or still working through what a cover left). */
  get pacing(): boolean { return this.on; }

  /** This frame's other loading on the main thread (the arrival ring's pump), ms: told before `step`, and counted only while a worker draws. */
  spentElsewhere(ms: number): void { this.elsewhereMs = ms; }

  /**
   * Once per frame, before the world draw. `covered`: the tunnel is on screen (the host does not call while it is mounted but not yet shown).
   * Does nothing until a cover, and nothing again once everything queued under it is done.
   */
  step(covered: boolean, drawn = !covered): void {
    const d = this.deps;
    const elsewhere = this.elsewhereMs;
    this.elsewhereMs = 0;
    const t = this.enabled() ? d.target() : null;
    if (!t) { this.stop(); return; }
    if (!this.on) {
      if (!covered) return;
      this.on = true;
      d.hub.setPaced(true);
      t.setDeferredBuilds(true);
    }
    const cells = d.cells();
    if (cells) cells.hub.deferLoads = true;
    const worker = covered && !drawn && this.tunnelDrawnByWorker();
    const budget = (worker ? Math.min(this.workerBudgetMs, COVER_FRAME_WORKER_LIMIT_MS - elsewhere) : this.budgetMs) - this.uploadMs;
    this.uploadMs = 0;
    const start = d.clock();
    const f = d.focus();
    this.bx = f.bx; this.by = f.by;
    let did = 0;
    const more = (): boolean => did === 0 || d.clock() - start < budget;
    try {
      t.setFocus(((f.bx << 24) | (f.by << 16) | 0xffff) >>> 0);
      d.hub.sync();
      if (!covered) {
        while (this.timed(t, this.near)) { did++; this.readings.nearFlushed++; }
      } else {
        while (more() && this.timed(t, this.near)) did++;
      }
      this.cellsNear = 0; this.cellsLeft = 0;
      if (cells) {
        const c = cells.hub.syncPaced(cells.sources, this.isNear, () => { const m = more(); if (m) did++; return m; }, !covered, drawn);
        this.cellsNear = c.near; this.cellsLeft = c.left;
        did += c.flushed; this.readings.nearFlushed += c.flushed;
      }
      while (more() && this.timed(t, this.rest)) did++;
      if (covered) { const t0 = d.clock(); d.settle(); this.uploadMs = d.clock() - t0; }
    } catch (err) {
      d.onError('step', err);
    }
    if (did > 0) {
      this.readings.frames++;
      this.readings.steps += did;
      this.readings.longestFrameMs = Math.max(this.readings.longestFrameMs, d.clock() - start);
    }
    if (!covered && d.hub.queuedLoads === 0 && d.hub.queuedUnloads === 0 && d.hub.unsynced === 0 && t.queuedBuilds() === 0 && this.cellsLeft === 0) this.stop();
  }

  /** Content of the destination still missing near the player (`WorldReadySource.owed`); undefined while this is off or acgl2 cannot be fed. */
  owed(): number | undefined {
    const t = this.enabled() ? this.deps.target() : null;
    if (!t) return undefined;
    const f = this.deps.focus();
    return (this.deps.hub.unsynced > 0 ? 1 : 0) + this.deps.hub.queuedNear(f.bx, f.by, COVER_NEAR_RING) + t.owedBlocks(COVER_NEAR_RING) + this.cellsNear;
  }

  /** Back to immediate loading: whatever is queued is done now. */
  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.cellsNear = this.cellsLeft = this.uploadMs = 0;
    const cells = this.deps.cells();
    if (cells) cells.hub.deferLoads = false;
    try {
      this.deps.hub.setPaced(false);
      this.deps.target()?.setDeferredBuilds(false);
    } catch (err) {
      this.deps.onError('stop', err);
    }
  }

  private timed(t: CoverLoadTarget, step: (t: CoverLoadTarget) => boolean): boolean {
    const t0 = this.deps.clock();
    const ran = step(t);
    if (ran) this.readings.longestStepMs = Math.max(this.readings.longestStepMs, this.deps.clock() - t0);
    return ran;
  }

  private readonly isNear = (cellId: number): boolean =>
    Math.max(Math.abs((cellId >>> 24) - this.bx), Math.abs(((cellId >>> 16) & 0xff) - this.by)) <= COVER_NEAR_RING;

  private readonly near = (t: CoverLoadTarget): boolean => {
    const h = this.deps.hub;
    if (h.queuedUnloads > 0 && t.freeBlockSlots < h.queuedLoads && h.stepUnload()) return true;
    return h.stepLoad(this.bx, this.by, COVER_NEAR_RING) || t.stepBuild(COVER_NEAR_RING);
  };

  private readonly rest = (t: CoverLoadTarget): boolean => {
    const h = this.deps.hub;
    return h.stepUnload() || h.stepLoad(this.bx, this.by) || t.stepBuild();
  };
}
