/**
 * DreamWeave perf (perf/dungeon-cell-flood, `?dungeoncellflood=`, default on in DreamWeave): the dungeon draws only the streamed env cells the CAMERA's portal flood reaches
 * (PView::DrawInside @ 005a5860 -> ConstructView; PView::DrawCells @ 005a4840 draws only the cells that walk reached, with their objects), plus the player's own cell and the
 * cells whose statics spill into those. The player's-PVS rule (DungeonRenderer.applyPortalVisibility) is the fallback when the flood has no answer.
 *
 * C2-dg: the answer is a three-free record (`DungeonViewRecord`, @ac/world-geom records/cellVisibility.ts) computed on the camera arrays (`CellCamera`). This module only decides WHEN
 * it is computed and keeps the page's counters; it writes no three group's `visible` any more (the cell feed reads the record).
 *
 * One answer for "which cells draw this frame": `drawnCells(camera)`. The cell feed, the server objects (ServerObjectManager.applyFloodCull, the unreached-cell rule) and the particle emitters
 * (unreachedEmitters) all read that same set, so a cell's contents draw exactly when its cell draws. It is computed once per frame on first ask (the objects' cull runs before `settle`, the
 * emitters after it) and no later than the objects' cull: no frame lag. `lastReached` is the separate one-frame-late answer for a cell the PVS hid (objects' `updateInteriorVisibility`,
 * which runs before the camera is final). One exception to "exactly when its cell draws": when `settle` stands down (the black-frame guard: no streamed cell is in the set), the feed draws
 * every cell the PVS left visible but the consumers keep the same set, so the contents of cells outside it stay hidden as they were before this rule existed.
 */
