/**
 * DreamWeave perf (interior draws, design: docs/superpowers/specs/2026-12-03-doorway-rect-cull-design.md):
 * skip the draw of a building cell's WALL meshes (its `cellGeometry` meshes: floor, walls, ceiling) when they
 * cannot write a single pixel this frame.
 *
 * Why no pixel changes. An outdoor-seen building cell whose doorway gate has a complete punch is held to the
 * punched pixels (world/buildingCells.ts SurfaceCellClip -> world/PortalPunch.ts setCellStencilClip): its wall
 * materials carry an Equal stencil test on PORTAL_PUNCH_STENCIL_BIT and write no stencil. Outside the indoor
 * view every world draw starts from a stencil cleared to 0 (three's autoClear), and the only draw that sets
 * that bit is a punch's mark pass. So such a wall writes colour, depth or stencil ONLY on a pixel some visible
 * punch's triangles cover. The bit is SHARED by every punch, so the test is against the union of every visible
 * punch's screen rectangle, not the cell's own doorway, and includes punches whose gate is incomplete (they
 * still mark the bit). A wall mesh is hidden only when:
 *   - every material of it carries that stencil clip (read from the material itself, the state GL receives)
 *     and none can write stencil (writesStencil: a wall that could would change what every later draw tests,
 *     the terrain overlays' NotEqual test included, so it is kept);
 *   - all 8 corners of its world bounding box are in front of the camera (clip w > BOX_MIN_W), so the box's
 *     screen rectangle bounds its projection;
 *   - that rectangle misses every punch rectangle widened by DOORWAY_CULL_MARGIN_NDC (raster snapping,
 *     float32 against float64, MSAA sample positions).
 * Punch rectangles are cut at the eye (w >= PUNCH_MIN_W) and never at the screen sides or the near plane, and a
 * zero-area rectangle (a doorway seen edge-on) is kept: both only grow the union. A visible punch whose
 * geometry cannot be read disables the cull for the frame. When unsure, keep the wall.
 *
 * Not valid on indoor-view frames (IndoorView.ts clears the stencil to the punch bit: every wall passes), with
 * the doorway clip off, or without a stencil buffer (the stencil test then always passes): the caller passes
 * `enabled` false there and every hidden mesh is restored. The furniture in a cell is never touched (it is not
 * clipped). Hidden state persists between frames (a pixel A/B calls SceneManager.render directly); each update
 * re-decides every mesh and restores the ones no longer culled.
 *
 * Furniture (dreamweave/world/furnitureClip.ts): a furniture mesh whose next draw is held to the punch bit (its
 * cell clipped, the furniture clip on) is culled by the same rule, from its world bounding sphere's box (the
 * instance pools keep an InstancedMesh's sphere over its instances current; its matrices are brought up to date
 * first, as animated stabs move). Two differences from the walls: the hide lasts ONE draw (`afterRender` restores it,
 * because the instance pools and the degrade levels own furniture visibility and write it between frames), and a mesh
 * that casts a sun shadow is handled by the caster rule below.
 *
 * Server objects (dreamweave/world/objectClip.ts): a part of an object held to the punch (it stands in a clipped
 * cell, the object clip on) is culled the same way as furniture, for one draw, from its own sphere; skinned parts are
 * kept. Only parts are hidden, never the object's root, whose `visible` the light
 * carrier reads (effects/ObjectLights.ts:104-106) and ServerObjectManager.applyVisibility owns.
 *
 * Doorway flood (dreamweave/world/doorwayFlood.ts, `?doorwayflood=`, acDebug.setDoorwayFlood; off by default). The union above
 * tests every wall, furniture mesh and object part against EVERY open punch, so a room the retail portal walk would never
 * reach still goes down the draw list whenever it overlaps ANY doorway on screen. With the flood on, each open gate with a
 * complete punch is walked from its doorway through its own cells (retail PView::DrawPortal -> ConstructView), and a wall is
 * tested against its own room's rectangles only, a furniture mesh or object part against its own room's plus those of the
 * rooms sharing a cell portal with it (an object can straddle two), an object part against every room its gate reaches. A cell the flood has no answer for (the block's cell
 * data is not loaded, or its gate has no outside opening facing the camera) is tested against the union, as before. Every
 * flood rectangle is inside its gate's punch rectangle, so the flood only culls more, never less; the first-draw guard, the
 * one-draw hides, the caster list and the release on indoor frames are unchanged, and `floodCulled` counts what the flood
 * hid that the union kept. `dry` computes the same decisions and hides nothing: each mesh the flood WOULD hide is tagged
 * userData.dwWouldCull (cleared after the draw), which tools/visibility-census.ts --fail-on-false-cull reads as its oracle.
 *
 * Casters (`cullCasters`, `?cullcasters=0` and acDebug.setCullCasters(false) restore the old rule). The sun shadow
 * pass reads `visible`, so a furniture mesh or object part with `castShadow` used to be kept whenever the pass could
 * draw (gfx/shadows/live.ts; `castShadow` alone lingers after shadows leave the effects, so it is not the test). Every
 * clipped part carries castShadow, so that kept most of the doorway-held parts (about 300 of 580 object draws at the
 * town view). With the rule on, a caster is culled like any other part and listed in `cullHiddenCasters`: the pass
 * (gfx/shadows/pass.ts drawMaps) shows the list for its cascades and hides it again, so the shadows are unchanged and
 * only the world draw loses the draw. That is correct only inside one window, main.ts's per-frame order: this
 * update, then sceneManager.render() (the caster pass runs inside it, ahead of the world draw), then afterRender
 * (which empties the list). A caller that renders the pass outside that window sees an empty list and draws nothing
 * extra; one that hides a caster for a draw without listing it drops its shadow. The list is emptied in `afterRender`
 * only: `release` and `releaseAfterFailure` both end in it, as does the start of every `update`.
 */
