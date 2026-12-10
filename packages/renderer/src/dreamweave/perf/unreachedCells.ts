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
 * Cost: the portal graph of a camera cell's PVS is built once per camera cell (cached, bounded); the flood re-runs only when the camera cell or the view
 * matrix changed since the last frame.
 */
import * as THREE from 'three';
import { floodIndoorView, cellPortalGraph, type CellPortalData, type ClipRect, type PortalGraph } from '../../scene/IndoorView.js';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default: on (measured at the Drift hub wall pose, perf/indoor-unreached-hide). `?unreachedobjects=0` turns it off on every build. */
export const UNREACHED_OBJECTS_DREAMWEAVE_DEFAULT = true;
const unreachedPage: () => boolean = pagePerfSwitch('unreachedobjects', UNREACHED_OBJECTS_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setUnreachedObjectsOverride(on: boolean | null): void { override = on; }
export function unreachedObjectsOverride(): boolean | null { return override; }
export function unreachedObjectsOn(): boolean { return override ?? unreachedPage(); }

/** Graphs kept per camera cell; a dungeon walk touches a few dozen cells, and a graph is a few KB of vertices. */
export const GRAPH_CACHE_MAX = 64;

export interface UnreachedDeps {
  /** The env cell (full id) the camera stands in, or 0 when it is in none (or not in a dungeon). */
  cameraCell: (camera: THREE.Camera) => number;
  /** The viewer cell's PVS: the low 16 bits of every other cell it can see; null when the cell is not loaded. */
  visibleCells: (cellId: number) => readonly number[] | null;
  /** A cell's collision / portal data (EnvCellRenderer.getCellCollisionData); null while it is not loaded. */
  cellData: (cellId: number) => CellPortalData | null;
}

export class UnreachedFlood {
  private readonly graphs = new Map<number, PortalGraph>();
  private readonly rects = new Map<number, ClipRect>();
  private reached: Set<number> = new Set();
  private readonly proj = new THREE.Matrix4();
  private readonly lastView = new Float64Array(16);
  private lastCell = -1;
  private lastValid = false;
  /** Flood runs and graph builds since construction (tests, diagnostics). */
  floods = 0;
  graphBuilds = 0;

  constructor(private readonly deps: UnreachedDeps) {}

  /** The cells (low 16 bits) the flood from the camera's cell reaches, or null (see the file header). */
  reachedCells(camera: THREE.Camera): ReadonlySet<number> | null {
    if (!unreachedObjectsOn()) return null;
    const cell = this.deps.cameraCell(camera) >>> 0;
    if ((cell & 0xffff) < 0x100) return null;
    const graph = this.graphFor(cell);
    if (!graph) return null;
    camera.updateMatrixWorld();
    this.proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const e = this.proj.elements;
    let same = this.lastValid && cell === this.lastCell;
    for (let i = 0; same && i < 16; i++) if (this.lastView[i] !== e[i]) same = false;
    if (same) return this.reached;
    floodIndoorView(cell & 0xffff, graph, camera, this.rects);
    this.floods++;
    const out = new Set<number>();
    for (const c of this.rects.keys()) out.add(c);
    this.reached = out;
    for (let i = 0; i < 16; i++) this.lastView[i] = e[i];
    this.lastCell = cell;
    this.lastValid = true;
    return out;
  }

  /** The portal graph of `cell`'s PVS, cached per camera cell; null while any cell's data is not loaded (never cached). */
  private graphFor(cell: number): PortalGraph | null {
    const hit = this.graphs.get(cell);
    if (hit) return hit;
    const vis = this.deps.visibleCells(cell);
    if (!vis) return null;
    const prefix = cell & 0xffff0000;
    const ids = [cell & 0xffff, ...vis.filter((c) => c !== (cell & 0xffff))].map((c) => (prefix | c) >>> 0);
    const g = cellPortalGraph(ids, this.deps.cellData);
    if (!g) return null;
    this.graphBuilds++;
    if (this.graphs.size >= GRAPH_CACHE_MAX) this.graphs.clear();
    this.graphs.set(cell, g);
    return g;
  }

  /** Forget everything (a dungeon unload / a teleport to another landblock). */
  reset(): void { this.graphs.clear(); this.lastValid = false; this.reached = new Set(); }
}