import { DungeonViewRecord, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default: on (priced at the Drift hub and a large dungeon, perf/dungeon-cell-flood). `?dungeoncellflood=0` turns it off on every build. */
export const DUNGEON_CELL_FLOOD_DREAMWEAVE_DEFAULT = true;
const dungeonCellFloodPage: () => boolean = pagePerfSwitch('dungeoncellflood', DUNGEON_CELL_FLOOD_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setDungeonCellFloodOverride(on: boolean | null): void { override = on; }
export function dungeonCellFloodOverride(): boolean | null { return override; }
export function dungeonCellFloodOn(): boolean { return override ?? dungeonCellFloodPage(); }

export interface DungeonCellFloodDeps {
  /** The dungeon view record: its `cells` are the streamed cells, its `drawn` / `valid` the answer this rule writes. */
  record: DungeonViewRecord;
  /** The env cells (low 16 bits) the camera's portal flood reaches, or null (UnreachedFlood.reachedCells, at most once per frame). */
  reached: (camera: CellCamera) => ReadonlySet<number> | null;
  /** True while the player is in a dungeon with its cells streamed. */
  active: () => boolean;
  /** The player's own cell (full id or low 16 bits; 0 = unknown): it always draws, even when the camera's flood does not reach it. */
  playerCell: () => number;
  /**
   * The other env cells (low 16 bits) the cell's static objects reach into (EnvCellRenderer.staticSpillCells; null = unknown, treated as none). Retail draws an object
   * in every cell it overlaps, so a cell is also wanted when a cell its statics reach into is reached or is the player's (a staircase that is a stab of the room
   * behind the camera but runs down into the camera's room). Required, so a page that builds the rule without it fails the type check.
   */
  spill: (cellId: number) => readonly number[] | null;
}

/**
 * The page's wiring of the dungeon draw, as pure value helpers (pinned in tests/verify-dreamweave-perf-dungeon-cell-flood.ts).
 */

/** Whether an env cell draws, as server objects see it: a cell the PVS hid (`pvsDrawn === false`) that last frame's camera flood reached draws too; `undefined` (no answer) stays. */
export function cellDrawnWithFlood(pvsDrawn: boolean | undefined, reachedLastFrame: boolean): boolean | undefined {
  return pvsDrawn === false && reachedLastFrame ? true : pvsDrawn;
}

/** The player's tracked dungeon cell: a lookup that found a different cell moves it, a failed lookup (0) keeps the last known cell instead of falling back to "show every streamed cell". */
export function trackDungeonCell(found: number, current: number): number {
  return found !== 0 && found !== current ? found : current;
}

/**
 * The env cell the flood judges a server object by: the player's own cell is never judged (0 = "judged by the frustum alone"), so an object standing in the player's
 * cell draws even when the camera's flood does not reach that cell (the boom behind a wall). Retail draws the viewer's cell; the cell group itself already always draws.
 * `playerCell` is the full cell id or its low 16 bits, 0 when not in a dungeon (then only a cell with no index, which the flood does not judge either, maps to 0).
 */
export function objectFloodCell(cell: number, playerCell: number): number {
  return (cell & 0xffff) === (playerCell & 0xffff) ? 0 : cell;
}

/** The player's cell as the flood's object rule sees it: the live dungeon cell while in a dungeon, 0 otherwise (a stale id from a past visit must not exempt anything). */
export function playerCellForFlood(inDungeon: boolean, dungeonCellId: number): number {
  return inDungeon ? dungeonCellId : 0;
}

/** A value computed at most once per tick: the flood answer is shared by two consumers within a frame, and its retry / hold counters count frames, not calls. */
export class OncePerFrame<T> {
  private tickNo = 0;
  private at = -1;
  private value: T | undefined;
  /** Starts a new frame: the next `get` computes again. */
  tick(): void { this.tickNo++; }
  get(compute: () => T): T {
    if (this.at !== this.tickNo) { this.at = this.tickNo; this.value = compute(); }
    return this.value as T;
  }
}

/**
 * The page's per-frame flood wiring, as one object main.ts calls (pinned in tests/verify-dreamweave-perf-dungeon-cell-flood.ts by running it): the camera flood is taken once per frame
 * (`raw`), the cell groups read it through the rule, and the server objects and emitters read `consumerCells`, the rule's drawn-cell answer over it. `beginFrame()` starts the frame for
 * both the flood answer and the rule's drawn-cell answer; call it once per frame after the camera is final and BEFORE the objects' decide.
 */
export class CellFloodFrame {
  private readonly once = new OncePerFrame<ReadonlySet<number> | null>();
  private rule: DungeonCellFlood | null = null;
  constructor(private readonly compute: (camera: CellCamera) => ReadonlySet<number> | null) {}
  /** The flood answer, computed at most once per frame (its retry / hold counters count frames, not calls). */
  readonly raw = (camera: CellCamera): ReadonlySet<number> | null => this.once.get(() => this.compute(camera));
  /** Hands over the rule whose drawn-cell answer the consumers read; until then `consumerCells` is the plain flood. */
  bind(rule: DungeonCellFlood): void { this.rule = rule; }
  /** What the objects' and emitters' unreached-cell rules judge a cell by: the rule's drawn-cell answer, else the plain flood. */
  readonly consumerCells = (camera: CellCamera): ReadonlySet<number> | null => {
    const raw = this.raw(camera);
    return this.rule ? this.rule.consumerCells(camera, raw) : raw;
  };
  beginFrame(): void { this.once.tick(); this.rule?.beginFrame(); }
}

/** What `cullObjectsByFlood` calls: the server-object manager's cull (ServerObjectManager.applyFloodCull). */
export interface FloodCullTarget { applyFloodCull(drawnCells: ReadonlySet<number> | null, playerCell: number): void }

/**
 * The per-frame step main.ts runs for the server objects' unreached-cell rule (C2-ob), as one function so its order and arguments are pinned by a test that runs it (a call written
 * inline in main.ts is not): start the frame (`beginFrame`: the flood and the rule's drawn-cell answer are taken fresh for THIS frame's camera), then judge every object by the
 * cells the consumers draw, with the player's own cell (`playerCellForFlood`) exempt. Call it once per frame after the camera is final and AFTER `updateInteriorVisibility`
 * (which resets each object's culled flag and record, so a cull written before it is erased). `objects` is null or undefined before the object manager exists; the frame still starts.
 */
export function cullObjectsByFlood(frame: CellFloodFrame, camera: CellCamera, objects: FloodCullTarget | null | undefined, inDungeon: boolean, dungeonCellId: number): void {
  frame.beginFrame();
  objects?.applyFloodCull(frame.consumerCells(camera), playerCellForFlood(inDungeon, dungeonCellId));
}

export class DungeonCellFlood {
  /** Counters since the page loaded (acDebug.setDungeonCellFlood). `hiddenLast` / `shownLast`: the last settled frame's PVS-visible cells the rule leaves out, and PVS-hidden cells it adds. */
  applied = 0;
  hiddenTotal = 0;
  shownTotal = 0;
  hiddenLast = 0;
  shownLast = 0;
  /** Frames the rule would have left no cell drawn and stood down. */
  blackGuard = 0;
  private lastReachedSet: ReadonlySet<number> | null = null;
  private lastReachedValid = false;
  /** This frame's answer is in the record (`record.valid` says it exists, else consumers fall back). */
  private drawnFresh = false;
  // Per-compute state read by the cell visitors (members, so the visitors are allocated once and the forEach passes allocate nothing).
  private curReached: ReadonlySet<number> | null = null;
  private curKeep = 0;
  private lastKeep = 0;
  private wanted = 0;
  private hidden = 0;
  private shown = 0;

  constructor(private readonly d: DungeonCellFloodDeps) {}

  /** Whether `cell` (the full id; only its low 16 bits matter to the flood) was drawn by the last settled frame's flood (false when none settled): server objects follow it for cells the PVS hid. */
  lastReached(cell: number): boolean {
    if (!this.lastReachedValid || !this.lastReachedSet) return false;
    const idx = cell & 0xffff;
    if (idx < 0x100) return false; // outdoor and land cells have no env statics: no spill lookup, no loads
    if (this.lastReachedSet.has(idx)) return true;
    // A cell drawn only because its statics reach a reached cell (or the player's) draws its objects too. Looked up only for a cell the flood did not reach.
    return DungeonViewRecord.reachesBySpill(this.d.spill, cell >>> 0, this.lastReachedSet, this.lastKeep);
  }

  /** Starts a new frame: the next `drawnCells` computes again. Call where the page ticks its once-per-frame flood answer. */
  beginFrame(): void { this.drawnFresh = false; }

  /**
   * The env cells (low 16 bits) that draw this frame: the camera flood's reached cells, the player's cell, and every streamed cell whose statics reach into one of those. Null when this rule
   * has no answer (switch off, not in a dungeon, the flood has none or an empty one): consumers then keep the plain flood (or no rule), and the feed draws by the PVS slots. Computed on first
   * ask per frame, in place (no allocation once warm); the returned set is reused: read it within the frame. One camera per frame, like OncePerFrame.
   */
  drawnCells(camera: CellCamera): ReadonlySet<number> | null {
    if (!this.drawnFresh) this.computeDrawn(camera);
    return this.d.record.valid ? this.d.record.drawn : null;
  }

  /** What an objects / emitters consumer judges a cell by: the drawn set when this rule has one (never fewer cells than the plain flood `raw`), else `raw`. */
  consumerCells(camera: CellCamera, raw: ReadonlySet<number> | null): ReadonlySet<number> | null {
    return this.drawnCells(camera) ?? raw;
  }

  private computeDrawn(camera: CellCamera): void {
    this.drawnFresh = true;
    this.d.record.invalidate();
    this.curReached = null;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    const reached = this.d.reached(camera);
    if (!reached || reached.size === 0) return;
    this.curReached = reached;
    this.curKeep = this.d.playerCell() & 0xffff;
    this.d.record.computeDrawn(reached, this.d.playerCell(), this.d.spill);
  }

  private readonly countWanted = (_s: { visible: boolean }, id: number): void => {
    if (this.d.record.drawn.has(id & 0xffff)) this.wanted++;
  };

  private readonly tally = (s: { visible: boolean }, id: number): void => {
    const inSet = this.d.record.drawn.has(id & 0xffff);
    if (inSet && !s.visible) this.shown++;
    else if (!inSet && s.visible) this.hidden++;
  };

  /**
   * Settles this frame's answer after the camera is final: takes the drawn set (computed now unless an earlier consumer of the frame did), applies the black-frame guard (stand down when no
   * streamed cell is in the set: the feed then draws by the PVS slots) and publishes `lastReached` for the next frame's objects. Replaces the old apply / restore pair.
   */
  settle(camera: CellCamera): void {
    this.lastReachedValid = false;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    const set = this.drawnCells(camera);
    if (!set) return;
    const reached = this.curReached!;
    const cells = this.d.record.cells;
    this.wanted = 0;
    cells.forEach(this.countWanted);
    if (this.wanted === 0) { this.blackGuard++; return; } // the consumers keep the set; the feed draws by the PVS slots (its own check of the same condition)
    this.hidden = 0; this.shown = 0;
    cells.forEach(this.tally);
    this.lastReachedSet = reached;
    this.lastKeep = this.curKeep;
    this.lastReachedValid = true;
    this.applied++;
    this.hiddenTotal += this.hidden; this.shownTotal += this.shown;
    this.hiddenLast = this.hidden; this.shownLast = this.shown;
  }
}