import * as THREE from 'three';
import { PORTAL_PUNCH_STENCIL_BIT } from '../../world/PortalPunch.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { furnitureClipped, objectClipCellOf, objectPartClipped } from './furnitureClip.js';
import { objectClipRoots } from './objectClip.js';
import { cullHiddenCasters, sunShadowsLive } from '../gfx/shadows/live.js';
import type { CellPortalData } from '../../scene/IndoorView.js';
import { DoorwayFlood, floodViewOf, rectMeetsAny, roomRectsFor, type FloodEye, type FloodGateInput, type FloodRect } from './doorwayFlood.js';

/** Widening of each punch rectangle, NDC units (0.02 = 1% of the half-width: about 16 px at 1568 wide). */
export const DOORWAY_CULL_MARGIN_NDC = 0.02;
/** Clip w a punch polygon is cut at (the GPU cuts at the near plane, farther out: this only grows the rect). */
const PUNCH_MIN_W = 1e-5;
/** A wall box corner at or under this clip w is at or behind the eye: the wall is kept. */
const BOX_MIN_W = 1e-4;
/** userData key: the update epoch that hid this mesh. */
const CULLED_KEY = 'dwDoorwayCullEpoch';
/** userData key on every mesh the cull hides (tools/probe-doorway-cull-ab.ts locates through it). */
export const DOORWAY_CULLED_KEY = CULLED_KEY;

/** The DreamWeave edition's default: on. `?doorwaycull=0` is the kill switch. */
export const DOORWAY_CULL_DREAMWEAVE_DEFAULT = true;
/** `?doorwaycull=`: the doorway-rectangle cull of clipped building-cell walls (off in the upstream edition). */
export const doorwayCullOn: () => boolean = pagePerfSwitch('doorwaycull', DOORWAY_CULL_DREAMWEAVE_DEFAULT);

/** The DreamWeave edition's default: on (perf-lab candidate doorway-cull-casters). `?cullcasters=0` restores the keep-casters rule. */
export const CULL_CASTERS_DREAMWEAVE_DEFAULT = true;
/** `?cullcasters=`: cull clipped furniture and object parts that cast a sun shadow, the shadow pass drawing them from `cullHiddenCasters`. */
export const cullCastersOn: () => boolean = pagePerfSwitch('cullcasters', CULL_CASTERS_DREAMWEAVE_DEFAULT);

/** Whether casters are culled: the page switch (`?cullcasters=`) and the acDebug.setCullCasters toggle must both be on. */
export function cullCastersInput(pageSwitch: boolean, debugOn: boolean): boolean {
  return pageSwitch && debugOn;
}

/**
 * acDebug.setCullCasters(on?) as a decision: no argument reports only (the toggle is unchanged and nothing is re-applied);
 * a value sets the toggle and asks for the cull to be re-applied at once (a pixel A/B calls sceneManager.render directly).
 */
export function cullCastersToggle(current: boolean, on: boolean | undefined): { next: boolean; reapply: boolean } {
  return on === undefined ? { next: current, reapply: false } : { next: !!on, reapply: true };
}

/** The DreamWeave edition's default: OFF until the live checks pass (perf-lab candidate doorway-flood). `?doorwayflood=1` turns it on where URL overrides are honoured. */
export const DOORWAY_FLOOD_DREAMWEAVE_DEFAULT = false;
/** `?doorwayflood=`: test each room against the rectangles of the retail portal walk through its own doorway (dreamweave/world/doorwayFlood.ts). */
export const doorwayFloodOn: () => boolean = pagePerfSwitch('doorwayflood', DOORWAY_FLOOD_DREAMWEAVE_DEFAULT);
/** `?doorwayflooddry=1`: with the flood on, compute and tag (userData.dwWouldCull) but hide nothing: the census's dry-run oracle (tools/visibility-census.ts --fail-on-false-cull --param doorwayflood=1 --param doorwayflooddry=1). Off by default. */
export const doorwayFloodDryOn: () => boolean = pagePerfSwitch('doorwayflooddry', false);
/** userData key a dry-run flood sets on every mesh it would hide (tools/visibility-census.ts reads it). */
export const DOORWAY_WOULD_CULL_KEY = 'dwWouldCull';
/**
 * Also set (with DOORWAY_WOULD_CULL_KEY) on a dry-run tag whose mesh casts a sun shadow: the real cull would hide it for the
 * world draw and LIST it in `cullHiddenCasters`, so the shadow pass still draws it. The census reads this to ignore shadow-pass
 * samples of those meshes (a main-pass sample is still a false cull); dry mode cannot list them without hiding them.
 */
export const DOORWAY_WOULD_CULL_CASTER_KEPT_KEY = 'dwWouldCullCasterKept';

export type DoorwayFloodMode = 'off' | 'on' | 'dry';

/**
 * The flood's mode from what main.ts reads: acDebug.setDoorwayFlood's override wins when set (null follows the page switch, so a perf
 * tool can turn the flood on in a session that was not opened with `?doorwayflood=1`), and `dry` only changes an ON flood.
 */
export function doorwayFloodMode(pageSwitch: boolean, debugOverride: boolean | null, dry: boolean): DoorwayFloodMode {
  const on = debugOverride ?? pageSwitch;
  return !on ? 'off' : dry ? 'dry' : 'on';
}

