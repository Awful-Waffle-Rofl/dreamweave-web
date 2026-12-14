/**
 * The portal flood of a camera inside a cell (PView::ConstructView (CEnvCell) @ 005a57b0 as screen rectangles), three-free:
 * the portal graph of a set of cells, a portal polygon's clip against a view rectangle, and the flood itself. Carved out of
 * the renderer's scene/IndoorView.ts (deleted in C3-z: its three-camera wrappers were replaced by records/cellVisibility.ts, which runs this on the camera arrays). Behaviour-neutral: three's Vector4.applyMatrix4 / lerp and Vector3.applyQuaternion are written out here
 * with the same operations in the same order, so every result is bit-identical (tests/verify-world-geom-flood-*.ts pin
 * golden values taken from the pre-carve code).
 *
 * Coordinates: portal polygons are in the renderer's Y-up world space (three (X, Y, Z) = AC (x, z, y)) and the planes in AC
 * world coordinates (x east, y north, z up), as the callers build them.
 */
import { makeGatePortalPoly, type GatePlane, type Vec3Like } from './gatePortalPoly.js';

/** A rectangle of normalised device coordinates, -1..1 on both axes. */
export interface ClipRect { x0: number; y0: number; x1: number; y1: number }

/** The whole view: the viewer's own cell draws everywhere (DrawInside copies the full screen into its view). */
export const FULL_VIEW: Readonly<ClipRect> = Object.freeze({ x0: -1, y0: -1, x1: 1, y1: 1 });

/** The camera, in AC world coordinates (three (X, Y, Z) = AC (x, z, y)). */
export interface FloodEye { x: number; y: number; z: number }

/** What the flood reads of a camera: its view-projection matrix elements (three's column-major) and its position in AC coordinates. */
export interface FloodView { e: ArrayLike<number>; eye: FloodEye }

/** One CCellPortal of a cell, placed in the world. */
export interface CellPortalView<V extends Vec3Like = Vec3Like> {
  /** The cell it opens into (low 16 bits; 0xFFFF = the landscape). */
  other: number;
  /** The portal polygon's plane in AC world coordinates (CPolygon::make_plane), null when unresolved. */
  plane: GatePlane | null;
  /** CellPortal flags bit 0x2 set (portal_side 0, since portal_side = (~flags >> 1) & 1): the viewer must be on the plane's positive side to see through; clear (portal_side 1): the negative side. */
  requirePositive: boolean;
  /** The polygon in three world coordinates; empty when unresolved (the portal is then always open). */
  verts: readonly V[];
  /** CCellPortal::OtherPortalId: the index, in the OTHER cell's portal list, of this doorway's twin (the same polygon seen from the far side). Absent on a hand-built graph. */
  otherPortalId?: number;
}

/** Each cell's portals, by cell index (low 16 bits). */
export type PortalGraph<V extends Vec3Like = Vec3Like> = ReadonlyMap<number, readonly CellPortalView<V>[]>;

/** Makes the vertex objects cellPortalGraph and outsidePortalPolygons answer: plain `{x, y, z}` by default; the renderer passes three's Vector3. */
export type VertexFactory<V extends Vec3Like> = (x: number, y: number, z: number) => V;
const plainVertex: VertexFactory<Vec3Like> = (x, y, z) => ({ x, y, z });

/** A portal polygon's vertices in three world coordinates, in winding order. */
export type PortalPolygonPlain<V extends Vec3Like = Vec3Like> = readonly V[];

/** The cell data outsidePortalPolygons reads (EnvCellRenderer.getCellCollisionData). */
export interface OutsidePortalCellData {
  cellStruct: {
    vertexArray: { vertices: ReadonlyMap<number, { origin: { x: number; y: number; z: number } }> };
    polygons: ReadonlyMap<number, { vertexIndices: readonly number[] }>;
  };
  position: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } };
  outsidePortalPolygonIds: readonly number[];
}

