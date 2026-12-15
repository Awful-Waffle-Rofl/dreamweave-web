/**
 * Plain-data scenarios for the outdoor doorway cull (world-geom doorwayCull.ts). No three: a camera pose, a five-room building with a doorway punch and a grid of
 * walls, furniture and server-object parts, as numbers. The golden verdicts in doorwayCullGoldenValues.ts were produced by running the SAME data through the
 * pre-acgl2 client's three-based cull (fdf0e334 world/doorwayRectCull.ts, `DoorwayRectCull.update`, with its flood and planes stages on), so the new cull is pinned
 * to the old one's answers rather than to itself. tools/doorway-cull-golden-gen.fdf0e334.ts.txt is the generator (it needs that old tree; see its header).
 *
 * World coordinates are the renderers' Y-up space: the camera looks down -Z at yaw 0, the doorway is the 2 x 4 m opening at z = -10, the cells' portals are
 * `portal()` quads in AC order (three (x, y, z) -> AC (x, z, y)).
 */
import type { CellPortalData } from '../../packages/world-geom/src/portalFlood.js';

export const LB = 0xa9b4;
export const OUT = 0xffff;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
/** The cells of the one doorway gate (interior cell indices). */
export const ROOMS: readonly number[] = [0x100, 0x101, 0x102, 0x103, 0x105];

/** A camera: position (world), yaw about +Y in radians (positive turns -Z toward -X), a 90 degree vertical field of view, aspect 1, near 0.1, far 1000. */
export interface Pose { name: string; pos: [number, number, number]; yaw: number }

export const POSES: readonly Pose[] = [
  { name: 'origin', pos: [0, 0, 0], yaw: 0 },
  { name: 'oblique', pos: [2, 0.5, 1], yaw: 0.4363323129985824 },
  { name: 'close', pos: [0, 0, -7.5], yaw: 0 },
  { name: 'doorstep', pos: [0.3, 0.5, -9.6], yaw: 0 },
];

/** The pose's view matrix (column-major, three's elements): world = T(pos) * Ry(yaw); view = Ry(-yaw) * T(-pos). Not symmetric once the pose has a yaw or a position. */
export function viewOf(p: Pose): Float64Array {
  const c = Math.cos(p.yaw), s = Math.sin(p.yaw);
  const [px, py, pz] = p.pos;
  return Float64Array.from([
    c, 0, s, 0,
    0, 1, 0, 0,
    -s, 0, c, 0,
    -(c * px - s * pz), -py, -(s * px + c * pz), 1,
  ]);
}
/** The projection every pose uses (column-major, a perspective one: the -1 in row 4 and the translation in column 3 make it asymmetric). */
export function projOf(): Float64Array {
  const f = 1, n = 0.1, fa = 1000;
  return Float64Array.from([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (fa + n) / (n - fa), -1, 0, 0, (2 * fa * n) / (n - fa), 0]);
}

/** `proj * view` (column-major, three's elements) of a pose: the matrix the cull reads. */
export function viewProjOf(p: Pose): Float64Array {
  const view = viewOf(p), proj = projOf();
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v += proj[k * 4 + row] * view[col * 4 + k];
    out[col * 4 + row] = v;
  }
  return out;
}
/** The pose's eye in AC coordinates (three (x, y, z) -> AC (x, z, y)). */
export const eyeOf = (p: Pose): { x: number; y: number; z: number } => ({ x: p.pos[0], y: p.pos[2], z: p.pos[1] });

interface PortalSpec { other: number; z: number; x0: number; x1: number; y0: number; y1: number; requirePositive: boolean }
const portal = (other: number, z: number, x0: number, x1: number, y0: number, y1: number, requirePositive: boolean): PortalSpec => ({ other, z, x0, x1, y0, y1, requirePositive });

/**
 * The doorway room 0x100 with the punch below, B (0x101) through a portal in view, C (0x102) behind a portal off to the right, D (0x103) behind B and H (0x105) behind C.
 * Adjacent pairs: 0x100-0x101, 0x100-0x102, 0x101-0x103, 0x102-0x105 (the old flood test's rig).
 */
