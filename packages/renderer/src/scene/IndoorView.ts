/**
 * BUG.bunker-terrain-over-stairs — retail's draw order for a viewer inside a
 * surface building cell.
 *
 * SmartBox::RenderNormalMode @ 00453aa0 branches on the VIEWER's (camera's)
 * cell: outdoors it draws LScape::draw; in an env cell it runs
 * PView::DrawInside(indoor_pview, viewer_cell). PView::ConstructView
 * (CEnvCell) @ 005a57b0 floods out from that cell through its portals, and
 * PView::DrawCells @ 005a4840 then draws, in this order:
 *   1. the landscape (LScape::draw: terrain, its land cells' objects and
 *      building shells, other buildings with their own interiors), seen
 *      through the outside portals the flood reached;
 *   2. Clear(4) — RenderDeviceD3D::Clear @ 0059fd30 maps 4 to
 *      D3DCLEAR_ZBUFFER: the depth buffer only;
 *   3. the flood's cells and the objects standing in them.
 * So the landscape is a backdrop and can never cover the viewer's rooms. We
 * drew everything in one depth-tested pass: in a room under the landscape
 * (the classic town portal bunkers 0x010011C0, the drudge statue pedestals
 * 0x01002A1B) the terrain at the hut floor's height covered the stair
 * opening and the room below it (2026-10-18 report: "none of the 'bunker'
 * portals are appearing").
 *
 * BUG.doorway-pvs-over-terrain (2026-11-01, Reddit: "when i step out of a
 * building, there is a narrow window where I can see through terrain, into
 * basements, and to houses below me in holt") — the flood was approximated by
 * the viewer cell's whole VisibleCells, every one drawn after the depth
 * clear. A doorway cell's PVS is its whole building (Holtburg 0xA9B4: the
 * doorway 0x145's 17 cells include the cellar 0x147-0x149 under the street;
 * the upstairs doorway 0x15E's include the ground floor 0x151-0x169), so
 * while a trailing camera crossed a doorway cell every room of the building,
 * cellar included, drew over the terrain and the building's own walls.
 * Retail floods instead (floodIndoorView): from the viewer's cell, through
 * each portal whose plane has the viewer on its open side (PView::InitCell
 * @ 005a4b70) and whose polygon survives clipping against the view so far
 * (PView::ClipPortals @ 005a5520 → PView::GetClip @ 005a4320), into the
 * cells of the viewer's PVS only (PView::add_views @ 005a5210 pushes a view
 * on each VisibleCells entry; CEnvCell::GetVisible @ 0052dc10 finds no other),
 * and DrawCells draws each reached cell only inside its clipped view
 * (CEnvCell::setup_view per view). We clip to screen rectangles (a superset
 * of retail's polygons) and draw each rectangle's cells under a scissor.
 * A PVS cell the flood does not reach draws with the landscape, depth-tested
 * against it, as an ordinary frame would.
 */
import * as THREE from 'three';
import type { SurfaceView } from '../world/buildingCells.js';
import type { Vec3Like } from '@ac/world-geom/gatePortalPoly.js';
import {
  FULL_VIEW, PORTAL_PLANE_EPSILON, cellPortalGraph as cellPortalGraphAt, floodIndoorView as floodIndoorViewAt, outsidePortalPolygons as outsidePortalPolygonsAt, portalClipRect as portalClipRectAt,
  type CellPortalData, type CellPortalView as WgCellPortalView, type ClipRect, type FloodView, type OutsidePortalCellData, type PortalGraph as WgPortalGraph,
} from '@ac/world-geom/portalFlood.js';
import { PORTAL_PUNCH_STENCIL_BIT } from '../world/PortalPunch.js';
import { AUTO_ALPHA_REF_KEY } from '../models/MaterialFactory.js';
import { fillerLightDistance } from '../effects/DatLightBudget.js';

/** Which pass a top-level scene child draws in: the landscape backdrop, the viewer's cells, or both (lights). */
export type IndoorPass = 'outside' | 'inside' | 'both';

