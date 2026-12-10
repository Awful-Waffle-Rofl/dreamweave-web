/**
 * DreamWeave perf (perf/dungeon-cell-flood, `?dungeoncellflood=`, default on in DreamWeave): the dungeon draws every streamed env cell group in the PLAYER cell's
 * PVS (DungeonRenderer.applyPortalVisibility) and, when the player's cell lookup fails, every streamed cell. Retail walks the portals from the CAMERA's cell
 * (PView::DrawInside @ 005a5860 -> ConstructView) and PView::DrawCells @ 005a4840 draws only the cells that walk reached, with their objects. The cells behind a
 * wall or around a corner are submitted, matrix-walked and depth-tested away every frame; and a camera that stands in a neighbouring cell (the third-person boom)
 * can see rooms the player's PVS lacks.
 *
 * This module is the draw-time rule. Each frame, once the camera is final and before the cell furniture's LOD update, `apply(camera)` sets every streamed cell
 * group's `visible` to "the camera cell's portal flood reached it, or it is the player's own cell" (dreamweave/perf/unreachedCells.ts answers the flood), and
 * `restore()` puts back what it changed right after the world draw (DungeonRenderer.applyPortalVisibility also rewrites every flag at the top of each frame, so a
 * missed restore heals itself). A cell the flood reached but the PVS had hidden is shown for the frame, so the camera's neighbour cells draw.
 *
 * Lights: a cell's DAT point lights are children of its stab objects, and three.js collects only the lights under visible ancestors. The light pool
 * (DatLightBudget) is retail's `visible_cell_table` list, which this rule does not change, and a lamp in a cell the camera cannot see still lights the
 * surfaces that are drawn (measured at the Drift hub: hiding such a cell's whole group dimmed the walls beside it by up to 100 of 255). So a cell that
 * carries a light is not hidden as a group: its group stays visible and only its drawables (meshes, lines, points, sprites) are hidden, the lights stay.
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
}

/** The drawables of a cell group and whether it carries a light, cached per group while its direct child count is unchanged. */
interface CellParts { n: number; hasLight: boolean; drawables: THREE.Object3D[] }
type Flagged = THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean; isLight?: boolean };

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
  private readonly touched: { g: THREE.Object3D; was: boolean }[] = [];
  private lastReachedSet: ReadonlySet<number> | null = null;
  private lastReachedValid = false;

  constructor(private readonly d: DungeonCellFloodDeps) {}

  /** The group's drawables and whether it holds a light, recomputed when its direct child count changed (a furniture pool adds and removes batches there). */
  private partsOf(g: THREE.Object3D): CellParts {
    let p = this.parts.get(g);
    if (p && p.n === g.children.length) return p;
    p = { n: g.children.length, hasLight: false, drawables: [] };
    g.traverse((o) => {
      const f = o as Flagged;
      if (f.isLight) p!.hasLight = true;
      else if (f.isMesh || f.isLine || f.isPoints || f.isSprite) p!.drawables.push(o);
    });
    this.parts.set(g, p);
    return p;
  }

  /** Whether `cell` (low 16 bits) was drawn by the last applied frame's flood (false when none applied): server objects follow it for cells the PVS hid. */
  lastReached(cell: number): boolean { return this.lastReachedValid && !!this.lastReachedSet && this.lastReachedSet.has(cell & 0xffff); }

  /** Sets the cell groups' visibility for this frame's draw. Call after the camera is final; pair with `restore()`. */
  apply(camera: THREE.Camera): void {
    this.restore();
    this.lastReachedValid = false;
    if (!dungeonCellFloodOn() || !this.d.active()) return;
    const reached = this.d.reached(camera);
    if (!reached || reached.size === 0) return;
    const keep = this.d.playerCell() & 0xffff;
    const cells = this.d.cells();
    // The black-frame guard: stand down when the rule would leave nothing of what is streamed drawn.
    let wanted = 0;
    for (const id of cells.keys()) { const idx = id & 0xffff; if (reached.has(idx) || idx === keep) wanted++; }
    if (wanted === 0) { this.blackGuard++; return; }
    let hidden = 0, shown = 0, lit = 0;
    for (const [id, g] of cells) {
      const idx = id & 0xffff;
      const want = reached.has(idx) || idx === keep;
      if (want) {
        if (!g.visible) { this.touched.push({ g, was: false }); g.visible = true; shown++; }
        continue;
      }
      if (!g.visible) continue;
      const parts = this.partsOf(g);
      if (parts.hasLight) {
        // The lamps keep lighting what is drawn: only the drawables go.
        for (const d of parts.drawables) if (d.visible) { this.touched.push({ g: d, was: true }); d.visible = false; }
        lit++;
      } else {
        this.touched.push({ g, was: true });
        g.visible = false;
      }
      hidden++;
    }
    this.lastReachedSet = reached;
    this.lastReachedValid = true;
    this.applied++;
    this.hiddenTotal += hidden; this.shownTotal += shown;
    this.hiddenLast = hidden; this.shownLast = shown;
    this.litKeptLast = lit; this.litKeptTotal += lit;
  }

  /** Puts back every flag `apply` changed (also what a draw that threw left). */
  restore(): void {
    for (let i = this.touched.length - 1; i >= 0; i--) this.touched[i].g.visible = this.touched[i].was;
    this.touched.length = 0;
  }
}