const BUILDING = new Map<number, PortalSpec[]>([
  [0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -0.5, 0.5, -1, 1, true), portal(0x102, -12, 5, 6, -1, 1, true)]],
  [0x101, [portal(0x100, -12, -0.5, 0.5, -1, 1, false), portal(0x103, -13, 80, 81, -1, 1, true)]],
  [0x102, [portal(0x100, -12, 5, 6, -1, 1, false), portal(0x105, -13, 90, 91, -1, 1, true)]],
  [0x103, [portal(0x101, -13, 80, 81, -1, 1, false)]],
  [0x105, [portal(0x102, -13, 90, 91, -1, 1, false)]],
]);

/** The cells' portal data cellPortalGraph reads: vertices in AC (the block offset cancelled by the cell's position), wound with a +y AC normal. */
export function cellDataOf(cellId: number): CellPortalData | null {
  const portals = BUILDING.get(cellId & 0xffff);
  if (!portals) return null;
  const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
  const polygons = new Map<number, { vertexIndices: number[] }>();
  const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
  let vi = 0;
  portals.forEach((p, i) => {
    const quad = [[p.x0, p.y0], [p.x0, p.y1], [p.x1, p.y1], [p.x1, p.y0]];
    const idx: number[] = [];
    for (const [x, y] of quad) { vertices.set(vi, { origin: { x, y: p.z, z: y } }); idx.push(vi++); } // three (x, y, z) -> AC (x, z, y)
    polygons.set(i, { vertexIndices: idx });
    cellPortals.push({ flags: (p.requirePositive ? 2 : 0) | (p.other === OUT ? 4 : 0), polygonId: i, otherCellId: p.other });
  });
  return {
    cellStruct: { vertexArray: { vertices }, polygons },
    position: { origin: { x: -OX, y: -OY, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
    outsidePortalPolygonIds: [], cellPortals,
  } as unknown as CellPortalData;
}

/** The doorway punch's world triangles (two over the quad NDC [-0.1, 0.1] x [-0.2, 0.2] at depth 10), three coordinates, as makeGatePunch writes them. */
export const DOOR_TRIS: readonly number[] = [-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10];

export type ItemKind = 'wall' | 'furn' | 'part';
/** A judged thing: a wall is an axis box (centre `c`, half extents `h`), furniture and a part a sphere (centre `c`, radius `r`). */
export interface Item { id: string; room: number; kind: ItemKind; c: [number, number, number]; h: [number, number, number]; r: number }

const SPOTS: readonly (readonly [number, number])[] = [[0, -14], [-1.5, -14], [0.8, -14], [1.2, -14], [3, -14], [6, -14], [-6, -14], [12, -14], [0, -3], [0.4, -9.8], [0, 5]];
const SIZES: readonly (readonly [number, number])[] = [[0.2, 0.5], [1.5, 3]];

/** Every room x kind x spot x size: the grid the verdict strings run over (one character per item, in this order). */
export const ITEMS: readonly Item[] = (() => {
  const out: Item[] = [];
  for (const room of ROOMS) for (const kind of ['wall', 'furn', 'part'] as const) {
    SPOTS.forEach(([x, z], si) => SIZES.forEach(([r, half], zi) => {
      out.push({ id: `${room.toString(16)}/${kind}/${si}/${zi}`, room, kind, c: [x, 0, z], h: [half, half * 2, 0.01], r });
    }));
  }
  return out;
})();

/** A wall's 8 world box corners in the cull's order (bit 0 = x, bit 1 = y, bit 2 = z of max). */
export function boxCorners(it: Item): Float64Array {
  const o = new Float64Array(24);
  for (let i = 0; i < 8; i++) {
    o[i * 3] = it.c[0] + (i & 1 ? it.h[0] : -it.h[0]);
    o[i * 3 + 1] = it.c[1] + (i & 2 ? it.h[1] : -it.h[1]);
    o[i * 3 + 2] = it.c[2] + (i & 4 ? it.h[2] : -it.h[2]);
  }
  return o;
}

/** The scope a kind is judged with (World.doorwayHides: a wall its own room, furniture plus the rooms sharing a portal, a server object every room of the gate). */
export const scopeOf = (k: ItemKind): boolean | 'gate' => (k === 'wall' ? false : k === 'furn' ? true : 'gate');
