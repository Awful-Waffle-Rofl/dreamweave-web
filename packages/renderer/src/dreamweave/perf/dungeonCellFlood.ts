/**
 * DreamWeave perf (perf/dungeon-cell-flood, `?dungeoncellflood=`, default on in DreamWeave): the dungeon draws every streamed env cell group in the PLAYER cell's
 * PVS (DungeonRenderer.applyPortalVisibility) and, when the player's cell lookup fails, every streamed cell. Retail walks the portals from the CAMERA's cell
 * (PView::DrawInside @ 005a5860 -> ConstructView) and PView::DrawCells @ 005a4840 draws only the cells that walk reached, with their objects. The cells behind a
 * wall or around a corner are submitted to the draw and depth-tested away every frame (their matrix walk stays: scene/HiddenSubtreeMatrixSkip skips only hidden
 * top-level children, and the cell groups sit below the dungeon stream group); and a camera that stands in a neighbouring cell (the third-person boom)
 * can see rooms the player's PVS lacks.
 *
 * This module is the draw-time rule. Each frame, once the camera is final and before the cell furniture's LOD update, `apply(camera)` sets every streamed cell
 * group's `visible` to "the camera cell's portal flood reached it, or it is the player's own cell" (dreamweave/perf/unreachedCells.ts answers the flood), and
 * `restore()` puts back what it changed right after the world draw. The page runs the pair through `run()` (try / finally), so a throwing frame restores too and no stale
 * record can meet the next frame's DungeonRenderer.applyPortalVisibility. A cell the flood reached but the PVS had hidden is shown for the frame, so the camera's neighbour cells draw.
 *
 * Lights: a cell's DAT point lights are children of its stab objects, and three.js collects only the lights under visible ancestors. The light pool
 * (DatLightBudget) is retail's `visible_cell_table` list, which this rule does not change, and a lamp in a cell the camera cannot see still lights the
 * surfaces that are drawn (measured at the Drift hub: hiding such a cell's whole group dimmed the walls beside it by up to 100 of 255). So a cell that
 * carries a light is not hidden as a group: its group stays visible and its drawables (meshes, lines, points, sprites) are hidden instead, the lights stay.
 *
 * Two phases, because the cell furniture is written by LODs inside the frame (DegradeLod.updateParts hides and shows level holders and creates new ones below a stab
 * object, SceneryInstancePool publishes instanced batches): `apply()` does the group pass before the LOD updates (a hidden unlit group makes the furniture LOD skip
 * it), and `hideLitDrawables()`, called after the last LOD writer, walks the lit hidden cells' CURRENT subtree and hides what is visible then. What it records is
 * what the LODs decided, so `restore()` puts back exactly that and no cache of drawables is needed (the walk also sees a holder created this frame). Only the
 * "does this cell carry a light" answer is cached per group (rebuilt when the group's direct child count changes and at the latest every `refreshFrames` frames).
 *
 * Safe by construction: it changes nothing without a dungeon, with the switch off, without a flood answer (any missing input: the camera cell unknown for longer
 * than its hold, a cell's data not loaded), with an empty answer, or when applying it would leave no streamed cell drawn (a black frame is never the outcome).
 * One answer for "which cells draw this frame": `drawnCells(camera)` (the flood's reached cells, the player's cell, and the cells whose statics spill into those). The cell
 * groups (`apply`), the server objects (offscreenObjects' unreached-cell rule) and the particle emitters (unreachedEmitters) all read that same set, so a cell's contents draw
 * exactly when its group draws. It is computed once per frame on first ask (the objects' decide runs before `apply`, the emitters after it) and no later than the objects' decide:
 * no frame lag. `lastReached` is the separate one-frame-late answer for a cell the PVS hid (objects' `updateInteriorVisibility`, which runs before the camera is final).
 * One exception to "exactly when its group draws": when `apply` stands down (the black-frame guard: no streamed cell is in the set), every group draws but the consumers keep the same set, so
 * the contents of cells outside it stay hidden as they were before this rule existed (the plain flood is a subset of that set).
 */
