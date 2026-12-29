/**
 * A door Setup's geometry for the closed-door gate rule (closedDoorGates.ts), three-free: the box of its parts at the Resting placement in the root's local frame (the renderer's Y-up
 * axes, ObjScale 1), and whether any drawn surface lets the scene behind it show. Read from the dats through lookups the host injects, so a test hands in plain tables.
 *
 * The Resting placement is the closed door's pose: a door at rest in Off stands at the frame the Setup builds it at (the swing is the link animation to On and back). A door whose
 * closed pose differs from Resting only makes the box a worse fit, which can only make the coverage test fail (the gate stays open), never block a doorway it does not fill.
 * The indoor view's backdrop clip needs the leaf where it IS: it asks again with the door's live `pose`.
 */
import type { Out } from './math/types.js';
import { box3 } from './math/index.js';
import { acFrameMatrixInto } from './acFrame.js';
import { PLACEMENT_RESTING } from './SetupModelGroup.js';
import { resolveSetupParts, type SetupPartsSource } from './setupParts.js';
import { surfaceSeeThrough, type DoorGeometry, type DoorProbe } from './closedDoorGates.js';

/** What the resolver reads of the dats. A lookup that cannot read its file (a streamed-DAT miss) answers null; the resolver then answers null and is asked again later. */
export interface DoorGeometrySource {
  /** The Setup's parts and placement frames, or null when it is not readable. */
  setupOf(setupId: number): SetupPartsSource | null;
  /** Writes a GfxObj's local vertex box ([minX, minY, minZ, maxX, maxY, maxZ], the geometry's own Y-up axes) to `out`: true; false when it draws nothing; null when it is not readable. */
  gfxBox(gfxObjId: number, out: Out): boolean | null;
  /** The surface ids (0x08xxxxxx) the GfxObj draws with, or null when it is not readable. */
  gfxSurfaces(gfxObjId: number): readonly number[] | null;
  /** A surface's SurfaceType bits, or null when it is not readable. */
  surfaceType(surfaceId: number): number | null;
  /** The GfxObj's drawn triangles (GfxObjGeometry), or null when it is not readable. Absent: no door has a `cover` rectangle. */
  gfxMesh?(gfxObjId: number): DoorMesh | null;
}

/** The triangles of a GfxObj as `GfxObjGeometry` holds them. */
export interface DoorMesh {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Per triangle: it draws from both sides. */
  doubleSided: ArrayLike<boolean>;
}

/** Lattice points across and up the leaf's face for the `cover` rectangle. */
const COVER_ACROSS = 64;
const COVER_UP = 96;

/**
 * The largest rectangle of the leaf's face, on a lattice, where the triangles looking one way along the thickness axis AND the triangles looking the other way both lie
 * (so whichever side the eye is on, a drawn surface fills it, whatever the winding convention). `tris`: 9 numbers per triangle in the root's local frame, `both`: it
 * draws from both sides. [axis, a0, a1, b0, b1, d0, d1], or null when there is no such rectangle. d0..d1: at each lattice point the INNERMOST surface of each facing (a knob
 * or a moulding in front of the leaf does not count), over the rectangle: any ray that stays inside the rectangle across those depths meets a drawn surface.
 */