export interface IndoorViewContext {
  /**
   * perf/indoor-shadow-skip: this frame's backdropVisible answer, kept so the sun-shadow gate (which asks before the world draw) and renderIndoorView (which asks again) pay for
   * one test between them. Written and read only by `backdropVisibleMemo`; absent until a caller with a frame serial asks.
   */
  backdropMemo?: BackdropMemo;
  /** The viewer's cell's landblock (full cell id >>> 16). */
  blockKey: number;
  /** The viewer's cell index and its VisibleCells (low 16 bits, all >= 0x100). */
  cells: ReadonlySet<number>;
  /** The player's full cell id (0 outdoors). */
  playerCellId: number;
  /** The interior cell (full id) holding an AC world point, 0 for none. */
  cellAt(acX: number, acY: number, acZ: number): number;
  /**
   * PERF.indoor-two-pass-cost — the outside portals (OtherCellId 0xFFFF) of
   * the viewer's cells, as polygons in three world coordinates
   * (outsidePortalPolygons). PView::DrawCells @ 005a4840 draws the landscape
   * only while `outside_view.view_count != 0`: PView::ClipPortals @ 005a5520
   * adds a view to outside_view only for an outside portal whose clip
   * (PView::GetClip) leaves something on screen. With none in the camera's
   * frustum (and the near plane inside the eye's cell, nearPlaneInsideCell) the backdrop pass is skipped. Undefined: always draw it (no
   * portal data yet).
   */
  outsidePortals?: readonly PortalPolygon[];
  /**
   * PERF.indoor-two-pass-cost — every point light that can hang under a
   * top-level child (DatLightBudget's DAT lights: each starts disabled and
   * only the budget enables it). The pad count then comes from these few
   * instead of a walk of the whole visible scene. Undefined: walk the scene.
   */
  forEachPointLight?: (visit: (light: THREE.Object3D) => void) => void;
  /**
   * BUG.doorway-pvs-over-terrain — the viewer's cell index (low 16 bits) and
   * the portals of every cell in `cells` (cellPortalGraph). With both, each
   * frame floods from the viewer's cell (floodIndoorView): only the cells it
   * reaches draw in the cell pass, each under its clip rectangle. Without
   * them, every cell in `cells` draws there unclipped (portal data loading).
   */
  viewerCell?: number;
  portalGraph?: PortalGraph;
  /**
   * The clip rectangle (NDC) of a cell in `cells`; a cell not listed draws
   * full-screen. Set by renderIndoorView from the flood.
   */
  cellClip?: ReadonlyMap<number, ClipRect>;
}

// The portal flood's types and maths (ClipRect, the portal graph, portalClipRect, floodIndoorView, the outside polygons) are three-free and
// live in @ac/world-geom (scene/IndoorView.ts keeps the three-camera wrappers below); everything stays importable from here.
export { FULL_VIEW };
export type { CellPortalData, ClipRect, OutsidePortalCellData };

/** One CCellPortal of a cell, placed in the world, its polygon in three vectors (the carved type with three's vertices). */
export type CellPortalView = WgCellPortalView<THREE.Vector3>;
/** Each cell's portals, by cell index (low 16 bits). */
export type PortalGraph = WgPortalGraph<THREE.Vector3>;

const threeVertex = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);

/**
 * The portals of a set of cells (full ids, one landblock), placed in the world (@ac/world-geom cellPortalGraph, which documents
 * it), with three vectors for the polygon vertices as before the carve. Null while a cell's data is not loaded.
 */
export function cellPortalGraph(cellIds: Iterable<number>, data: (cellId: number) => CellPortalData | null): Map<number, CellPortalView[]> | null {
  return cellPortalGraphAt(cellIds, data, threeVertex);
}

const gateFrustum = new THREE.Frustum();
const gateProj = new THREE.Matrix4();
const gateEye = new THREE.Vector3();

/**
 * The building-portal gates' view for this frame (applySurfaceCellVisibility):
 * the camera's position and frustum, AC world coordinates (three (X, Y, Z) =
 * AC (x, z, y)). The CAMERA alone, as retail: PView::ConstructView
 * (CBldPortal) @ 005a59a0 tests Render::FrameCurrent->viewer against the
 * portal plane, so a doorway's stab cells and its punch (PortalPunch.ts)
 * draw only from its open side for the camera.
 * BUG.doorway-pvs-over-terrain — the player was a second viewpoint: while
 * the camera trailed through a doorway with the player already out (or in),
 * the doorway's punch drew from its closed side. Its mark pass covered the
 * doorway seen from inside, so the road / blend overlays outside the door
 * skipped those pixels (the cobblestones flashed out and in at the
 * threshold), and its erase pass wrote far depth over the terrain there
 * (what lies past the hill showed through it). `out` keeps its viewpoint and
 * plane objects; its first viewpoint is set and the list cut to one.
 */