/** The cell data cellPortalGraph reads: outsidePortalPolygons' plus the cell's CellPortals. */
export interface CellPortalData extends OutsidePortalCellData {
  cellPortals: readonly { flags: number; polygonId: number; otherCellId: number; otherPortalId?: number }[];
}

/** v rotated by the unit quaternion q: three's Vector3.applyQuaternion, operation for operation (t = 2 * cross(q.xyz, v); v + q.w * t + cross(q.xyz, t)). */
function applyQuaternion(vx: number, vy: number, vz: number, qx: number, qy: number, qz: number, qw: number, out: { x: number; y: number; z: number }): void {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out.x = vx + qw * tx + qy * tz - qz * ty;
  out.y = vy + qw * ty + qz * tx - qx * tz;
  out.z = vz + qw * tz + qx * ty - qy * tx;
}

/**
 * The portals of a set of cells (full ids, one landblock), placed as
 * outsidePortalPolygons places them. Null while a cell's data is not loaded.
 * CCellPortal::UnPack @ 0053bab0: portal_side = (~flags >> 1) & 1, and the
 * portal leads outside when flags & 4 (OtherCellId 0xFFFF in the DAT).
 */
export function cellPortalGraph<V extends Vec3Like = Vec3Like>(
  cellIds: Iterable<number>, data: (cellId: number) => CellPortalData | null,
  vertex: VertexFactory<V> = plainVertex as unknown as VertexFactory<V>,
): Map<number, CellPortalView<V>[]> | null {
  const out = new Map<number, CellPortalView<V>[]>();
  const p = { x: 0, y: 0, z: 0 };
  for (const cellId of cellIds) {
    const d = data(cellId >>> 0);
    if (!d) return null;
    const offX = ((cellId >>> 24) & 0xff) * 192;
    const offY = ((cellId >>> 16) & 0xff) * 192;
    const o = d.position.orientation;
    const qx = o.x, qy = o.y, qz = o.z, qw = o.w;
    const portals: CellPortalView<V>[] = [];
    for (const cp of d.cellPortals) {
      const other = (cp.flags & 4) !== 0 ? 0xffff : cp.otherCellId;
      const poly = d.cellStruct.polygons.get(cp.polygonId);
      const ac: { x: number; y: number; z: number }[] = [];
      for (const vi of poly?.vertexIndices ?? []) {
        const v = d.cellStruct.vertexArray.vertices.get(vi);
        if (!v) continue;
        applyQuaternion(v.origin.x, v.origin.y, v.origin.z, qx, qy, qz, qw, p);
        ac.push({ x: offX + d.position.origin.x + p.x, y: offY + d.position.origin.y + p.y, z: d.position.origin.z + p.z });
      }
      const gate = makeGatePortalPoly(ac, cp.flags);
      portals.push({
        other,
        plane: gate?.plane ?? null,
        requirePositive: (cp.flags & 2) !== 0,
        verts: gate ? ac.map((v) => vertex(v.x, v.z, v.y)) : [],
        otherPortalId: cp.otherPortalId,
      });
    }
    out.set(cellId & 0xffff, portals);
  }
  return out;
}

/** Client F_EPSILON: a viewer this close to a portal's plane sees through it either way (PView::InitCell). */
export const PORTAL_PLANE_EPSILON = 0.0002;
/** Clip-space w below which a vertex is at or behind the eye (the polygon is cut there before the divide). */
const CLIP_W_EPSILON = 1e-5;
/** A clip-space vertex (three's Vector4). */
interface Clip4 { x: number; y: number; z: number; w: number }
let clipIn: Clip4[] = [];
let clipOut: Clip4[] = [];
const clipPool: Clip4[] = [];
let clipUsed = 0;
const clipVec = (): Clip4 => (clipPool[clipUsed] ??= { x: 0, y: 0, z: 0, w: 0 }, clipPool[clipUsed++]);