export function doorCover(box: ArrayLike<number>, tris: readonly number[], both: readonly boolean[]): Float64Array | null {
  const axis = box[3] - box[0] <= box[5] - box[2] ? 0 : 2, across = axis === 0 ? 2 : 0;
  const a0 = box[across], b0 = box[1], da = (box[across + 3] - a0) / COVER_ACROSS, db = (box[4] - b0) / COVER_UP;
  if (!(da > 0) || !(db > 0)) return null;
  const nx = COVER_ACROSS + 1, ny = COVER_UP + 1;
  const faces = new Uint8Array(nx * ny); // bit 1: covered looking +axis, bit 2: looking -axis
  // Per lattice point, the depth range of each facing's surfaces: [min1, max1, min2, max2].
  const range = Array.from({ length: 4 }, (_, i) => new Float64Array(nx * ny).fill(i % 2 ? -Infinity : Infinity));
  for (let t = 0, o = 0; o + 8 < tris.length; t++, o += 9) {
    const pa = tris[o + across], pb = tris[o + 1], qa = tris[o + 3 + across], qb = tris[o + 4], ra = tris[o + 6 + across], rb = tris[o + 7];
    const area = (qa - pa) * (rb - pb) - (qb - pb) * (ra - pa);
    if (Math.abs(area) < 1e-9) continue; // edge-on: covers nothing of the face
    const bits = both[t] ? 3 : area > 0 ? 1 : 2;
    const pd = tris[o + axis], qd = tris[o + 3 + axis], rd = tris[o + 6 + axis];
    const i0 = Math.max(0, Math.ceil((Math.min(pa, qa, ra) - a0) / da - 1e-6)), i1 = Math.min(nx - 1, Math.floor((Math.max(pa, qa, ra) - a0) / da + 1e-6));
    const j0 = Math.max(0, Math.ceil((Math.min(pb, qb, rb) - b0) / db - 1e-6)), j1 = Math.min(ny - 1, Math.floor((Math.max(pb, qb, rb) - b0) / db + 1e-6));
    const s = area > 0 ? 1 : -1, tol = -1e-6 * Math.abs(area);
    for (let j = j0; j <= j1; j++) {
      const b = b0 + j * db;
      for (let i = i0; i <= i1; i++) {
        const a = a0 + i * da;
        const wr = (qa - pa) * (b - pb) - (qb - pb) * (a - pa), wp = (ra - qa) * (b - qb) - (rb - qb) * (a - qa), wq = (pa - ra) * (b - rb) - (pb - rb) * (a - ra);
        if (s * wr < tol || s * wp < tol || s * wq < tol) continue;
        const k = j * nx + i, d = (wp * pd + wq * qd + wr * rd) / area;
        faces[k] |= bits;
        for (let f = 0; f < 2; f++) if (bits & (1 << f)) { range[2 * f][k] = Math.min(range[2 * f][k], d); range[2 * f + 1][k] = Math.max(range[2 * f + 1][k], d); }
      }
    }
  }
  // The largest rectangle of lattice cells whose four corners are all covered both ways (a histogram per row).
  const run = new Int32Array(COVER_ACROSS);
  const full = (i: number, j: number): boolean => faces[j * nx + i] === 3 && faces[j * nx + i + 1] === 3 && faces[(j + 1) * nx + i] === 3 && faces[(j + 1) * nx + i + 1] === 3;
  let best = 0, bi0 = 0, bi1 = 0, bj0 = 0, bj1 = 0;
  for (let j = 0; j < COVER_UP; j++) {
    for (let i = 0; i < COVER_ACROSS; i++) run[i] = full(i, j) ? run[i] + 1 : 0;
    for (let i = 0; i < COVER_ACROSS; i++) {
      let h = run[i];
      for (let k = i; k < COVER_ACROSS && h > 0; k++) {
        h = Math.min(h, run[k]);
        const area = h * (k - i + 1);
        if (area > best) { best = area; bi0 = i; bi1 = k + 1; bj0 = j + 1 - h; bj1 = j + 1; }
      }
    }
  }
  if (best === 0) return null;
  // Which facing is on the +axis side (the deeper one on the whole): its innermost surface is its shallowest, the other's its deepest.
  let side = 0;
  for (let j = bj0; j <= bj1; j++) for (let i = bi0; i <= bi1; i++) { const k = j * nx + i; side += range[0][k] + range[1][k] - range[2][k] - range[3][k]; }
  const plus = side >= 0 ? range[0] : range[2], minus = side >= 0 ? range[3] : range[1];
  let d0 = Infinity, d1 = -Infinity;
  for (let j = bj0; j <= bj1; j++) for (let i = bi0; i <= bi1; i++) {
    const k = j * nx + i;
    d0 = Math.min(d0, plus[k], minus[k]); d1 = Math.max(d1, plus[k], minus[k]);
  }
  return Float64Array.of(axis, a0 + bi0 * da, a0 + bi1 * da, b0 + bj0 * db, b0 + bj1 * db, d0, d1);
}

const partM = new Float64Array(16);
const local = new Float64Array(6);
const part = new Float64Array(6);

/**
 * The door Setup's geometry, or null when it cannot be known yet (the Setup, a part's GfxObj or one of its surfaces is unreadable, or no part draws anything): a door with no geometry
 * never blocks.
 */
export function resolveDoorGeometry(setupId: number, src: DoorGeometrySource, pose?: DoorProbe['pose']): DoorGeometry | null {
  const setup = src.setupOf(setupId);
  if (!setup) return null;
  const acc = box3.makeEmpty(new Float64Array(6));
  let any = false;
  let seeThrough = false;
  const tris: number[] = [];
  const both: boolean[] = [];
  let meshes = src.gfxMesh !== undefined;
  const seen = new Set<number>();
  for (const p of resolveSetupParts(setup, PLACEMENT_RESTING)) {
    const has = src.gfxBox(p.gfxObjId, local);
    if (has === null) return null;
    if (!has) continue; // a part with no triangles draws nothing
    const frame = pose?.[p.partIndex] ?? p.frame;
    acFrameMatrixInto(partM, frame.origin, frame.orientation, p.scale);
    box3.applyMatrix4(part, local, partM);
    for (let i = 0; i < 3; i++) { if (part[i] < acc[i]) acc[i] = part[i]; if (part[3 + i] > acc[3 + i]) acc[3 + i] = part[3 + i]; }
    any = true;
    const mesh = meshes ? src.gfxMesh!(p.gfxObjId) : null;
    if (mesh === null) meshes = false;
    else {
      const m = partM, at = mesh.positions, ix = mesh.indices;
      for (let k = 0; k + 2 < ix.length; k += 3) {
        for (let c = 0; c < 3; c++) {
          const v = ix[k + c] * 3, x = at[v], y = at[v + 1], z = at[v + 2];
          tris.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
        both.push(mesh.doubleSided[k / 3] === true);
      }
    }
    const surfaces = src.gfxSurfaces(p.gfxObjId);
    if (surfaces === null) return null;
    for (const sid of surfaces) {
      if (sid === 0 || seen.has(sid)) continue;
      seen.add(sid);
      const t = src.surfaceType(sid);
      if (t === null) return null;
      if (surfaceSeeThrough(t)) seeThrough = true;
    }
  }
  if (!any) return null;
  return { box: acc, seeThrough, cover: meshes && !seeThrough ? doorCover(acc, tris, both) : null };
}