export function cameraGateView(camera: THREE.Camera, out: SurfaceView): SurfaceView {
  camera.getWorldPosition(gateEye);
  gateProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  gateFrustum.setFromProjectionMatrix(gateProj);
  const vp = out.viewpoints[0] ?? { x: 0, y: 0, z: 0 };
  vp.x = gateEye.x; vp.y = gateEye.z; vp.z = gateEye.y;
  out.viewpoints.length = 0;
  out.viewpoints.push(vp);
  for (let i = 0; i < 6; i++) {
    const p = gateFrustum.planes[i];
    const fp = out.frustum[i] ?? (out.frustum[i] = { nx: 0, ny: 0, nz: 0, d: 0 });
    fp.nx = p.normal.x; fp.ny = p.normal.z; fp.nz = p.normal.y; fp.d = p.constant;
  }
  return out;
}

/**
 * The screen rectangle a portal polygon covers inside `parent`, written to `out`; false when nothing is left
 * (@ac/world-geom portalClipRect, which documents it), through a three matrix.
 */
export function portalClipRect(verts: readonly Vec3Like[], viewProj: THREE.Matrix4, parent: ClipRect, out: ClipRect): boolean {
  return portalClipRectAt(verts, viewProj.elements, parent, out);
}

const floodViewProj = new THREE.Matrix4();
const floodEye = new THREE.Vector3();
const floodView: FloodView = { e: floodViewProj.elements, eye: { x: 0, y: 0, z: 0 } };

/**
 * PView::ConstructView (CEnvCell) @ 005a57b0 as screen rectangles from a three camera: the camera's view-projection and
 * position go to @ac/world-geom floodIndoorView, which documents the walk.
 */
export function floodIndoorView(
  viewerCell: number, graph: PortalGraph, camera: THREE.Camera, out: Map<number, ClipRect>,
): Map<number, ClipRect> {
  if (graph.has(viewerCell)) {
    floodViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    camera.getWorldPosition(floodEye);
    // three world (X, Y, Z) = AC (x, z, y).
    floodView.eye.x = floodEye.x; floodView.eye.y = floodEye.z; floodView.eye.z = floodEye.y;
  }
  return floodIndoorViewAt(viewerCell, graph, floodView, out);
}

/** A portal polygon's vertices in three world coordinates, in winding order. */
export type PortalPolygon = readonly THREE.Vector3[];

/**
 * The outside portals of a set of cells in three world coordinates (@ac/world-geom outsidePortalPolygons, which documents
 * them), as three vectors. Null when a cell's data is not loaded (the caller then draws the backdrop every frame).
 */
export function outsidePortalPolygons(
  cellIds: Iterable<number>, data: (cellId: number) => OutsidePortalCellData | null,
): PortalPolygon[] | null {
  return outsidePortalPolygonsAt(cellIds, data, threeVertex);
}

/**
 * Whether a portal polygon can be on screen: false only when every vertex
 * lies outside one of the frustum's side or far planes. A conservative
 * superset of retail's PView::GetClip @ 005a4320 (which also clips through
 * the chain of inner portal views), so the backdrop is never skipped where
 * retail draws it. The near plane is left out: a viewer standing in the
 * doorway (the portal nearer than the near distance) still sees out.
 */
export function portalPolygonInFrustum(poly: PortalPolygon, frustum: THREE.Frustum): boolean {
  // three's Frustum.planes: right, left, bottom, top, far, near.
  for (let i = 0; i < 5; i++) {
    const plane = frustum.planes[i];
    let outside = true;
    for (const v of poly) if (plane.distanceToPoint(v) >= 0) { outside = false; break; }
    if (outside) return false;
  }
  return true;
}

const viewFrustum = new THREE.Frustum();
const viewProj = new THREE.Matrix4();

/** PView::DrawCells' `outside_view.view_count != 0`: an outside portal of the viewer's cells is in the camera's view. */
export function outsideViewVisible(portals: readonly PortalPolygon[], camera: THREE.Camera): boolean {
  viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewFrustum.setFromProjectionMatrix(viewProj);
  for (const poly of portals) if (portalPolygonInFrustum(poly, viewFrustum)) return true;
  return false;
}

/**
 * How far past the near plane's rectangle (as a factor of its distance from
 * the eye) a sample point is taken: the wall the near plane cuts may be a few
 * centimetres beyond a sample, so points a little outside it are tested too.
 */
export const NEAR_PLANE_MARGIN = 1.5;
const nearSample = new THREE.Vector3();
const eyePos = new THREE.Vector3();