/** One Sutherland-Hodgman step: keep the part of clipIn where a*(x, y, z, w) + b*w >= 0 (clip space), into clipOut. */
function clipAgainst(ax: number, ay: number, aw: number, k: number): void {
  clipOut.length = 0;
  const n = clipIn.length;
  for (let i = 0; i < n; i++) {
    const a = clipIn[i];
    const b = clipIn[(i + 1) % n];
    const da = ax * a.x + ay * a.y + aw * a.w + k;
    const db = ax * b.x + ay * b.y + aw * b.w + k;
    if (da >= 0) clipOut.push(a);
    if ((da >= 0) !== (db >= 0)) {
      // three's clipVec().copy(a).lerp(b, t): x += (b.x - x) * t on each of x, y, z, w.
      const t = da / (da - db);
      const c = clipVec();
      c.x = a.x; c.y = a.y; c.z = a.z; c.w = a.w;
      c.x += (b.x - c.x) * t;
      c.y += (b.y - c.y) * t;
      c.z += (b.z - c.z) * t;
      c.w += (b.w - c.w) * t;
      clipOut.push(c);
    }
  }
  const t = clipIn; clipIn = clipOut; clipOut = t;
}

/**
 * The screen rectangle a portal polygon covers inside `parent`, written to
 * `out`; false when nothing is left (PView::GetClip @ 005a4320's empty
 * clip). Like GetClip the polygon is clipped to the view it is seen in (here
 * the parent rectangle's four sides, in clip space) and the rectangle bounds
 * what is left. It is cut at the eye (w > 0), never at the near plane: a
 * portal nearer than the near distance still opens on everything past it.
 */
