/**
 * DreamWeave perf (perf/indoor-unreached-hide, `?unreachedobjects=`, default on in DreamWeave): the dungeon draw shows every server object whose env cell
 * is in the viewer cell's PVS (DungeonRenderer.applyPortalVisibility + ServerObjectManager.updateInteriorVisibility), so a room full of NPCs behind a wall
 * is submitted, matrix-walked and depth-tested away every frame. Retail draws a cell's contents only when the cell is REACHED through portals that are on
 * screen (PView::ConstructView (CEnvCell) @ 005a57b0), which is what scene/IndoorView.ts floodIndoorView already answers for surface-building interiors.
 *
 * This module answers it for a dungeon: the cells the flood from the CAMERA's cell reaches (retail's viewer is the camera, not the player: the third-person
 * boom can stand in another cell). dreamweave/perf/offscreenObjects.ts consumes the set (`floodCells`) and suppresses a root standing in an unreached env cell
 * for the draw only, with its existing exemptions and wake-up; nothing else changes (animation, hooks, sounds, nameplates, radar, selection read state, not
 * the draw hide; `mesh.visible` stays true).
 *
 * Safe by construction: any missing input answers null, which means "judge by the frustum alone" (the old behaviour): outdoors, the camera outside every
 * cell, a cell's data not loaded yet, the switch off.
 *
 * Cost: the portal graph of a camera cell's PVS is built once per camera cell (cached, bounded, oldest dropped first); the flood re-runs only when the camera
 * cell or the view matrix changed since the last frame, into one reused Set. A cell whose data is not loaded is not retried every frame (RETRY_FRAMES).
 * The first visit of a camera cell parses its whole PVS on the frame thread: `buildMs` / `maxBuildMs` / `portalVerts` count it (acDebug.setUnreachedObjects).
 */