/**
 * Whether the near plane stays inside the camera's own cell. A camera
 * within ~0.25 m of a wall (the near rectangle is 0.1 m out and, at 90°
 * vertical FOV on a wide window, 0.2 m to each side) cuts the wall with its
 * near plane and sees past it, into the wall's thickness and whatever stands
 * behind: no outside portal is in view, yet the landscape shows there.
 * PERF.indoor-two-pass-cost regression (Yaraq grocer 0x7D64 0x113, lead's
 * Firefox check 2026-10-21): the gate skipped the backdrop and that strip
 * showed the clear colour instead of the building shell. The eye's cell is
 * found with ctx.cellAt; nine points of the near rectangle (corners, edge
 * midpoints, centre), pushed out by NEAR_PLANE_MARGIN, must lie in it.
 */
export function nearPlaneInsideCell(camera: THREE.Camera, ctx: Pick<IndoorViewContext, 'cellAt'>): boolean {
  camera.getWorldPosition(eyePos);
  // three world (X, Y, Z) = AC (x, z, y).
  const cell = ctx.cellAt(eyePos.x, eyePos.z, eyePos.y);
  if (cell === 0) return false;
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      nearSample.set(i, j, -1).unproject(camera).sub(eyePos).multiplyScalar(NEAR_PLANE_MARGIN).add(eyePos);
      if (ctx.cellAt(nearSample.x, nearSample.z, nearSample.y) !== cell) return false;
    }
  }
  return true;
}

/**
 * Whether the landscape backdrop draws this frame: retail's gate (an outside
 * portal in view, outsideViewVisible), or, in doubt, whenever the near plane
 * leaves the eye's cell (nearPlaneInsideCell). No portal data: always.
 */
export function backdropVisible(camera: THREE.Camera, ctx: IndoorViewContext): boolean {
  if (!ctx.outsidePortals) return true;
  return outsideViewVisible(ctx.outsidePortals, camera) || !nearPlaneInsideCell(camera, ctx);
}

/** One frame's backdropVisible answer and the camera pose it was computed for (backdropVisibleMemo). */
export interface BackdropMemo { serial: number; value: boolean; readonly matrix: number[] }

/**
 * `backdropVisible`, asked at most once per render() call. `serial` is the scene manager's render counter: two asks with the same serial and the same camera pose (matrixWorld, compared
 * element by element) share one answer; a new frame, or a camera that moved between the asks, recomputes. The inputs the test reads besides the camera (the outside portals, the viewer's
 * cell) are set before render() starts and do not change inside it. The sun-shadow gate asks first (before the world draw), renderIndoorView second.
 */
export function backdropVisibleMemo(camera: THREE.Camera, ctx: IndoorViewContext, serial: number): boolean {
  const e = camera.matrixWorld.elements;
  const m = ctx.backdropMemo;
  if (m !== undefined && m.serial === serial) {
    let same = true;
    for (let i = 0; i < 16; i++) if (m.matrix[i] !== e[i]) { same = false; break; }
    if (same) return m.value;
  }
  const value = backdropVisible(camera, ctx);
  if (m === undefined) ctx.backdropMemo = { serial, value, matrix: Array.from(e) };
  else { m.serial = serial; m.value = value; for (let i = 0; i < 16; i++) m.matrix[i] = e[i]; }
  return value;
}

/** Whether a full cell id is one of the viewer's cells. */
export function isViewerCell(cellId: number, ctx: IndoorViewContext): boolean {
  return cellId !== 0 && (cellId >>> 16) === ctx.blockKey && ctx.cells.has(cellId & 0xffff);
}

const ENV_CELL = /^envcell_([0-9a-f]{8})$/i;
/** Scratch for a world-space effect's anchor. */
const anchorPos = new THREE.Vector3();
/**
 * An object's origin often rests exactly on its floor (the bunker portal at z 73.6 on the 73.6
 * floor), where the containment test can fall just outside the cell; test half a metre up.
 */
const ANCHOR_LIFT = 0.5;
/** Top-level objects placed by position rather than by a known cell (effects, static scripts). */
const BY_POSITION = /^(particles_|static_script_)/;

/**
 * The pass a top-level scene child draws in while the viewer is in a
 * surface cell. Lights light both passes. A cell mesh, the player and a
 * server object draw inside when their cell is one of the viewer's (a
 * server object's cell is `userData.objCellId`, set by
 * ServerObjectManager.updateInteriorVisibility); effects by the cell their
 * position (a world-space particle system: its parent's) lies in. Everything else (terrain, roads, sky, outdoor buildings,
 * scenery, other buildings' cells) is the landscape backdrop.
 */
export function indoorPassOf(obj: THREE.Object3D, ctx: IndoorViewContext): IndoorPass {
  const cell = indoorCellOf(obj, ctx);
  if (cell === 'both') return 'both';
  return isViewerCell(cell, ctx) ? 'inside' : 'outside';
}