export function portalClipRect(verts: readonly Vec3Like[], e: ArrayLike<number>, parent: ClipRect, out: ClipRect): boolean {
  clipUsed = 0;
  clipIn.length = 0;
  for (const v of verts) {
    // three's Vector4.set(x, y, z, 1).applyMatrix4(m): e is the matrix's column-major elements.
    const c = clipVec();
    const x = v.x, y = v.y, z = v.z, w = 1;
    c.x = e[0] * x + e[4] * y + e[8] * z + e[12] * w;
    c.y = e[1] * x + e[5] * y + e[9] * z + e[13] * w;
    c.z = e[2] * x + e[6] * y + e[10] * z + e[14] * w;
    c.w = e[3] * x + e[7] * y + e[11] * z + e[15] * w;
    clipIn.push(c);
  }
  clipAgainst(0, 0, 1, -CLIP_W_EPSILON); // w >= eps
  clipAgainst(1, 0, -parent.x0, 0); // x >= x0*w
  clipAgainst(-1, 0, parent.x1, 0); // x <= x1*w
  clipAgainst(0, 1, -parent.y0, 0); // y >= y0*w
  clipAgainst(0, -1, parent.y1, 0); // y <= y1*w
  if (clipIn.length === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of clipIn) {
    const x = c.x / c.w, y = c.y / c.w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  // The divide can land a hair past a side the polygon was cut on.
  out.x0 = Math.max(x0, parent.x0);
  out.y0 = Math.max(y0, parent.y0);
  out.x1 = Math.min(x1, parent.x1);
  out.y1 = Math.min(y1, parent.y1);
  return out.x0 < out.x1 && out.y0 < out.y1;
}

const floodRect: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
const floodTodo: number[] = [];

/**
 * PView::ConstructView (CEnvCell) @ 005a57b0 as screen rectangles: the
 * cells the viewer's cell reaches through portals that are on screen, each
 * with the rectangle it is seen in (`out`, cleared first; the viewer's cell
 * gets FULL_VIEW). A portal is looked through only from its open side
 * (PView::InitCell @ 005a4b70: the viewer's distance to the portal plane
 * against portal_side, in-plane passes) and only into a cell of `graph` (the
 * viewer's PVS: PView::add_views @ 005a5210 / CEnvCell::GetVisible @
 * 0052dc10). Its polygon is clipped to the rectangle of the cell it is seen
 * from (PView::ClipPortals @ 005a5520 -> GetClip @ 005a4320); a cell seen
 * through several portals takes the union. An outside portal (0xFFFF) leads
 * to the landscape pass, not here. A portal with no resolved polygon stays
 * open with the whole rectangle of its cell: never less than retail draws.
 */
export function floodIndoorView(
  viewerCell: number, graph: PortalGraph, view: FloodView, out: Map<number, ClipRect>,
): Map<number, ClipRect> {
  out.clear();
  if (!graph.has(viewerCell)) return out;
  const viewProj = view.e;
  // AC world coordinates (three world (X, Y, Z) = AC (x, z, y)).
  const ex = view.eye.x, ey = view.eye.y, ez = view.eye.z;
  out.set(viewerCell, { ...FULL_VIEW });
  floodTodo.length = 0;
  floodTodo.push(viewerCell);
  // Each push grows a rectangle; the bound only guards degenerate data.
  for (let guard = 0; floodTodo.length > 0 && guard < 4096; guard++) {
    const cell = floodTodo.pop()!;
    const rect = out.get(cell)!;
    for (const p of graph.get(cell) ?? []) {
      if (p.other === 0xffff || !graph.has(p.other)) continue;
      if (p.plane) {
        const d = p.plane.nx * ex + p.plane.ny * ey + p.plane.nz * ez + p.plane.d;
        if (p.requirePositive ? d < -PORTAL_PLANE_EPSILON : d > PORTAL_PLANE_EPSILON) continue;
        const inPlane = Math.abs(d) <= PORTAL_PLANE_EPSILON;
        if (inPlane) Object.assign(floodRect, rect);
        else if (!portalClipRect(p.verts, viewProj, rect, floodRect)) continue;
      } else {
        Object.assign(floodRect, rect);
      }
      const had = out.get(p.other);
      if (!had) {
        out.set(p.other, { ...floodRect });
        floodTodo.push(p.other);
      } else if (floodRect.x0 < had.x0 || floodRect.y0 < had.y0 || floodRect.x1 > had.x1 || floodRect.y1 > had.y1) {
        had.x0 = Math.min(had.x0, floodRect.x0);
        had.y0 = Math.min(had.y0, floodRect.y0);
        had.x1 = Math.max(had.x1, floodRect.x1);
        had.y1 = Math.max(had.y1, floodRect.y1);
        floodTodo.push(p.other);
      }
    }
  }
  return out;
}

/**
 * The outside portals of a set of cells in three world coordinates: each
 * portal polygon's cell-local vertices carried through the cell's Frame and
 * the landblock offset, AC (x, y, z) -> three (x, z, y), as
 * EnvCellRenderer.createCellMesh places the cell. Null when a cell's data is
 * not loaded (the caller then draws the backdrop every frame).
 */
export function outsidePortalPolygons<V extends Vec3Like = Vec3Like>(
  cellIds: Iterable<number>, data: (cellId: number) => OutsidePortalCellData | null,
  vertex: VertexFactory<V> = plainVertex as unknown as VertexFactory<V>,
): PortalPolygonPlain<V>[] | null {
  const out: PortalPolygonPlain<V>[] = [];
  const p = { x: 0, y: 0, z: 0 };
  for (const cellId of cellIds) {
    const d = data(cellId >>> 0);
    if (!d) return null;
    const offX = ((cellId >>> 24) & 0xff) * 192;
    const offY = ((cellId >>> 16) & 0xff) * 192;
    const o = d.position.orientation;
    const qx = o.x, qy = o.y, qz = o.z, qw = o.w;
    for (const polyId of d.outsidePortalPolygonIds) {
      const poly = d.cellStruct.polygons.get(polyId);
      if (!poly) continue;
      const verts: V[] = [];
      for (const vi of poly.vertexIndices) {
        const v = d.cellStruct.vertexArray.vertices.get(vi);
        if (!v) continue;
        applyQuaternion(v.origin.x, v.origin.y, v.origin.z, qx, qy, qz, qw, p);
        verts.push(vertex(offX + d.position.origin.x + p.x, d.position.origin.z + p.z, offY + d.position.origin.y + p.y));
      }
      if (verts.length >= 3) out.push(verts);
    }
  }
  return out;
}