import type * as THREE from 'three';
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
  /** The streamed cell groups by full cell id (DungeonRenderer.cellGroups). */
  cells: () => ReadonlyMap<number, THREE.Object3D>;
  /** The env cells (low 16 bits) the camera's portal flood reaches, or null (UnreachedFlood.reachedCells, at most once per frame). */
  reached: (camera: THREE.Camera) => ReadonlySet<number> | null;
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
  /** Frames after which a group's cached "carries a light" answer is rebuilt even when its direct child count is unchanged; default DEFAULT_REFRESH_FRAMES. */
  refreshFrames?: number;
  /** Milliseconds clock for the phase-2 cost counters; default performance.now. */
  now?: () => number;
}

/** Default for `refreshFrames` (about 2 s at 60 fps): the safety net of the light-answer cache. Rebuilds are staggered by cell index so they do not land on one frame. */
export const DEFAULT_REFRESH_FRAMES = 120;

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
  constructor(private readonly compute: (camera: THREE.Camera) => ReadonlySet<number> | null) {}
  /** The flood answer, computed at most once per frame (its retry / hold counters count frames, not calls). */
  readonly raw = (camera: THREE.Camera): ReadonlySet<number> | null => this.once.get(() => this.compute(camera));
  /** Hands over the rule whose drawn-cell answer the consumers read; until then `consumerCells` is the plain flood. */
  bind(rule: DungeonCellFlood): void { this.rule = rule; }
  /** What the objects' and emitters' unreached-cell rules judge a cell by: the rule's drawn-cell answer, else the plain flood. */
  readonly consumerCells = (camera: THREE.Camera): ReadonlySet<number> | null => {
    const raw = this.raw(camera);
    return this.rule ? this.rule.consumerCells(camera, raw) : raw;
  };
  beginFrame(): void { this.once.tick(); this.rule?.beginFrame(); }
}

/** Whether a cell group carries a light; valid while the group's direct child count is `n` and until frame `until`. */
interface CellParts { n: number; until: number; hasLight: boolean }
type Flagged = THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean; isLight?: boolean; };

export class DungeonCellFlood {
  /** Counters since the page loaded (acDebug.setDungeonCellFlood). `hiddenLast` / `shownLast`: the last applied frame. */
  applied = 0;
  hiddenTotal = 0;
  shownTotal = 0;
  hiddenLast = 0;
  shownLast = 0;
  /** Frames the rule would have left no cell drawn and stood down. */
  blackGuard = 0;
  /** Hidden cells that kept their group visible because they carry a light (only their drawables were hidden): the last applied frame, and since the page loaded. */
  litKeptLast = 0;
  litKeptTotal = 0;
  /** What phase 2 (the fresh subtree walk of the lit hidden cells) cost: the last frame that had lit hidden cells (0 when none), the worst such frame, the sum and the frame count (performance.now, ms). */
  hideMsLast = 0;
  hideMsMax = 0;
  hideMsTotal = 0;
  hideFrames = 0;
  private readonly parts = new WeakMap<THREE.Object3D, CellParts>();
  /** What `apply` changed, as parallel arrays reused across frames (no per-frame allocation): the object, the value it had, and `count` entries in use (a change always flips the value). */
  private readonly objs: (THREE.Object3D | null)[] = [];
  private readonly was: boolean[] = [];
  private count = 0;
  /** The lit hidden groups of this frame, waiting for `hideLitDrawables` (reused array, `litCount` in use). */
  private readonly litGroups: (THREE.Object3D | null)[] = [];
  private litCount = 0;
  private frames = 0;
  private lastReachedSet: ReadonlySet<number> | null = null;
  private lastReachedValid = false;
  /** The drawn-cell set (low 16 bits), rebuilt in place once per frame; `drawnFresh` says this frame's answer is in it, `drawnValid` that the answer exists (else consumers fall back). */
  private readonly drawnSet = new Set<number>();
  private drawnFresh = false;
  private drawnValid = false;
  /** An `apply` ran and its `restore` has not: a second `apply` is then a new frame and recomputes. */
  private inFrame = false;
  // Per-compute state read by the cell visitors (members, so the visitors are allocated once and the forEach passes allocate nothing).
  private curReached: ReadonlySet<number> | null = null;
  private curKeep = 0;
  private lastKeep = 0;
  private wanted = 0;
  private hidden = 0;
  private shown = 0;
  private lit = 0;

  constructor(private readonly d: DungeonCellFloodDeps) {}