/**
 * The cell (full id) a top-level scene child draws with, 0 for the
 * landscape, 'both' for a light (indoorPassOf's rules).
 */
export function indoorCellOf(obj: THREE.Object3D, ctx: IndoorViewContext): number | 'both' {
  if ((obj as THREE.Light).isLight || obj.name === 'object-light-carrier') return 'both';
  const name = obj.name;
  // EnvCellRenderer.createCellAnchors tags its group; the name is the fallback.
  const envCellId = obj.userData?.envCellId as number | undefined;
  if (envCellId !== undefined) return envCellId >>> 0;
  const env = name.startsWith('envcell_') ? ENV_CELL.exec(name) : null;
  if (env) return parseInt(env[1], 16) >>> 0;
  if (name.startsWith('player_')) return ctx.playerCellId >>> 0;
  const objCellId = obj.userData?.objCellId as number | undefined;
  if (objCellId !== undefined) return objCellId >>> 0;
  // A world-space particle system's node stays at the scene origin; it draws with its parent
  // (the portal vortex of a bunker's town portal is one).
  const anchor = obj.userData?.indoorAnchor as ((out: THREE.Vector3) => THREE.Vector3 | null) | undefined;
  const p = anchor ? anchor(anchorPos) : BY_POSITION.test(name) ? obj.position : null;
  // three world (X, Y, Z) = AC (x, z, y); the point is raised off the floor it may rest on.
  if (p) return ctx.cellAt(p.x, p.z, p.y + ANCHOR_LIFT) >>> 0;
  return 0;
}

/** The renderer calls an indoor-view frame needs (SceneManager's WebGLRenderer). */
export interface IndoorViewRenderer {
  autoClear: boolean;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  clearDepth(): void;
  /** three.js frame counters: held across both passes so draws / triangles count the whole frame (WorldReporter). */
  info?: { autoReset: boolean; reset(): void };
  /** BUG.doorway-pvs-over-terrain — the scissor that holds a flooded cell to its clip rectangle (CSS pixels, origin bottom left). */
  getSize?(target: THREE.Vector2): THREE.Vector2;
  setScissor?(x: number, y: number, width: number, height: number): void;
  setScissorTest?(on: boolean): void;
  getScissorTest?(): boolean;
  /**
   * BUG.cell-floor-terrain-fight - the cell pass draws with every pixel's punch bit set (no doorway clip):
   * the stencil clear value it uses, and the depth + stencil clear after the backdrop.
   */
  clear?(color?: boolean, depth?: boolean, stencil?: boolean): void;
  state?: { buffers: { stencil: { setClear(stencil: number): void } } };
}

/** At most this many scissored cell renders a frame (each is a render() call); further rectangles merge into the last. */
export const MAX_CELL_CLIP_GROUPS = 8;

/** userData tag of the zero-intensity lights that keep both passes' point-light count equal. */
export const INDOOR_VIEW_PAD_KEY = 'indoorViewPad';

/** Each scene's pad lights (top-level, hidden between frames), grown on demand. */
const padPools = new WeakMap<THREE.Scene, THREE.PointLight[]>();

function padLights(scene: THREE.Scene, want: number): THREE.PointLight[] {
  let pool = padPools.get(scene);
  if (!pool) { pool = []; padPools.set(scene, pool); }
  while (pool.length < want) {
    // Zero intensity adds exactly 0 to every lit sum (DatLightBudget's fillers rely on the same).
    const pad = new THREE.PointLight(0x000000, 0, fillerLightDistance(), 1);
    pad.name = 'indoor-view-pad';
    // datLight + datLightFiller: DatLightBudget neither pools it nor counts it as an external light.
    pad.userData.datLight = true;
    pad.userData.datLightFiller = true;
    pad.userData[INDOOR_VIEW_PAD_KEY] = true;
    pad.visible = false;
    scene.add(pad);
    pool.push(pad);
  }
  return pool;
}

/** The point lights three.js collects from a subtree (projectObject: a visible chain, the light on the camera's layers). */
function countPointLights(obj: THREE.Object3D, layers: THREE.Layers): number {
  if (!obj.visible) return 0;
  let n = (obj as THREE.PointLight).isPointLight && obj.layers.test(layers) ? 1 : 0;
  const kids = obj.children;
  for (let i = 0; i < kids.length; i++) n += countPointLights(kids[i], layers);
  return n;
}

