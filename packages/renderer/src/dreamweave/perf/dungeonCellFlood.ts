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
 * record can meet the next frame's DungeonRenderer.applyPortalVisibility (a visible flag is a boolean: a restore that skipped flags "written since" could not tell a stale
 * value from a fresh one, so the guarantee is the finally, not a check). A cell the flood reached but the PVS had hidden is shown for the frame, so the camera's neighbour cells draw.
 *
 * Lights: a cell's DAT point lights are children of its stab objects, and three.js collects only the lights under visible ancestors. The light pool
 * (DatLightBudget) is retail's `visible_cell_table` list, which this rule does not change, and a lamp in a cell the camera cannot see still lights the
 * surfaces that are drawn (measured at the Drift hub: hiding such a cell's whole group dimmed the walls beside it by up to 100 of 255). So a cell that
 * carries a light is not hidden as a group: its group stays visible and only its drawables (meshes, lines, points, sprites) are hidden, the lights stay. The furniture LOD
 * update may re-show an instanced batch of such a cell after `apply()`, so the page calls `reassert()` once after it. The drawable list is cached per group and rebuilt
 * when the group's direct child count changes, and at the latest every `refreshFrames` frames (a producer that adds a drawable or a light deeper than the group's direct
 * children, which no code does today, is then picked up within that many frames).
 *
 * Safe by construction: it changes nothing without a dungeon, with the switch off, without a flood answer (any missing input: the camera cell unknown for longer
 * than its hold, a cell's data not loaded), with an empty answer, or when applying it would leave no streamed cell drawn (a black frame is never the outcome).
 * Server objects keep their own rule (offscreenObjects + the same flood); `lastReached` lets them follow a cell this module showed (one frame late).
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
  /** Frames after which a group's cached drawable list is rebuilt even when its direct child count is unchanged; default DEFAULT_REFRESH_FRAMES. */
  refreshFrames?: number;
}

/** Default for `refreshFrames` (about 2 s at 60 fps): the safety net of the drawable-list cache. Rebuilds are staggered by cell index so they do not land on one frame. */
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

/** The drawables of a cell group and whether it carries a light; valid while the group's direct child count is `n` and until frame `until`. */
interface CellParts { n: number; until: number; hasLight: boolean; drawables: THREE.Object3D[] }
type Flagged = THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean; isLight?: boolean; isInstancedMesh?: boolean; count?: number };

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
  private readonly parts = new WeakMap<THREE.Object3D, CellParts>();
  /** What `apply` changed, as parallel arrays reused across frames (no per-frame allocation): the object, the value it had, and `count` entries in use (a change always flips the value). */
  private readonly objs: (THREE.Object3D | null)[] = [];
  private readonly was: boolean[] = [];
  private count = 0;
  private frames = 0;
  private lastReachedSet: ReadonlySet<number> | null = null;
  private lastReachedValid = false;
  // Per-apply state read by the cell visitors (members, so the visitors are allocated once and the forEach passes allocate nothing).
  private curReached: ReadonlySet<number> | null = null;
  private curKeep = 0;
  private wanted = 0;
  private hidden = 0;
  private shown = 0;
  private lit = 0;

  constructor(private readonly d: DungeonCellFloodDeps) {}

  /** Whether `cell` (low 16 bits) was drawn by the last applied frame's flood (false when none applied): server objects follow it for cells the PVS hid. */
  lastReached(cell: number): boolean { return this.lastReachedValid && !!this.lastReachedSet && this.lastReachedSet.has(cell & 0xffff); }

  private record(o: THREE.Object3D, was: boolean): void {
    this.objs[this.count] = o; this.was[this.count] = was; this.count++;
  }

  /** The group's drawables and whether it holds a light: rebuilt when its direct child count changed (a furniture pool adds and removes batches there) or the entry expired. */
  private partsOf(g: THREE.Object3D, idx: number): CellParts {
    let p = this.parts.get(g);
    if (p && p.n === g.children.length && this.frames < p.until) return p;
    const refresh = Math.max(1, this.d.refreshFrames ?? DEFAULT_REFRESH_FRAMES);
    if (!p) { p = { n: 0, until: 0, hasLight: false, drawables: [] }; this.parts.set(g, p); }
    p.n = g.children.length;
    p.until = this.frames + refresh + (idx % 32);
    p.hasLight = false;
    p.drawables.length = 0;
    const out = p;
    g.traverse((o) => {
      const f = o as Flagged;
      if (f.isLight) out.hasLight = true;
      else if (f.isMesh || f.isLine || f.isPoints || f.isSprite) out.drawables.push(o);
    });
    return p;
  }

  private readonly countWanted = (_g: THREE.Object3D, id: number): void => {
    const idx = id & 0xffff;
    if (this.curReached!.has(idx) || idx === this.curKeep) this.wanted++;
  };

  private readonly visit = (g: THREE.Object3D, id: number): void => {
    const idx = id & 0xffff;
    if (this.curReached!.has(idx) || idx === this.curKeep) {
      if (!g.visible) { this.record(g, false); g.visible = true; this.shown++; }
      return;
    }
    if (!g.visible) return;
    const parts = this.partsOf(g, idx);
    if (parts.hasLight) {
      // The lamps keep lighting what is drawn: only the drawables go.
      const ds = parts.drawables;
      for (let i = 0; i < ds.length; i++) { const d = ds[i]; if (d.visible) { this.record(d, true); d.visible = false; } }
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
    this.restore();
    this.lastReachedValid = false;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    const reached = this.d.reached(camera);
    if (!reached || reached.size === 0) return;
    this.frames++;
    this.curReached = reached;
    this.curKeep = this.d.playerCell() & 0xffff;
    const cells = this.d.cells();
    // The black-frame guard: stand down when the rule would leave nothing of what is streamed drawn.
    this.wanted = 0;
    cells.forEach(this.countWanted);
    if (this.wanted === 0) { this.blackGuard++; this.curReached = null; return; }
    this.hidden = 0; this.shown = 0; this.lit = 0;
    cells.forEach(this.visit);
    this.curReached = null;
    this.lastReachedSet = reached;
    this.lastReachedValid = true;
    this.applied++;
    this.hiddenTotal += this.hidden; this.shownTotal += this.shown;
    this.hiddenLast = this.hidden; this.shownLast = this.shown;
    this.litKeptLast = this.lit; this.litKeptTotal += this.lit;
  }

  /**
   * Hides again what a writer inside the window re-showed: the cell furniture's LOD update publishes an instanced batch's visibility (`count > 0`) after `apply`, and a
   * lamp cell's group stays visible, so a batch `apply` hid could be drawn again. Call once after that update and before the draw.
   */
  reassert(): void {
    for (let i = 0; i < this.count; i++) {
      if (!this.was[i]) continue; // an entry apply SHOWED stays as the LOD left it
      const o = this.objs[i]!;
      if (o.visible) o.visible = false;
    }
  }

  /** Puts back what `apply` changed (also what a throwing draw left), except an empty instanced batch the pool hid on purpose. Safe to call twice. */
  restore(): void {
    for (let i = 0; i < this.count; i++) {
      const o = this.objs[i]!;
      const was = this.was[i];
      this.objs[i] = null;
      const f = o as Flagged;
      if (was && f.isInstancedMesh && f.count === 0) continue; // an empty batch the pool hid on purpose stays hidden (no empty draw call)
      o.visible = was;
    }
    this.count = 0;
  }
}