  /** Whether `cell` (the full id; only its low 16 bits matter to the flood) was drawn by the last applied frame's flood (false when none applied): server objects follow it for cells the PVS hid. */
  lastReached(cell: number): boolean {
    if (!this.lastReachedValid || !this.lastReachedSet) return false;
    const idx = cell & 0xffff;
    if (idx < 0x100) return false; // outdoor and land cells have no env statics: no spill lookup, no loads
    if (this.lastReachedSet.has(idx)) return true;
    // A cell drawn only because its statics reach a reached cell (or the player's) draws its objects too. Looked up only for a cell the flood did not reach.
    return this.reachesBySpill(cell >>> 0, this.lastReachedSet, this.lastKeep);
  }

  /** Whether a static of cell `id` (full id) reaches into a cell in `reached` or into `keep` (the player's cell, low 16 bits; 0 = none). */
  private reachesBySpill(id: number, reached: ReadonlySet<number>, keep: number): boolean {
    const sp = this.d.spill(id);
    if (!sp) return false;
    for (let i = 0; i < sp.length; i++) if (reached.has(sp[i]) || sp[i] === keep) return true;
    return false;
  }

  private record(o: THREE.Object3D, was: boolean): void {
    this.objs[this.count] = o; this.was[this.count] = was; this.count++;
  }

  /** Whether the group holds a light: rebuilt when its direct child count changed (a furniture pool adds and removes batches there) or the entry expired. */
  private carriesLight(g: THREE.Object3D, idx: number): boolean {
    let p = this.parts.get(g);
    if (p && p.n === g.children.length && this.frames < p.until) return p.hasLight;
    const refresh = Math.max(1, this.d.refreshFrames ?? DEFAULT_REFRESH_FRAMES);
    if (!p) { p = { n: 0, until: 0, hasLight: false }; this.parts.set(g, p); }
    p.n = g.children.length;
    p.until = this.frames + refresh + (idx % 32);
    p.hasLight = false;
    const out = p;
    g.traverse((o) => { if ((o as Flagged).isLight) out.hasLight = true; });
    return p.hasLight;
  }

  private readonly addDrawn = (idx: number): void => { this.drawnSet.add(idx); };

  /** Adds a streamed cell the flood did not reach when a static of it reaches into a reached cell or the player's (retail draws an object in every cell it overlaps). */
  private readonly addSpilled = (_g: THREE.Object3D, id: number): void => {
    const idx = id & 0xffff;
    if (!this.drawnSet.has(idx) && this.reachesBySpill(id, this.curReached!, this.curKeep)) this.drawnSet.add(idx);
  };

  private readonly countWanted = (_g: THREE.Object3D, id: number): void => {
    if (this.drawnSet.has(id & 0xffff)) this.wanted++;
  };

  /** Starts a new frame: the next `drawnCells` computes again. Call where the page ticks its once-per-frame flood answer. */
  beginFrame(): void { this.drawnFresh = false; }

  /**
   * The env cells (low 16 bits) that draw this frame: the camera flood's reached cells, the player's cell, and every streamed cell whose statics reach into one of those. This is the
   * set `apply` shows cell groups by, published for the objects and emitters so their contents follow their group. Null when this rule has no answer (switch off, not in a dungeon,
   * the flood has none or an empty one): consumers then keep the plain flood (or no rule), exactly as before. Computed on first ask per frame, in place (no allocation once warm);
   * the returned set is reused: read it within the frame. One camera per frame, like OncePerFrame: the first call after `beginFrame` / `restore` decides the answer and a later call
   * with another camera in the same frame gets that answer.
   */
  drawnCells(camera: THREE.Camera): ReadonlySet<number> | null {
    if (!this.drawnFresh) this.computeDrawn(camera);
    return this.drawnValid ? this.drawnSet : null;
  }

  /** What an objects / emitters consumer judges a cell by: the drawn set when this rule has one (never fewer cells than the plain flood `raw`), else `raw`. */
  consumerCells(camera: THREE.Camera, raw: ReadonlySet<number> | null): ReadonlySet<number> | null {
    return this.drawnCells(camera) ?? raw;
  }

  private computeDrawn(camera: THREE.Camera): void {
    this.drawnFresh = true;
    this.drawnValid = false;
    this.curReached = null;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    const reached = this.d.reached(camera);
    if (!reached || reached.size === 0) return;
    this.curReached = reached;
    this.curKeep = this.d.playerCell() & 0xffff;
    this.drawnSet.clear();
    reached.forEach(this.addDrawn);
    if (this.curKeep !== 0) this.drawnSet.add(this.curKeep);
    this.d.cells().forEach(this.addSpilled);
    this.drawnValid = true;
  }