/**
 * Draw one frame in PView::DrawCells order: the landscape backdrop, a
 * depth-only clear, then the viewer's cells and what stands in them. Each
 * pass hides the other pass's top-level children; every child's own
 * visibility is restored afterwards.
 *
 * BUG.indoor-backdrop-doors-and-cost (2026-10-21) — two three.js rules the
 * first version missed:
 *  - A THREE.Color scene.background makes WebGLBackground.render clear
 *    colour, depth and stencil on EVERY render() call, autoClear or not
 *    (its `forceClear`). The cell pass wiped the backdrop: a doorway showed
 *    the sky colour as a flat arch (pale by day, navy at night), with no
 *    door and no outdoors. The cell pass now runs with no background, so
 *    Clear(4) stays the depth-only clear retail does.
 *  - Hiding a subtree hides the DAT pool lights under it (a cell's sconces,
 *    a lamp post's lantern), so the two passes saw different point-light
 *    counts: three bumped its lights state twice a frame and re-resolved
 *    every lit material's program in each pass, compiling a new variant for
 *    each new count (the "hitchy/loading lag as you move" indoors, about 2x
 *    the outdoor frame in Firefox). Each pass now shows zero-intensity pad
 *    lights for the ones it hides, so both passes see the single-pass count:
 *    the outdoor program variants (DatLightBudget's constant total).
 *
 * PERF.indoor-two-pass-cost (2026-10-21) — the second render() repeated
 * three's whole-scene work: scene.updateMatrixWorld (every unfrozen node:
 * animated server objects, effects) ran in both passes, and the pad count
 * walked every visible node. Measured on a town-sized scene
 * (tools/bench-indoor-view.ts, 18.7k objects, interleaved medians): 4.9 ms
 * ordinary frame, 6.9 ms indoor frame; updateMatrixWorld is 1.4 ms of a
 * render and the light walk 0.5 ms. After: 5.0 ms with an outside portal in
 * view, 1.6 ms with none.
 * Now the world matrices update once per frame (both passes draw the same
 * frame), the pad count comes from the DAT light list
 * (`ctx.forEachPointLight`), and, as PView::DrawCells does, the backdrop
 * pass runs only while an outside portal of the viewer's cells is in view
 * (`ctx.outsidePortals`); otherwise the frame is the cell pass alone, with
 * the scene's own colour clear.
 */
