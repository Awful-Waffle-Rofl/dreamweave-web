/**
 * A synthetic indoor scene for the landscape backdrop clip (packages/acgl2/src/world/BackdropClip.ts, world-geom backdropOpenings.ts), as PLAIN DATA: three rooms,
 * their portals, hole and see-through boxes, 140 landscape boxes and 16 camera poses. No three, no dats.
 *
 * The same file is copied into a tree of pre-acgl2 build fdf0e334 (the last three-rendered client), where a generator builds three objects from it and records what
 * fdf0e334's own `openingsFor` and `BackdropClip` decide for every pose and every mesh. Those recordings are `backdropClipGolden.json`; tests/verify-acgl2-backdrop-clip.ts
 * replays the SAME scene through the acgl2 port and compares. The generator is not committed (it imports three, which the tests bucket must not grow); its provenance
 * is the golden file's own `source` field.
 *
 * Layout (AC axes: x east, y north, z up; every cell id here is the low 16 bits, block 0):
 *   A 0x100 (the viewer's room) x 0..10, y 0..10, z 0..4.  East wall door (x = 10, y 6..8) to the OUTSIDE; north door (y = 10, x 4..6) into B; east door (x = 10, y 2..4) into C;
 *     a see-through strip on the west wall (a tent flap: x 0..0.2, y 3..7, z 0..3).
 *   B 0x101 y 10..20: its south door is the twin of A's north door; an outside window on the north wall (y = 20, x 2..8, z 1..3); a hole box at x = 10 (y 12..14, z 1..2.5).
 *   C 0x102 x 10..20, y 0..10: a door back to A (the twin), a hole box at x = 10.5 (y 3..5, z 1..2).
 * Portal polygons and boxes are in THREE coordinates (x, z, y), as the dats' graph builder writes them. A world matrix of a cell is the identity.
 */

export interface V3 { x: number; y: number; z: number }
export interface ScenePortal {
  other: number;
  plane: { nx: number; ny: number; nz: number; d: number } | null;
  requirePositive: boolean;
  /** Three coordinates, winding order. */
  verts: V3[];
  otherPortalId?: number;
}

const OUT = 0xffff;
/** A rectangle (AC coordinates) on a vertical wall, as a polygon in three coordinates. */
function wallX(x: number, y0: number, y1: number, z0: number, z1: number): V3[] { return [{ x, y: z0, z: y0 }, { x, y: z0, z: y1 }, { x, y: z1, z: y1 }, { x, y: z1, z: y0 }]; }
function wallY(y: number, x0: number, x1: number, z0: number, z1: number): V3[] { return [{ x: x0, y: z0, z: y }, { x: x1, y: z0, z: y }, { x: x1, y: z1, z: y }, { x: x0, y: z1, z: y }]; }

/** Each cell's portals (the order is the `otherPortalId` index space). */
export const PORTALS: Record<number, ScenePortal[]> = {
  0x100: [
    { other: OUT, plane: { nx: 1, ny: 0, nz: 0, d: -10 }, requirePositive: false, verts: wallX(10, 6, 8, 0.2, 3) },
    { other: 0x101, plane: { nx: 0, ny: 1, nz: 0, d: -10 }, requirePositive: false, verts: wallY(10, 4, 6, 0, 3), otherPortalId: 0 },
    { other: 0x102, plane: { nx: 1, ny: 0, nz: 0, d: -10 }, requirePositive: false, verts: wallX(10, 2, 4, 0, 3), otherPortalId: 0 },
  ],
  0x101: [
    { other: 0x100, plane: { nx: 0, ny: -1, nz: 0, d: 10 }, requirePositive: false, verts: wallY(10, 4, 6, 0, 3), otherPortalId: 1 },
    { other: OUT, plane: { nx: 0, ny: 1, nz: 0, d: -20 }, requirePositive: false, verts: wallY(20, 2, 8, 1, 3) },
  ],
  0x102: [
    { other: 0x100, plane: { nx: -1, ny: 0, nz: 0, d: 10 }, requirePositive: false, verts: wallX(10, 2, 4, 0, 3), otherPortalId: 2 },
  ],
};
/** The polygons of the outside portals of the viewer's cells (three coordinates). */
export const OUTSIDE_POLYGONS: V3[][] = [PORTALS[0x100][0].verts, PORTALS[0x101][1].verts];

/** Cell-local boxes (three coordinates, min then max): the untextured non-portal polygons, and the surfaces that blend or alpha-test. */
export const HOLES: Record<number, number[]> = { 0x101: [10, 1, 12, 10.05, 2.5, 14], 0x102: [10.5, 1, 3, 10.6, 2, 5] };
export const SEE_THROUGH: Record<number, number[]> = { 0x100: [0, 0, 3, 0.2, 3, 7] };