  private readonly visit = (g: THREE.Object3D, id: number): void => {
    const idx = id & 0xffff;
    if (this.drawnSet.has(idx)) {
      if (!g.visible) { this.record(g, false); g.visible = true; this.shown++; }
      return;
    }
    if (!g.visible) return;
    if (this.carriesLight(g, idx)) {
      // The lamps keep lighting what is drawn: the group stays visible and `hideLitDrawables` hides its drawables after the LODs ran.
      this.litGroups[this.litCount++] = g;
      this.lit++;
    } else {
      this.record(g, true);
      g.visible = false;
    }
    this.hidden++;
  };

  /** `apply(camera)`, then `fn` (the frame's LOD updates and the world draw), then `restore()` in a `finally`: a throw in either still puts the flags back, and propagates. */
  run(camera: THREE.Camera, fn: () => void): void {
    try { this.apply(camera); fn(); } finally { this.restore(); }
  }

  /** Sets the cell groups' visibility for this frame's draw. Call after the camera is final; pair with `restore()` (in a `finally`), or use `run`. */
  apply(camera: THREE.Camera): void {
    if (this.inFrame) this.restore(); // an unrestored earlier apply: this is a new frame
    this.revert();
    this.inFrame = true;
    this.lastReachedValid = false;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    // Taken from the published answer when an earlier consumer of this frame already computed it (the objects' decide), else computed now.
    const set = this.drawnCells(camera);
    if (!set) return;
    const reached = this.curReached!;
    this.frames++;
    const cells = this.d.cells();
    // The black-frame guard: stand down when the rule would leave nothing of what is streamed drawn.
    this.wanted = 0;
    cells.forEach(this.countWanted);
    if (this.wanted === 0) { this.blackGuard++; return; }
    this.hidden = 0; this.shown = 0; this.lit = 0;
    cells.forEach(this.visit);
    this.lastReachedSet = reached;
    this.lastKeep = this.curKeep;
    this.lastReachedValid = true;
    this.applied++;
    this.hiddenTotal += this.hidden; this.shownTotal += this.shown;
    this.hiddenLast = this.hidden; this.shownLast = this.shown;
    this.litKeptLast = this.lit; this.litKeptTotal += this.lit;
  }

  /**
   * Phase 2: hides the drawables of the lit hidden cells. Call once after the last writer of the furniture's `visible` flags (DegradeLod.updateParts, the pool LODs,
   * `updateFurnitureLod`) and before the draw. It walks each cell's current subtree, hides every drawable that is visible NOW and records it, so `restore()` writes back
   * what the LODs decided: a level the LOD hid stays hidden, a holder created this frame is hidden for the draw and visible again afterwards. A subtree hidden at its
   * root is not entered (nothing below it draws).
   */
  hideLitDrawables(): void {
    if (this.litCount === 0) { this.hideMsLast = 0; return; }
    const now = this.d.now ?? performance.now.bind(performance);
    const t0 = now();
    for (let i = 0; i < this.litCount; i++) this.hideUnder(this.litGroups[i]!);
    const ms = now() - t0;
    this.hideMsLast = ms; this.hideMsTotal += ms; this.hideFrames++;
    if (ms > this.hideMsMax) this.hideMsMax = ms;
  }

  private hideUnder(o: THREE.Object3D): void {
    const cs = o.children;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (!c.visible) continue;
      const f = c as Flagged;
      if (f.isMesh || f.isLine || f.isPoints || f.isSprite) { this.record(c, true); c.visible = false; }
      else if (!f.isLight) this.hideUnder(c);
    }
  }

  /** Puts back what `apply` and `hideLitDrawables` changed (also what a throwing draw left), and ends the frame: the next `drawnCells` computes again. Safe to call twice. */
  restore(): void {
    this.revert();
    this.inFrame = false;
    this.drawnFresh = false;
  }

  private revert(): void {
    for (let i = 0; i < this.count; i++) {
      this.objs[i]!.visible = this.was[i];
      this.objs[i] = null;
    }
    this.count = 0;
    for (let i = 0; i < this.litCount; i++) this.litGroups[i] = null;
    this.litCount = 0;
  }
}