export function renderIndoorView(
  renderer: IndoorViewRenderer, scene: THREE.Scene, camera: THREE.Camera, viewCtx: IndoorViewContext,
  /** The scene manager's render counter: lets the backdrop test reuse the answer the sun-shadow gate already computed this frame (backdropVisibleMemo). Absent: always computed here. */
  frameSerial?: number,
): void {
  // One world-matrix update for the frame (three's render() would run it per pass); the flood reads the camera's.
  const matrixAuto = scene.matrixWorldAutoUpdate;
  const cameraAuto = camera.matrixWorldAutoUpdate;
  if (matrixAuto) scene.updateMatrixWorld();
  if (camera.parent === null && cameraAuto) camera.updateMatrixWorld();
  const ctx = floodedContext(viewCtx, camera);
  const kids = scene.children;
  const n = kids.length;
  const shown = shownScratch;
  const pass = passScratch;
  shown.length = n;
  pass.length = n;
  // Cell pass groups: 0 is the full view; each other is one scissor rectangle (pixels).
  const groups = groupScratch;
  groups.length = 1;
  groupCells.clear();
  const size = renderer.getSize && renderer.setScissor && renderer.setScissorTest && ctx.cellClip
    ? renderer.getSize(sizeScratch) : null;
  const groupOf = (cellId: number): number => {
    const idx = cellId & 0xffff;
    let g = groupCells.get(idx);
    if (g === undefined) { g = clipGroup(ctx.cellClip?.get(idx), size, groups); groupCells.set(idx, g); }
    return g;
  };
  const passOfCell = (cell: number | 'both'): number => {
    if (cell === 'both') return PASS_BOTH;
    return isViewerCell(cell, ctx) ? groupOf(cell) : PASS_OUTSIDE;
  };
  const passOf = (obj: THREE.Object3D): number => passOfCell(indoorCellOf(obj, ctx));
  const lightsIn = lightsScratch;
  let outsideLights = 0;
  const walk = !ctx.forEachPointLight;
  for (let i = 0; i < n; i++) {
    shown[i] = kids[i].visible;
    const cell = shown[i] ? indoorCellOf(kids[i], ctx) : 0;
    pass[i] = shown[i] ? passOfCell(cell) : PASS_OUTSIDE;
  }
  lightsIn.length = groups.length;
  lightsIn.fill(0);
  for (let i = 0; i < n; i++) {
    if (!walk || !shown[i] || pass[i] === PASS_BOTH) continue;
    const lights = countPointLights(kids[i], camera.layers);
    if (pass[i] >= 0) lightsIn[pass[i]] += lights; else outsideLights += lights;
  }
  if (ctx.forEachPointLight) {
    ctx.forEachPointLight((light) => {
      const top = drawnTopLevel(light, scene, camera.layers);
      if (!top) return;
      const p = passOf(top);
      if (p >= 0) lightsIn[p] = (lightsIn[p] ?? 0) + 1; else if (p === PASS_OUTSIDE) outsideLights++;
    });
  }
  // A light under a cell first met here may have opened a group with no top-level child yet: it still draws.
  for (let g = lightsIn.length; g < groups.length; g++) lightsIn[g] = 0;
  let insideLights = 0;
  for (let g = 0; g < groups.length; g++) insideLights += lightsIn[g];
  // Every pass shows pads for what it hides, so each sees the ordinary frame's point-light count.
  const total = insideLights + outsideLights;
  const backdrop = frameSerial === undefined ? backdropVisible(camera, ctx) : backdropVisibleMemo(camera, ctx, frameSerial);
  let padsWanted = 0;
  if (backdrop) padsWanted = insideLights;
  for (let g = 0; g < groups.length; g++) padsWanted = Math.max(padsWanted, total - lightsIn[g]);
  // New pads append after the snapshot (index >= n), hidden; showPads alone drives them.
  const pads = padLights(scene, padsWanted);
  const padDistance = fillerLightDistance();
  const showPads = (count: number) => { for (let i = 0; i < pads.length; i++) { pads[i].visible = i < count; if (pads[i].distance !== padDistance) pads[i].distance = padDistance; } };
  const autoClear = renderer.autoClear;
  const background = scene.background;
  const info = renderer.info;
  const infoAutoReset = info?.autoReset ?? false;
  const scissorWas = renderer.getScissorTest?.() ?? false;
  let scissored = false;
  let stencilClearSet = false;
  try {
    scene.matrixWorldAutoUpdate = false;
    camera.matrixWorldAutoUpdate = false;
    if (info && infoAutoReset && (backdrop || groups.length > 1)) { info.reset(); info.autoReset = false; }
    // BUG.cell-floor-terrain-fight - the viewer's own cells draw whole here, as DrawInside draws them,
    // so the cell pass starts with the punch bit set on every pixel: its clear (Clear(4) after the backdrop,
    // or the first cell render's own auto clear when there is no backdrop) clears the stencil to that bit.
    const stencilClip = !!(renderer.state && renderer.clear);
    if (backdrop) {
      for (let i = 0; i < n; i++) kids[i].visible = shown[i] && pass[i] < 0;
      showPads(insideLights);
      renderer.render(scene, camera);
      renderer.autoClear = false;
      if (stencilClip) {
        renderer.state!.buffers.stencil.setClear(PORTAL_PUNCH_STENCIL_BIT);
        stencilClearSet = true;
        renderer.clear!(false, true, true);
      } else {
        renderer.clearDepth();
      }
      scene.background = null;
    } else if (stencilClip) {
      renderer.state!.buffers.stencil.setClear(PORTAL_PUNCH_STENCIL_BIT);
      stencilClearSet = true;
      // A caller that clears the frame itself (autoClear off) did so at the old value: clear the stencil here.
      if (!renderer.autoClear) renderer.clear!(false, false, true);
    }
    for (let g = 0; g < groups.length; g++) {
      for (let i = 0; i < n; i++) kids[i].visible = shown[i] && (pass[i] === g || pass[i] === PASS_BOTH);
      showPads(total - lightsIn[g]);
      const r = groups[g];
      if (r) { renderer.setScissor!(r.x, r.y, r.w, r.h); renderer.setScissorTest!(true); scissored = true; }
      renderer.render(scene, camera);
      if (r) renderer.setScissorTest!(false);
      // Later groups add to this frame: no clear, and no background (a Color background always clears).
      renderer.autoClear = false;
      scene.background = null;
    }
  } finally {
    scene.matrixWorldAutoUpdate = matrixAuto;
    camera.matrixWorldAutoUpdate = cameraAuto;
    if (info) info.autoReset = infoAutoReset;
    scene.background = background;
    renderer.autoClear = autoClear;
    if (stencilClearSet) renderer.state!.buffers.stencil.setClear(0);
    if (scissored && size) { renderer.setScissor!(0, 0, size.x, size.y); renderer.setScissorTest!(scissorWas); }
    for (let i = 0; i < n; i++) kids[i].visible = shown[i];
    showPads(0);
  }
}