/** A cell's AC-axes box, to answer `cellAt`. */
const ROOMS: { id: number; x0: number; x1: number; y0: number; y1: number }[] = [
  { id: 0x100, x0: 0, x1: 10, y0: 0, y1: 10 },
  { id: 0x101, x0: 0, x1: 10, y0: 10, y1: 20 },
  { id: 0x102, x0: 10, x1: 20, y0: 0, y1: 10 },
];
/** The interior cell holding an AC point (x, y, z), 0 for none (the block key is 0, so the full id is the low 16 bits). */
export function cellAt(x: number, y: number, z: number): number {
  if (z < 0 || z > 4) return 0;
  for (const r of ROOMS) if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) return r.id;
  return 0;
}

export interface SceneMesh { name: string; cx: number; cy: number; cz: number; hx: number; hy: number; hz: number }
/** 140 boxes round the rooms (AC axes), by a fixed generator, plus hand-placed ones at the doors, the window and the see-through strip. */
export function sceneMeshes(): SceneMesh[] {
  const out: SceneMesh[] = [
    { name: 'east-door', cx: 16, cy: 7, cz: 1.5, hx: 1, hy: 1, hz: 1.5 },
    { name: 'north-window', cx: 5, cy: 26, cz: 2, hx: 1.5, hy: 1, hz: 2 },
    { name: 'west-strip', cx: -4, cy: 5, cz: 1.5, hx: 1, hy: 1.5, hz: 1.5 },
    { name: 'behind-east', cx: 40, cy: 7, cz: 2, hx: 3, hy: 3, hz: 3 },
    { name: 'south-near', cx: 5, cy: -6, cz: 1, hx: 2, hy: 2, hz: 1 },
    { name: 'high-sky', cx: 12, cy: 7, cz: 40, hx: 2, hy: 2, hz: 2 },
    { name: 'far-corner', cx: 80, cy: 80, cz: 4, hx: 4, hy: 4, hz: 4 },
  ];
  let s = 20261215;
  const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  while (out.length < 147) {
    const cx = -60 + rnd() * 140, cy = -60 + rnd() * 140, cz = rnd() * 10;
    const hx = 0.5 + rnd() * 3, hy = 0.5 + rnd() * 3, hz = 0.5 + rnd() * 3;
    if (cx > -4 - hx && cx < 24 + hx && cy > -4 - hy && cy < 24 + hy) continue; // not inside the rooms
    out.push({ name: `m${out.length}`, cx, cy, cz, hx, hy, hz });
  }
  return out;
}

export interface ScenePose { name: string; ex: number; ey: number; ez: number; yawDeg: number; pitchDeg: number }
export function scenePoses(): ScenePose[] {
  const poses: ScenePose[] = [];
  for (let k = 0; k < 12; k++) poses.push({ name: `A-yaw${k * 30}`, ex: 5, ey: 5, ez: 1.7, yawDeg: k * 30, pitchDeg: k % 3 === 0 ? 5 : -3 });
  poses.push({ name: 'A-doorway', ex: 9.95, ey: 7, ez: 1.7, yawDeg: 0, pitchDeg: 0 });
  poses.push({ name: 'A-wall', ex: 5, ey: 0.05, ez: 1.7, yawDeg: 270, pitchDeg: 0 });
  poses.push({ name: 'B-north', ex: 5, ey: 15, ez: 1.7, yawDeg: 90, pitchDeg: 0 });
  poses.push({ name: 'C-east', ex: 15, ey: 5, ez: 1.7, yawDeg: 0, pitchDeg: 0 });
  return poses;
}

export interface SceneCamera { view: Float64Array; proj: Float32Array; cameraPos: Float64Array }
/** The camera of a pose as the frame's arrays: `view` = world-to-camera in three coordinates (column-major), `proj` a plain perspective (70 deg, 1.6, 0.1 .. 1000). */
export function sceneCamera(p: ScenePose): SceneCamera {
  const ex = p.ex, ey = p.ez, ez = p.ey; // three coordinates
  const yaw = p.yawDeg * Math.PI / 180, pit = p.pitchDeg * Math.PI / 180;
  const f = [Math.cos(yaw) * Math.cos(pit), Math.sin(pit), Math.sin(yaw) * Math.cos(pit)];
  const zx = -f[0], zy = -f[1], zz = -f[2];
  let xx = 0 * zz - 1 * zy, xy = 1 * zx - 0 * zz, xz = 0 * zy - 0 * zx; // up (0,1,0) x z
  const xl = Math.hypot(xx, xy, xz); xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  const view = new Float64Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0, -(xx * ex + xy * ey + xz * ez), -(yx * ex + yy * ey + yz * ez), -(zx * ex + zy * ey + zz * ez), 1]);
  const fy = 1 / Math.tan(35 * Math.PI / 180), near = 0.1, far = 1000;
  const proj = new Float32Array([fy / 1.6, 0, 0, 0, 0, fy, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
  return { view, proj, cameraPos: new Float64Array([ex, ey, ez]) };
}