/** What main.ts hands the cull for the flood each frame. */
export interface DoorwayFloodInputs {
  /** doorwayFloodOn() (the page switch). */
  pageSwitch: boolean;
  /** The acDebug.setDoorwayFlood override: null follows the page switch. */
  debugOverride: boolean | null;
  /** acDebug.setDoorwayFlood(on, true): compute and tag, hide nothing. */
  dry: boolean;
  /** EnvCellRenderer.getCellCollisionData; null when the renderer is not up (the flood is off then). */
  cellData: ((cellId: number) => CellPortalData | null) | null;
  /** LandblockObjectStreamer.surfaceCellGeneration: the cached graphs are rebuilt when it changes. */
  generation: number;
}

/** The flood switched off with no cell data: what a caller that does not run the flood passes. */
export const DOORWAY_FLOOD_OFF: DoorwayFloodInputs = Object.freeze({ pageSwitch: false, debugOverride: null, dry: false, cellData: null, generation: 0 });

/** A doorway gate as the cull reads it (world/buildingCells.ts BuildingGate: the punch is PortalPunch's group). */
export interface DoorwayCullGate {
  punch?: { visible: boolean } | null;
  /** The gate's stab cells (interior cell indices): what the flood walks. Absent: the gate has no flood. */
  cells?: readonly number[];
  /** The punch covers every doorway polygon of the gate: only such a gate seeds a flood. */
  punchComplete?: boolean;
}
/** One registered block (buildingCells.ts SurfaceCellBlock): its cell groups and doorway gates. */
export interface DoorwayCullBlock { meshes: ReadonlyMap<number, THREE.Object3D>; gates?: readonly DoorwayCullGate[] }

/** The conditions under which a frame may cull (main.ts computes them; all must hold). */
export interface DoorwayCullConditions {
  /** doorwayCullOn() and the acDebug toggle. */
  switchOn: boolean;
  /** The doorway clip is on (main.ts surfaceCellClipEnabled). */
  clipEnabled: boolean;
  /** The landscape (and so every punch) draws (LandblockObjectStreamer.landscapeVisible). */
  landscapeVisible: boolean;
  /** This frame draws the indoor view (SceneManager.indoorView !== null). */
  indoorView: boolean;
  /** The drawing buffer has a stencil buffer. */
  stencil: boolean;
}

/** What main.ts reads each frame for the conditions (doorwayCullConditions assembles them; tested on its own). */
export interface DoorwayCullInputs {
  /** doorwayCullOn() (the page switch). */
  pageSwitch: boolean;
  /** The acDebug.setDoorwayRectCull A/B toggle. */
  debugOn: boolean;
  /** main.ts surfaceCellClipEnabled. */
  clipEnabled: boolean;
  /** LandblockObjectStreamer.landscapeVisible. */
  landscapeVisible: boolean;
  /** SceneManager.indoorView: non-null on a frame that draws the indoor view. */
  indoorView: unknown;
  /** SceneManager.renderer. */
  renderer: Parameters<typeof rendererHasStencil>[0];
}

/**
 * What main.ts's applyDoorwayRectCull hands runDoorwayRectCull: the conditions' inputs plus the caster rule's two switches. Both are required, so a caller
 * that drops one is a type error (tsc is the only gate on main.ts's call: the hygiene ratchet bans a test that reads main.ts).
 */
export interface RunDoorwayCullInputs extends DoorwayCullInputs {
  /** cullCastersOn() (the page switch). */
  cullCastersPage: boolean;
  /** The acDebug.setCullCasters toggle. */
  cullCastersDebug: boolean;
  /** The doorway flood's switches (dreamweave/world/doorwayFlood.ts). */
  flood: DoorwayFloodInputs;
}

/** The conditions main.ts's applyDoorwayRectCull passes to doorwayCullEnabled, from what it reads. */
export function doorwayCullConditions(i: DoorwayCullInputs): DoorwayCullConditions {
  return {
    switchOn: i.pageSwitch && i.debugOn,
    clipEnabled: i.clipEnabled,
    landscapeVisible: i.landscapeVisible,
    indoorView: i.indoorView !== null && i.indoorView !== undefined,
    stencil: rendererHasStencil(i.renderer),
  };
}

export function doorwayCullEnabled(c: DoorwayCullConditions): boolean {
  return c.switchOn && c.clipEnabled && c.landscapeVisible && !c.indoorView && c.stencil;
}

const stencilChecked = new WeakMap<object, boolean>();
/** Whether the renderer's context has a stencil buffer (cached per renderer; false when it cannot be read). */
export function rendererHasStencil(renderer: { getContext(): { getContextAttributes(): { stencil?: boolean } | null } } | null | undefined): boolean {
  if (!renderer) return false;
  const known = stencilChecked.get(renderer);
  if (known !== undefined) return known;
  let has = false;
  try { has = renderer.getContext().getContextAttributes()?.stencil === true; } catch { has = false; }
  // Only a positive answer is cached: a lost context answers null, and the next frame asks again.
  if (has) stencilChecked.set(renderer, true);
  return has;
}

/**
 * Whether every material of the mesh draws only where PORTAL_PUNCH_STENCIL_BIT is set (Equal test, ref and mask hold
 * the bit). A RELEASED cell (setCellStencilClip(cell, false)) keeps the Equal func, ref and mask on its materials and
 * only clears stencilWrite, which turns three's stencil test off: the stencilWrite check is what keeps such a wall
 * (it draws everywhere) from being culled.
 */