/** Pass values besides a cell pass group index: the landscape backdrop, and a light (both passes). */
export const PASS_OUTSIDE = -1;
export const PASS_BOTH = -2;

/** A cell pass group's scissor in CSS pixels (origin bottom left); null = the full view. */
export interface PixelRect { x: number; y: number; w: number; h: number }

/**
 * The group a clip rectangle draws in: 0 (no scissor) for a full view or no
 * scissor support; else the group with the same pixel rectangle, a new one,
 * or, past MAX_CELL_CLIP_GROUPS, the last grown to cover it.
 */
function clipGroup(rect: ClipRect | undefined, size: THREE.Vector2 | null, groups: (PixelRect | null)[]): number {
  if (!rect || !size) return 0;
  const w = size.x, h = size.y;
  // A pixel of margin each side: the rectangle bounds the portal, never cuts it.
  const x0 = Math.max(0, Math.floor(((rect.x0 + 1) / 2) * w) - 1);
  const y0 = Math.max(0, Math.floor(((rect.y0 + 1) / 2) * h) - 1);
  const x1 = Math.min(w, Math.ceil(((rect.x1 + 1) / 2) * w) + 1);
  const y1 = Math.min(h, Math.ceil(((rect.y1 + 1) / 2) * h) + 1);
  if (x0 <= 0 && y0 <= 0 && x1 >= w && y1 >= h) return 0;
  for (let g = 1; g < groups.length; g++) {
    const r = groups[g]!;
    if (r.x === x0 && r.y === y0 && r.w === x1 - x0 && r.h === y1 - y0) return g;
  }
  if (groups.length < MAX_CELL_CLIP_GROUPS) {
    groups.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    return groups.length - 1;
  }
  const last = groups[groups.length - 1]!;
  const lx1 = Math.max(last.x + last.w, x1), ly1 = Math.max(last.y + last.h, y1);
  last.x = Math.min(last.x, x0);
  last.y = Math.min(last.y, y0);
  last.w = lx1 - last.x;
  last.h = ly1 - last.y;
  return groups.length - 1;
}

/**
 * The frame's context: with portal data, the viewer's cells are the ones
 * the flood reaches this frame, each with its clip rectangle
 * (floodIndoorView); otherwise the context as given.
 */
function floodedContext(ctx: IndoorViewContext, camera: THREE.Camera): IndoorViewContext {
  if (!floodIndoorClips(ctx, camera, floodClips)) return ctx;
  floodCells.clear();
  for (const c of floodClips.keys()) floodCells.add(c);
  return { ...ctx, cells: floodCells, cellClip: floodClips };
}

/**
 * The portal flood of a view context from the camera, into `out` (keyed by cell index, low 16 bits): the very call renderIndoorView's frame context makes.
 * Returns `out`, or null when the context has no portal data (or the viewer's cell is not in the graph), leaving `out` untouched. The acgl2 host's cell feed
 * calls it with its own map to read the CURRENT frame's clip rectangles before the world draw. The camera's matrices must be final.
 */
export function floodIndoorClips(ctx: Pick<IndoorViewContext, 'portalGraph' | 'viewerCell'> | null, camera: THREE.Camera, out: Map<number, ClipRect>): Map<number, ClipRect> | null {
  if (!ctx || !ctx.portalGraph || ctx.viewerCell === undefined || !ctx.portalGraph.has(ctx.viewerCell)) return null;
  return floodIndoorView(ctx.viewerCell, ctx.portalGraph, camera, out);
}

/** Per-frame scratch (renderIndoorView is not re-entrant). */
const shownScratch: boolean[] = [];
const passScratch: number[] = [];
const groupScratch: (PixelRect | null)[] = [null];
const groupCells = new Map<number, number>();
const lightsScratch: number[] = [];
const sizeScratch = new THREE.Vector2();
const floodClips = new Map<number, ClipRect>();
const floodCells = new Set<number>();

/**
 * The top-level child a point light draws under, when three would collect
 * it in an ordinary frame (the light and every ancestor visible, the light
 * on the camera's layers); null for a light that is itself top-level (it
 * lights both passes), hidden, or no longer in the scene.
 */
function drawnTopLevel(light: THREE.Object3D, scene: THREE.Scene, layers: THREE.Layers): THREE.Object3D | null {
  if (!(light as THREE.PointLight).isPointLight || !light.visible || !light.layers.test(layers)) return null;
  let node = light;
  for (let p = light.parent; p; node = p, p = p.parent) {
    if (p === scene) return node === light ? null : node;
    if (!p.visible) return null;
  }
  return null;
}