import { cellPortalGraph, type CellPortalData, type ClipRect, type PortalGraph } from '@ac/world-geom/portalFlood.js';
import { floodIndoorClips, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default: on (measured at the Drift hub wall pose, perf/indoor-unreached-hide). `?unreachedobjects=0` turns it off on every build. */
export const UNREACHED_OBJECTS_DREAMWEAVE_DEFAULT = true;
const unreachedPage: () => boolean = pagePerfSwitch('unreachedobjects', UNREACHED_OBJECTS_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setUnreachedObjectsOverride(on: boolean | null): void { override = on; }
export function unreachedObjectsOverride(): boolean | null { return override; }
export function unreachedObjectsOn(): boolean { return override ?? unreachedPage(); }

/**
 * Graphs kept per camera cell (a dungeon walk touches a few dozen cells); the oldest is dropped first. A graph holds one plain vertex object per portal vertex of every PVS cell, so it is
 * tens of KB to a few hundred KB, not a few KB: measured live (acDebug.setUnreachedObjects) a first visit to the Drift hub builds a graph of 183 PVS cells and 1760 portal vertices
 * in 0.8 ms, a first visit to a small dungeon one of 44 cells and 712 vertices in 1.0 ms (at an estimated 50-60 B per vertex object that is about 100 KB and 40 KB).
 */
export const GRAPH_CACHE_MAX = 64;
/** Frames a camera cell whose graph could not be built (a PVS cell's data is not loaded) waits before the next attempt. */
export const RETRY_FRAMES = 30;
/** Frames the camera cell is held at the last resolved one when the camera stands in no cell (the boom ended in a wall's thickness), before the old rule takes over. */
export const HOLD_CAMERA_CELL_FRAMES = 30;

/** The env cell an object stands in, as the flood knows it (low 16 bits): ServerObjectManager.updateInteriorVisibility stamps `objCellId` on the root every frame. */
export function envCellOf(root: { userData: Record<string, unknown> }): number {
  return ((root.userData.objCellId as number | undefined) ?? 0) & 0xffff;
}

export interface DungeonCameraDeps {
  inDungeon: () => boolean;
  /** DungeonCollision.findCellContaining: the cell holding the point (its axis order: AC x, three z, three y), 0 when none. */
  findCell: (a: number, b: number, c: number, landblockId: number) => number;
  landblockId: () => number;
}

/**
 * The camera's env cell for the flood: the cell holding the camera (retail's viewer is the camera, the boom can stand in another cell than the player), 0 outside
 * a dungeon. A camera in no cell (the boom ended in a wall's thickness) keeps the last resolved cell for HOLD_CAMERA_CELL_FRAMES calls instead of flipping the
 * whole frame to the old rule and waking every suppressed root (the surface path holds its viewer cell the same way). Leaving the dungeon or changing
 * landblock forgets it.
 */
export function createDungeonCameraCell(d: DungeonCameraDeps): ((camera: CellCamera) => number) & { reset: () => void } {
  let last = 0, lastLb = -1, misses = 0;
  const cell = (camera: CellCamera): number => {
    if (!d.inDungeon()) { last = 0; lastLb = -1; misses = 0; return 0; }
    const lb = d.landblockId();
    // `landblockId` is the page's live cell id (it changes on every player cell change), so only its landblock half (high 16 bits) decides when the hold is forgotten;
    // the full id still goes to findCell as the preferred-cell hint. A teleport inside the landblock is not seen by that test: the page calls `reset()` there.
    const block = lb >>> 16;
    if (block !== lastLb) { last = 0; lastLb = block; misses = 0; }
    // The eye in three world coordinates is `cameraPos`; findCell takes (AC x, three z, three y).
    const found = d.findCell(camera.cameraPos[0], camera.cameraPos[2], camera.cameraPos[1], lb) >>> 0;
    if (found !== 0) { last = found; misses = 0; return found; }
    if (last !== 0 && ++misses <= HOLD_CAMERA_CELL_FRAMES) return last;
    return 0;
  };
  /** Forgets the held cell (a teleport inside the same landblock: the cell held from before is not this place's, a lookup that misses must not flood from it). */
  cell.reset = (): void => { last = 0; misses = 0; };
  return cell;
}

export interface UnreachedDeps {
  /** The env cell (full id) the camera stands in, or 0 when it is in none (or not in a dungeon). */
  cameraCell: (camera: CellCamera) => number;
  /** The viewer cell's PVS: the low 16 bits of every other cell it can see; null when the cell is not loaded. */
  visibleCells: (cellId: number) => readonly number[] | null;
  /** A cell's collision / portal data (EnvCellRenderer.getCellCollisionData); null while it is not loaded. */
  cellData: (cellId: number) => CellPortalData | null;
  /** Whether the flood runs at all this frame; default `unreachedObjectsOn` (the objects switch). The page passes "objects or dungeon cells on": two consumers share one flood. */
  enabled?: () => boolean;
}

export class UnreachedFlood {
  private readonly graphs = new Map<number, PortalGraph>();
  private readonly rects = new Map<number, ClipRect>();
  /** The reached cells, refilled in place by each flood run (valid until the next `reachedCells` call: the one consumer reads it within the frame). */
  private readonly reached = new Set<number>();
  /** Camera cell to the frame before which it is not rebuilt (its graph could not be built). */
  private readonly retryAt = new Map<number, number>();
  private frame = 0;
  private lastPrefix = -1;
  private readonly lastView = new Float64Array(16);
  private readonly lastProj = new Float32Array(16);
  /** The flood's input record (the viewer's cell and the graph), reused: `floodIndoorClips` reads these two fields. */
  private readonly floodRec: { viewerCell: number; portalGraph: PortalGraph | null } = { viewerCell: 0, portalGraph: null };
  private lastCell = -1;
  private lastValid = false;
  /** Flood runs and graph builds since construction (tests, diagnostics). */
  floods = 0;
  graphBuilds = 0;
  /** Graph build cost: total and worst single build in ms, and the PVS cells / portal vertices of the last build. */
  buildMs = 0;
  maxBuildMs = 0;
  lastPvsCells = 0;
  portalVerts = 0;

  private readonly addReached = (_r: ClipRect, c: number): void => { this.reached.add(c); };

  constructor(private readonly deps: UnreachedDeps) {}

  /** The cells (low 16 bits) the flood from the camera's cell reaches, or null (see the file header). */
  reachedCells(camera: CellCamera): ReadonlySet<number> | null {
    if (!(this.deps.enabled ?? unreachedObjectsOn)()) return null;
    this.frame++;
    const cell = this.deps.cameraCell(camera) >>> 0;
    if ((cell & 0xffff) < 0x100) {
      // Outside every cell (left the dungeon, or the camera cell's hold ran out): free what the last dungeon built.
      if (cell === 0 && (this.graphs.size > 0 || this.retryAt.size > 0)) this.reset();
      return null;
    }
    // Another landblock is another dungeon: its cells share no graph with the old one.
    const prefix = cell >>> 16;
    if (prefix !== this.lastPrefix) { if (this.lastPrefix !== -1) this.reset(); this.lastPrefix = prefix; }
    const graph = this.graphFor(cell);
    if (!graph) return null;
    const view = camera.view, proj = camera.proj;
    let same = this.lastValid && cell === this.lastCell;
    for (let i = 0; same && i < 16; i++) if (this.lastView[i] !== view[i] || this.lastProj[i] !== proj[i]) same = false;
    if (same) return this.reached;
    this.floodRec.viewerCell = cell & 0xffff;
    this.floodRec.portalGraph = graph;
    if (!floodIndoorClips(this.floodRec, camera, this.rects)) return null;
    this.floods++;
    this.reached.clear();
    this.rects.forEach(this.addReached);
    for (let i = 0; i < 16; i++) { this.lastView[i] = view[i]; this.lastProj[i] = proj[i]; }
    this.lastCell = cell;
    this.lastValid = true;
    return this.reached;
  }

  /** The portal graph of `cell`'s PVS, cached per camera cell; null while any cell's data is not loaded (never cached, retried after RETRY_FRAMES). */
  private graphFor(cell: number): PortalGraph | null {
    const hit = this.graphs.get(cell);
    if (hit) return hit;
    const wait = this.retryAt.get(cell);
    if (wait !== undefined && this.frame < wait) return null;
    const t0 = performance.now();
    const g = this.build(cell);
    if (!g) {
      if (this.retryAt.size >= GRAPH_CACHE_MAX) this.retryAt.clear();
      this.retryAt.set(cell, this.frame + RETRY_FRAMES);
      return null;
    }
    this.retryAt.delete(cell);
    const ms = performance.now() - t0;
    this.graphBuilds++;
    this.buildMs += ms;
    if (ms > this.maxBuildMs) this.maxBuildMs = ms;
    this.lastPvsCells = g.size;
    let verts = 0;
    for (const portals of g.values()) for (const p of portals) verts += p.verts.length;
    this.portalVerts = verts;
    if (this.graphs.size >= GRAPH_CACHE_MAX) this.graphs.delete(this.graphs.keys().next().value as number);
    this.graphs.set(cell, g);
    return g;
  }

  private build(cell: number): PortalGraph | null {
    const vis = this.deps.visibleCells(cell);
    if (!vis) return null;
    const prefix = cell & 0xffff0000;
    const ids = [cell & 0xffff, ...vis.filter((c) => c !== (cell & 0xffff))].map((c) => (prefix | c) >>> 0);
    return cellPortalGraph(ids, this.deps.cellData);
  }

  /** Forget everything (called when the camera leaves the dungeon or enters another landblock). */
  reset(): void { this.graphs.clear(); this.retryAt.clear(); this.lastValid = false; this.lastCell = -1; this.reached.clear(); }
}