export function wallMeshClipped(mesh: THREE.Mesh): boolean {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (mats.length === 0) return false;
  for (const m of mats) {
    if (!m || !m.stencilWrite || m.stencilFunc !== THREE.EqualStencilFunc) return false;
    if ((m.stencilFuncMask & PORTAL_PUNCH_STENCIL_BIT) === 0 || (m.stencilRef & PORTAL_PUNCH_STENCIL_BIT) === 0) return false;
    if (writesStencil(m)) return false;
  }
  return true;
}

/**
 * Whether a draw in this material can change the stencil buffer: a nonzero write mask with any op other than Keep.
 * A wall that can is never culled, because removing its draw would change the stencil every later draw tests
 * (setCellStencilClip walls never can: write mask 0).
 */
export function writesStencil(m: THREE.Material): boolean {
  if (!m.stencilWrite || (m.stencilWriteMask & 0xff) === 0) return false;
  return m.stencilFail !== THREE.KeepStencilOp || m.stencilZFail !== THREE.KeepStencilOp || m.stencilZPass !== THREE.KeepStencilOp;
}

/** A screen rectangle in NDC. */
export interface NdcRect { x0: number; y0: number; x1: number; y1: number }

export interface DoorwayCullStats {
  /** Visible punches read this update. */
  punches: number;
  /** Punch triangle rectangles in the union. */
  rects: number;
  /** Wall meshes of drawn cells that are stencil-clipped. */
  clippedMeshes: number;
  /** Clipped wall meshes kept because a box corner is at or behind the eye. */
  keptBehind: number;
  /** Clipped wall meshes kept because their box rectangle meets the widened union. */
  keptOverlap: number;
  /** Clipped wall meshes, furniture and object parts kept because three has not drawn them yet (their first draw uploads them). */
  keptFirstDraw: number;
  /** Wall meshes hidden by this update. */
  culled: number;
  /** True when the update culled nothing because a visible punch could not be read. */
  unreadablePunch: boolean;
  /** Clipped furniture meshes considered, and those hidden for this draw. */
  furnitureClipped: number;
  furnitureCulled: number;
  /** Clipped server-object parts considered, and those hidden for this draw. */
  objectPartsClipped: number;
  objectPartsCulled: number;
  /** The flood: meshes (walls, furniture, object parts) it hid that the union of every punch kept. In a dry run, the ones it WOULD hide (tagged, drawn). */
  floodCulled: number;
  /** The flood's gates walked, those that fell back to the union, and the rooms it reached. */
  floodGates: number;
  floodFallbackGates: number;
  floodRooms: number;
  /** The flood ran in dry mode this update. */
  floodDry: boolean;
}

const punchTriCache = new WeakMap<object, Float64Array | null>();
const boxCache = new WeakMap<object, Float64Array>();
const tmpV = new THREE.Vector3();
const tmpBox = new THREE.Box3();

/**
 * A punch group's triangles in world space (x, y, z per vertex, 9 per triangle), from its first mesh with a
 * position attribute (the mark and erase passes share one geometry). Null when none can be read. Cached: a punch
 * is built once in world coordinates and never moves.
 */
export function punchWorldTriangles(punch: object): Float64Array | null {
  if (punchTriCache.has(punch)) return punchTriCache.get(punch)!;
  let out: Float64Array | null = null;
  const children = (punch as Partial<THREE.Object3D>).children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const mesh = child as THREE.Mesh;
      const pos = mesh.isMesh ? mesh.geometry?.getAttribute?.('position') : undefined;
      if (!pos || pos.count < 3) continue;
      const index = mesh.geometry.index;
      const n = index ? index.count : pos.count;
      const triCount = Math.floor(n / 3);
      if (triCount === 0) continue;
      mesh.updateWorldMatrix(true, false);
      out = new Float64Array(triCount * 9);
      for (let i = 0; i < triCount * 3; i++) {
        const vi = index ? index.getX(i) : i;
        tmpV.fromBufferAttribute(pos, vi).applyMatrix4(mesh.matrixWorld);
        out[i * 3] = tmpV.x; out[i * 3 + 1] = tmpV.y; out[i * 3 + 2] = tmpV.z;
      }
      break;
    }
  }
  punchTriCache.set(punch, out);
  return out;
}

/** A wall mesh's world bounding-box corners (8 x (x, y, z)), cached: cell structure is frozen once placed (EnvCellRenderer). */
function wallBoxCorners(mesh: THREE.Mesh): Float64Array | null {
  let c = boxCache.get(mesh);
  if (c) return c;
  const geom = mesh.geometry;
  if (!geom) return null;
  if (!geom.boundingBox) geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb || bb.isEmpty()) return null;
  tmpBox.copy(bb);
  c = new Float64Array(24);
  for (let i = 0; i < 8; i++) {
    tmpV.set(i & 1 ? tmpBox.max.x : tmpBox.min.x, i & 2 ? tmpBox.max.y : tmpBox.min.y, i & 4 ? tmpBox.max.z : tmpBox.min.z)
      .applyMatrix4(mesh.matrixWorld);
    c[i * 3] = tmpV.x; c[i * 3 + 1] = tmpV.y; c[i * 3 + 2] = tmpV.z;
  }
  boxCache.set(mesh, c);
  return c;
}

// Sutherland-Hodgman scratch for one triangle cut at w >= PUNCH_MIN_W (at most 4 vertices out).
const triIn = new Float64Array(12);
const triOut = new Float64Array(12);

/**
 * The NDC bounding rectangle of a world triangle's part in front of the eye (w >= PUNCH_MIN_W), into `out`.
 * False only when no part is in front. Zero-area results are kept (a doorway seen edge-on: the GPU's float32
 * edge functions may still cover a sample on it).
 */
export function triangleNdcRect(e: ArrayLike<number>, tris: ArrayLike<number>, t: number, out: NdcRect): boolean {
  for (let k = 0; k < 3; k++) {
    const x = tris[t + k * 3], y = tris[t + k * 3 + 1], z = tris[t + k * 3 + 2];
    triIn[k * 4] = e[0] * x + e[4] * y + e[8] * z + e[12];
    triIn[k * 4 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    triIn[k * 4 + 3] = e[3] * x + e[7] * y + e[11] * z + e[15];
  }
  let n = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const ax = triIn[i * 4], ay = triIn[i * 4 + 1], aw = triIn[i * 4 + 3];
    const bx = triIn[j * 4], by = triIn[j * 4 + 1], bw = triIn[j * 4 + 3];
    const da = aw - PUNCH_MIN_W, db = bw - PUNCH_MIN_W;
    if (da >= 0) { triOut[n * 4] = ax; triOut[n * 4 + 1] = ay; triOut[n * 4 + 3] = aw; n++; }
    if ((da >= 0) !== (db >= 0)) {
      const s = da / (da - db);
      triOut[n * 4] = ax + (bx - ax) * s; triOut[n * 4 + 1] = ay + (by - ay) * s; triOut[n * 4 + 3] = aw + (bw - aw) * s; n++;
    }
  }
  if (n === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = triOut[i * 4 + 3];
    const x = triOut[i * 4] / w, y = triOut[i * 4 + 1] / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

/**
 * The NDC rectangle of 8 world corners into `out`; false when any corner is at or behind the eye (then the
 * projection of the box is not bounded by the corners' and the caller keeps the mesh).
 */
export function boxNdcRect(e: ArrayLike<number>, corners: ArrayLike<number>, out: NdcRect): boolean {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = corners[i * 3], y = corners[i * 3 + 1], z = corners[i * 3 + 2];
    const w = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (!(w > BOX_MIN_W)) return false;
    const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
    const ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    if (nx < x0) x0 = nx;
    if (nx > x1) x1 = nx;
    if (ny < y0) y0 = ny;
    if (ny > y1) y1 = ny;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

const sphereCorners = new Float64Array(24);
const tmpSphere = new THREE.Sphere();

/**
 * The NDC rectangle of a furniture mesh's world bounding sphere (its axis box's 8 corners) into `out`, from its
 * matrices brought up to date now; false (keep it) when it has no sphere or a corner is at or behind the eye.
 */
export function furnitureNdcRect(mesh: THREE.Mesh, e: ArrayLike<number>, out: NdcRect): boolean {
  const inst = mesh as THREE.InstancedMesh;
  let sphere: THREE.Sphere | null;
  if (inst.isInstancedMesh) {
    if (inst.boundingSphere === null) inst.computeBoundingSphere();
    sphere = inst.boundingSphere;
  } else {
    const g = mesh.geometry;
    if (!g) return false;
    if (g.boundingSphere === null) g.computeBoundingSphere();
    sphere = g.boundingSphere;
  }
  if (!sphere || sphere.radius < 0 || !Number.isFinite(sphere.radius)) return false;
  mesh.updateWorldMatrix(true, false);
  tmpSphere.copy(sphere).applyMatrix4(mesh.matrixWorld);
  const { x, y, z } = tmpSphere.center;
  const r = tmpSphere.radius;
  for (let i = 0; i < 8; i++) {
    sphereCorners[i * 3] = i & 1 ? x + r : x - r;
    sphereCorners[i * 3 + 1] = i & 2 ? y + r : y - r;
    sphereCorners[i * 3 + 2] = i & 4 ? z + r : z - r;
  }
  return boxNdcRect(e, sphereCorners, out);
}

/** Whether `r` meets any rectangle of the union widened by `margin` on every side. */
export function rectMeetsUnion(r: NdcRect, union: readonly NdcRect[], count: number, margin: number): boolean {
  for (let i = 0; i < count; i++) {
    const u = union[i];
    if (r.x1 >= u.x0 - margin && r.x0 <= u.x1 + margin && r.y1 >= u.y0 - margin && r.y0 <= u.y1 + margin) return true;
  }
  return false;
}

/** The cull: one per world (it owns the hidden meshes it restores). */
/** Meshes three has drawn at least once (marked by a per-mesh onAfterRender hook). */
const drawnOnce = new WeakSet<THREE.Object3D>();
const drawHooked = new WeakSet<THREE.Object3D>();
function markDrawn(this: THREE.Object3D): void { drawnOnce.add(this); }

/**
 * Whether three has drawn the mesh at least once; hooks it on the first ask. A wall is never culled before its first
 * draw: RendererWarmup's play-time geometry upload is a scissored render, which skips an invisible mesh
 * (warmAddedDuringPlay -> renderer.render), so a wall culled before any draw would upload on its first show instead
 * (a hitch, never a pixel). The first draw (the warm's or the world's) uploads it; the cull may hide it after that.
 */
export function wallDrawnOnce(mesh: THREE.Object3D): boolean {
  if (drawnOnce.has(mesh)) return true;
  if (!drawHooked.has(mesh)) {
    drawHooked.add(mesh);
    const own = Object.prototype.hasOwnProperty.call(mesh, 'onAfterRender') ? mesh.onAfterRender : null;
    mesh.onAfterRender = own
      ? function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onAfterRender']>) { drawnOnce.add(this); own.apply(this, a); }
      : (markDrawn as THREE.Object3D['onAfterRender']);
  }
  return false;
}

/** Record a mesh as drawn (what its first real draw does through the hook); for fixtures that never render. */
export function markWallDrawn(mesh: THREE.Object3D): void { drawnOnce.add(mesh); }

export class DoorwayRectCull {
  readonly stats: DoorwayCullStats = { punches: 0, rects: 0, clippedMeshes: 0, keptBehind: 0, keptOverlap: 0, keptFirstDraw: 0, culled: 0, unreadablePunch: false, furnitureClipped: 0, furnitureCulled: 0, objectPartsClipped: 0, objectPartsCulled: 0, floodCulled: 0, floodGates: 0, floodFallbackGates: 0, floodRooms: 0, floodDry: false };
  /** Widening of each punch rectangle (NDC); a test may set it to probe the margin. */
  margin = DOORWAY_CULL_MARGIN_NDC;
  /**
   * Cull clipped casters and list them for the shadow pass (see the header). main.ts sets it each frame to
   * cullCastersOn() and the acDebug.setCullCasters toggle; false keeps a caster while the pass can draw (the old rule).
   */
  cullCasters = true;
  /** The doorway flood's state (cached portal graphs and the latest rooms); the switches below are set each frame by runDoorwayRectCull. */
  readonly flood = new DoorwayFlood();
  floodMode: DoorwayFloodMode = 'off';
  floodData: ((cellId: number) => CellPortalData | null) | null = null;
  floodGeneration = 0;
  /** Meshes tagged userData.dwWouldCull by a dry run (cleared after the draw). */
  private readonly wouldTagged: THREE.Object3D[] = [];
  /** A cell group -> blockKey * 65536 + cell index, filled as the registry is walked (the object parts find their cell through it). */
  private readonly cellKeys = new WeakMap<THREE.Object3D, number>();
  private readonly roomScratch: FloodRect[] = [];
  private readonly floodInputs: FloodGateInput[] = [];
  private readonly floodInputPool: FloodGateInput[] = [];
  private readonly floodEye: FloodEye = { x: 0, y: 0, z: 0 };
  private hidden: THREE.Object3D[] = [];
  /** Furniture hidden for the next draw only (afterRender restores it). */
  private readonly furnitureHidden: THREE.Object3D[] = [];
  private readonly furnitureWalk: THREE.Object3D[] = [];
  private nextHidden: THREE.Object3D[] = [];
  private readonly union: NdcRect[] = [];
  private unionCount = 0;
  private epoch = 0;
  private readonly viewProj = new THREE.Matrix4();
  private readonly rect: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };

  /** Wall meshes this cull currently hides. */
  get hiddenCount(): number { return this.hidden.length; }

  /** Whether this cull hid `mesh` in its latest update. */
  isCulled(mesh: THREE.Object3D): boolean { return mesh.userData[CULLED_KEY] === this.epoch && this.epoch !== 0; }

  /** Furniture meshes hidden for the next draw. */
  get furnitureHiddenCount(): number { return this.furnitureHidden.length; }

  /** Restore every mesh this cull hid. */
  release(): void {
    for (const m of this.hidden) this.restore(m);
    this.hidden.length = 0;
    this.afterRender();
    this.resetStats();
  }

  /** Right after the world draw: show the furniture hidden for it again. */
  afterRender(): void {
    cullHiddenCasters.length = 0;
    this.clearWouldCull();
    const list = this.furnitureHidden;
    for (const m of list) {
      if (m.userData[CULLED_KEY] === undefined) continue;
      delete m.userData[CULLED_KEY];
      // Normally nothing wrote it since the hide (same synchronous frame); if an owner did, show what it would show.
      const inst = m as THREE.InstancedMesh;
      m.visible = inst.isInstancedMesh ? inst.count > 0 : true;
    }
    list.length = 0;
  }

  /** Drop the dry run's tags. */
  private clearWouldCull(): void {
    const list = this.wouldTagged;
    for (let i = 0; i < list.length; i++) { delete list[i].userData[DOORWAY_WOULD_CULL_KEY]; delete list[i].userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]; }
    list.length = 0;
  }

  /** Whether the flood is computing this update (a mode other than off, with cell data to walk). */
  private get floodActive(): boolean { return this.floodMode !== 'off' && this.floodData !== null; }

  /**
   * Whether the flood says a mesh of room (blockKey, cell) whose screen rectangle is `rect` is unseen: the room has an answer and
   * `rect` misses all of it. `scope`: true = also the rooms sharing a cell portal (furniture), 'gate' = every room of the gates holding the cell (object parts).
   */
  private floodMisses(blockKey: number, cell: number, rect: NdcRect, scope: boolean | 'gate'): boolean {
    if (!this.floodActive) return false;
    const rects = roomRectsFor(this.flood.result(blockKey), cell, scope, this.roomScratch);
    return rects !== null && !rectMeetsAny(rect, rects, this.margin);
  }

  /** A dry run's verdict on a mesh: it stays drawn and is tagged for the census. */
  private tagWouldCull(m: THREE.Object3D): void {
    m.userData[DOORWAY_WOULD_CULL_KEY] = true;
    if ((m as THREE.Mesh).castShadow) m.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY] = true;
    this.wouldTagged.push(m);
  }

  /** One frame: re-decide every wall mesh of every registered cell (enabled false = release). */
  frame(enabled: boolean, registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    if (enabled) this.update(registry, camera);
    else if (this.hidden.length > 0 || this.furnitureHidden.length > 0 || this.stats.culled > 0) this.release();
  }

  /** Whether safeFrame has logged a failure (it logs once per cull). */
  private failureLogged = false;

  /**
   * frame() for the render loop: a throw (a bad registry entry, a broken mesh) must not blank or freeze the world.
   * It is logged once, and every mesh this cull hid - including the ones the failed update hid before throwing - is
   * shown again, so the frame draws everything (the cull's own safe answer). As GfxPipeline guards its hooks.
   */
  safeFrame(enabled: boolean, registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    try {
      this.frame(enabled, registry, camera);
    } catch (err) {
      if (!this.failureLogged) { this.failureLogged = true; console.error('[dw] doorway-rectangle cull failed; showing every wall this frame (further failures not logged)', err); }
      this.releaseAfterFailure();
    }
  }

  /** Restore every mesh either list holds, and any mesh still tagged with this cull's latest epoch. */
  private releaseAfterFailure(): void {
    for (const m of this.nextHidden) this.restore(m);
    this.nextHidden.length = 0;
    this.release();
  }

  update(registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    this.afterRender(); // a hide left over from a draw that did not happen
    this.resetStats();
    const st = this.stats;
    camera.updateMatrixWorld();
    const e = this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;

    // 1. The union of every visible punch's triangle rectangles (shared stencil bit: every gate, complete or not).
    //    With the flood on, each open gate with a complete punch also gets its own seed (the bounding rectangle of its triangles)
    //    and the block's gates are walked (dreamweave/world/doorwayFlood.ts).
    this.unionCount = 0;
    const flood = this.floodActive;
    st.floodDry = flood && this.floodMode === 'dry';
    const floodData = this.floodData;
    this.flood.beginFrame();
    const floodView = flood ? floodViewOf(camera, this.viewProj, this.floodEye) : null;
    for (const [blockKey, block] of registry) {
      if (!block.gates) continue;
      const inputs = this.floodInputs;
      inputs.length = 0;
      let inputCount = 0;
      for (const gate of block.gates) {
        const punch = gate.punch;
        if (!punch || !punch.visible) continue;
        st.punches++;
        const tris = punchWorldTriangles(punch);
        if (!tris) { st.unreadablePunch = true; break; }
        const seeds = flood && gate.punchComplete === true && gate.cells !== undefined;
        let seed: FloodRect | null = null;
        for (let t = 0; t < tris.length; t += 9) {
          const r = this.union[this.unionCount] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
          if (!triangleNdcRect(e, tris, t, r)) continue;
          this.unionCount++;
          if (seeds) {
            if (!seed) seed = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 };
            else {
              if (r.x0 < seed.x0) seed.x0 = r.x0;
              if (r.y0 < seed.y0) seed.y0 = r.y0;
              if (r.x1 > seed.x1) seed.x1 = r.x1;
              if (r.y1 > seed.y1) seed.y1 = r.y1;
            }
          }
        }
        if (seeds) { const input = this.floodInputPool[inputCount++] ??= { cells: gate.cells!, seed: null }; input.cells = gate.cells!; input.seed = seed; inputs.push(input); }
      }
      if (st.unreadablePunch) break;
      if (flood && inputs.length > 0 && floodView) {
        const graph = this.flood.graphFor(blockKey, block.gates, this.floodGeneration, floodData!);
        const res = this.flood.run(blockKey, inputs, graph, floodView);
        st.floodGates += res.gates; st.floodFallbackGates += res.fallbackGates; st.floodRooms += res.reached;
      }
    }
    if (flood) this.flood.endFrame(registry);
    st.rects = this.unionCount;
    if (st.unreadablePunch) {
      const punches = st.punches;
      this.release();
      st.punches = punches;
      st.unreadablePunch = true;
      return;
    }

    // 2. Every wall mesh of every drawn cell.
    const epoch = ++this.epoch;
    const next = this.nextHidden;
    next.length = 0;
    const rect = this.rect;
    const dry = st.floodDry;
    for (const [blockKey, block] of registry) {
      for (const [cellIdx, cell] of block.meshes) {
        if (!cell.visible) continue;
        this.cellKeys.set(cell, blockKey * 65536 + cellIdx);
        for (const child of cell.children) {
          const mesh = child as THREE.Mesh;
          if (!mesh.isMesh || !mesh.userData.cellGeometry) continue;
          const ours = mesh.userData[CULLED_KEY] !== undefined;
          // A mesh hidden by someone else stays theirs.
          if (!mesh.visible && !ours) continue;
          if (!wallMeshClipped(mesh)) continue;
          st.clippedMeshes++;
          if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; continue; }
          const corners = wallBoxCorners(mesh);
          if (!corners || !boxNdcRect(e, corners, rect)) { st.keptBehind++; continue; }
          if (rectMeetsUnion(rect, this.union, this.unionCount, this.margin)) {
            // The union keeps it; the flood may still find its room unseen.
            if (!this.floodMisses(blockKey, cellIdx, rect, false)) { st.keptOverlap++; continue; }
            st.floodCulled++;
            if (dry) { this.tagWouldCull(mesh); st.keptOverlap++; continue; }
          }
          mesh.visible = false;
          mesh.userData[CULLED_KEY] = epoch;
          next.push(mesh);
          st.culled++;
        }
      }
    }
    // Sections 3 and 3b must agree on three things: this one read of the switch, the reveal push, and the never-drawn-yet
    // guard (wallDrawnOnce). The list's one clear point is afterRender (release and releaseAfterFailure reach it).
    const cullCasters = this.cullCasters;
    // 3. Furniture of drawn clipped cells, for this draw only.
    for (const [blockKey, block] of registry) {
      for (const [cellIdx, cell] of block.meshes) {
        if (!cell.visible) continue;
        const walk = this.furnitureWalk;
        walk.length = 0;
        for (const c of cell.children) walk.push(c);
        while (walk.length > 0) {
          const o = walk.pop()!;
          if (!o.visible) continue;
          for (const c of o.children) walk.push(c);
          const mesh = o as THREE.Mesh;
          if (!mesh.isMesh || mesh.userData.cellGeometry || !furnitureClipped(mesh)) continue;
          st.furnitureClipped++;
          if (mesh.castShadow && sunShadowsLive.on && !cullCasters) continue;
          if (!furnitureNdcRect(mesh, e, rect)) continue;
          let byFlood = false;
          if (rectMeetsUnion(rect, this.union, this.unionCount, this.margin)) {
            // Own room and the rooms sharing a cell portal with it: furniture can straddle two.
            if (!this.floodMisses(blockKey, cellIdx, rect, true)) continue;
            byFlood = true;
          }
          // As the walls: never before its first draw (that draw uploads it; see wallDrawnOnce).
          if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; continue; }
          if (byFlood) st.floodCulled++;
          if (byFlood && dry) { this.tagWouldCull(mesh); continue; }
          mesh.visible = false;
          mesh.userData[CULLED_KEY] = epoch;
          this.furnitureHidden.push(mesh);
          if (mesh.castShadow) cullHiddenCasters.push(mesh);
          st.furnitureCulled++;
        }
      }
    }
    // 3b. Parts of server objects held to the punch (objectClip.ts lists their roots), for this draw only.
    for (const root of objectClipRoots) {
      if (!root.visible) continue;
      const rootGroup = objectClipCellOf(root);
      const rootCell = rootGroup ? this.cellKeys.get(rootGroup) : undefined;
      const walk = this.furnitureWalk;
      walk.length = 0;
      walk.push(root);
      while (walk.length > 0) {
        const o = walk.pop()!;
        if (!o.visible) continue;
        for (const c of o.children) walk.push(c);
        const mesh = o as THREE.Mesh;
        // Never the root: the light carrier and ServerObjectManager.applyVisibility read the root's `visible`.
        if (o === root || !mesh.isMesh || !objectPartClipped(mesh)) continue;
        st.objectPartsClipped++;
        if ((mesh.castShadow && sunShadowsLive.on && !cullCasters) || (mesh as THREE.SkinnedMesh).isSkinnedMesh) continue;
        if (!furnitureNdcRect(mesh, e, rect)) continue;
        let byFlood = false;
        if (rectMeetsUnion(rect, this.union, this.unionCount, this.margin)) {
          // Every room the object's gate reaches (its recorded cell can lag the mesh the server moved, and a part can span more than two cells); an object with no known cell is kept.
          const key = rootCell;
          if (key === undefined || !this.floodMisses(Math.floor(key / 65536), key % 65536, rect, 'gate')) continue;
          byFlood = true;
        }
        if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; continue; }
        if (byFlood) st.floodCulled++;
        if (byFlood && dry) { this.tagWouldCull(mesh); continue; }
        mesh.visible = false;
        mesh.userData[CULLED_KEY] = epoch;
        this.furnitureHidden.push(mesh);
        if (mesh.castShadow) cullHiddenCasters.push(mesh);
        st.objectPartsCulled++;
      }
    }
    // 4. Restore what the previous update hid and this one did not.
    for (const m of this.hidden) if (m.userData[CULLED_KEY] !== epoch) this.restore(m);
    this.nextHidden = this.hidden;
    this.hidden = next;
  }

  private restore(m: THREE.Object3D): void {
    if (m.userData[CULLED_KEY] === undefined) return;
    delete m.userData[CULLED_KEY];
    m.visible = true;
  }

  private resetStats(): void {
    const st = this.stats;
    st.punches = 0; st.rects = 0; st.clippedMeshes = 0; st.keptBehind = 0; st.keptOverlap = 0; st.keptFirstDraw = 0; st.culled = 0; st.unreadablePunch = false;
    st.furnitureClipped = 0; st.furnitureCulled = 0; st.objectPartsClipped = 0; st.objectPartsCulled = 0;
    st.floodCulled = 0; st.floodGates = 0; st.floodFallbackGates = 0; st.floodRooms = 0; st.floodDry = false;
  }
}

/**
 * main.ts's whole per-frame cull call: the raw state it reads in, the guarded frame out (doorwayCullConditions ->
 * doorwayCullEnabled -> safeFrame). Kept here so a test drives exactly what the render loop runs.
 */
export function runDoorwayRectCull(cull: DoorwayRectCull, inputs: RunDoorwayCullInputs,
  registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
  cull.cullCasters = cullCastersInput(inputs.cullCastersPage, inputs.cullCastersDebug);
  cull.floodMode = doorwayFloodMode(inputs.flood.pageSwitch, inputs.flood.debugOverride, inputs.flood.dry);
  cull.floodData = inputs.flood.cellData;
  cull.floodGeneration = inputs.flood.generation;
  cull.safeFrame(doorwayCullEnabled(doorwayCullConditions(inputs)), registry, camera);
}
