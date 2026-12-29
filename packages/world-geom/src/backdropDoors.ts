/**
 * DreamWeave perf (indoor clip, shut doors): an outside doorway whose door is shut and opaque is not a landscape opening, except for what the door leaf does not cover.
 *
 * The leaves come from the closed-door tracker (closedDoorGates.ts `blockedDoors`: hysteresis-closed, opaque, covering its building doorway; an opening or unknown door is not
 * in the list, so its doorway is a whole opening on that very frame). `addDoorOpening` turns one outside portal of a drawn cell into:
 *  - the WHOLE opening (the portal's rectangle), which every bound at or in front of the door keeps being tested against, so the door's own parts and whatever stands at it
 *    (or pokes through it) draw as before;
 *  - the STRIPS: the parts of the portal polygon the leaf does not cover as seen from the eye, which is all a bound lying wholly beyond the door can be seen through;
 *  - the FAR PLANE: the door's far side plus `DOOR_KEEP_MARGIN`; a bound is held to the strips only when it is wholly beyond it.
 * "Covered" is the leaf's `cover` rectangle (doorGeometry.ts: filled by faces looking both ways), taken at BOTH ends of those faces' depth range, so a view through the
 * leaf's thickness stays covered. The geometry is the one of the door's CURRENT closed pose (a door's Off frame may sit off its Resting placement). Anything uncertain (no leaf over every portal vertex, no cover rectangle, the eye inside the leaf's slab, too many pieces) answers null: the
 * portal stays a whole opening.
 *
 * Coordinates are the renderer's Y-up world (the frame the portal vertices and the door poses are in). Pure; nothing allocates once the pools have grown.
 */
import type { Vec3Like } from './gatePortalPoly.js';
import { portalClipRect, type ClipRect } from './portalFlood.js';
import { DOOR_COVER_MARGIN, doorBoxGap, type DoorGeometry, type DoorProbe } from './closedDoorGates.js';

/** A leaf record: box (6, local min then max), pos (3), quat (4), scale (1), cover (axis 0 or 2, -1 none; a0, a1, b0, b1, d0, d1 in local). */
export const DOOR_LEAF_STRIDE = 21;
/** A bound must lie this far (m) wholly beyond the door's far side to be tested against the strips only. */
export const DOOR_KEEP_MARGIN = 0.5;
/** The eye this close (m) to the leaf's slab, or inside it: the view of the leaf is not trusted. */
const EYE_SLAB_MARGIN = 0.1;
/** A vertex must be this far (m) outside a cover edge to count as uncovered. */
const EDGE_EPSILON = 1e-4;
const MAX_PIECES = 64;
const MAX_VERTS = 16;
const MAX_PORTAL_VERTS = 8;
/** Leaves one doorway may hold (a double door is two). */
const MAX_LEAVES = 4;
/** Door openings a frame holds; a further one stays a whole (plain) opening. */
export const MAX_DOOR_OPENINGS = 8;

/** The shut door leaves of one frame, reused. */
export class DoorLeafList {
  vals = new Float64Array(DOOR_LEAF_STRIDE * 8);
  count = 0;

  reset(): void { this.count = 0; }

  private grow(n: number): void {
    if (n * DOOR_LEAF_STRIDE <= this.vals.length) return;
    let cap = this.vals.length;
    while (cap < n * DOOR_LEAF_STRIDE) cap *= 2;
    const g = new Float64Array(cap); g.set(this.vals); this.vals = g;
  }

  /** One door as the tracker read it, with the geometry of the pose it stands in. A door with no cover rectangle is listed with none (it hides nothing). */
  add(p: DoorProbe, geom: DoorGeometry | null): void {
    if (!geom) return;
    this.grow(this.count + 1);
    const v = this.vals, o = this.count++ * DOOR_LEAF_STRIDE;
    for (let i = 0; i < 6; i++) v[o + i] = geom.box[i];
    for (let i = 0; i < 3; i++) v[o + 6 + i] = p.pos[i];
    for (let i = 0; i < 4; i++) v[o + 9 + i] = p.quat[i];
    v[o + 13] = p.scale;
    const c = geom.seeThrough ? null : geom.cover ?? null;
    for (let i = 0; i < 7; i++) v[o + 14 + i] = c ? c[i] : i === 0 ? -1 : 0;
  }

  copyFrom(src: DoorLeafList): void {
    this.grow(src.count);
    const n = src.count * DOOR_LEAF_STRIDE;
    for (let i = 0; i < n; i++) this.vals[i] = src.vals[i];
    this.count = src.count;
  }
}

/** The door openings of one frame, reused. Opening `k` has the rectangle `whole[k]`, the strips `strips[from[k] .. from[k] + n[k])` and the plane `planes[4k .. 4k+4)`. */
export class DoorOpeningList {
  count = 0;
  stripCount = 0;
  readonly whole: ClipRect[] = [];
  readonly strips: ClipRect[] = [];
  readonly from = new Int32Array(MAX_DOOR_OPENINGS);
  readonly n = new Int32Array(MAX_DOOR_OPENINGS);
  /** (nx, ny, nz, d): a sphere is wholly beyond the door when n . centre + d > radius. */
  readonly planes = new Float64Array(MAX_DOOR_OPENINGS * 4);
  reset(): void { this.count = 0; this.stripCount = 0; }
}

const box = new Float64Array(6);
const pos = new Float64Array(3);
const quat = new Float64Array(4);
const covered = new Uint8Array(MAX_PORTAL_VERTS);
const matched = new Int32Array(MAX_LEAVES);
let pieceA = new Float64Array(MAX_PIECES * MAX_VERTS * 3);
let pieceB = new Float64Array(MAX_PIECES * MAX_VERTS * 3);
let lenA = new Int32Array(MAX_PIECES);
let lenB = new Int32Array(MAX_PIECES);
const corners = new Float64Array(12);
const rot = new Float64Array(3);
const pooled: Vec3Like[][] = [];
const vertsOf = (n: number): Vec3Like[] => (pooled[n] ??= Array.from({ length: n }, () => ({ x: 0, y: 0, z: 0 })));

function load(v: Float64Array, o: number): void {
  for (let i = 0; i < 6; i++) box[i] = v[o + i];
  for (let i = 0; i < 3; i++) pos[i] = v[o + 6 + i];
  for (let i = 0; i < 4; i++) quat[i] = v[o + 9 + i];
}

/** `rot` = the rotation of (x, y, z) by the loaded quaternion (conjugated when `inverse`). */
function rotate(x: number, y: number, z: number, inverse: boolean): void {
  const s = inverse ? -1 : 1;
  const qx = quat[0] * s, qy = quat[1] * s, qz = quat[2] * s, qw = quat[3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  rot[0] = x + qw * tx + qy * tz - qz * ty;
  rot[1] = y + qw * ty + qz * tx - qx * tz;
  rot[2] = z + qw * tz + qx * ty - qy * tx;
}

/** Keeps in `pieceB` the part of piece `i` of `pieceA` outside the half-space n . (p - eye) >= 0, as piece `at`; its vertex count (0: none left, -1: too many). */
function clipOutside(i: number, at: number, nx: number, ny: number, nz: number, ex: number, ey: number, ez: number): number {
  const base = i * MAX_VERTS * 3, to = at * MAX_VERTS * 3, len = lenA[i];
  let n = 0;
  for (let k = 0; k < len; k++) {
    const a = base + k * 3, b = base + ((k + 1) % len) * 3;
    const da = nx * (pieceA[a] - ex) + ny * (pieceA[a + 1] - ey) + nz * (pieceA[a + 2] - ez) + EDGE_EPSILON;
    const db = nx * (pieceA[b] - ex) + ny * (pieceA[b + 1] - ey) + nz * (pieceA[b + 2] - ez) + EDGE_EPSILON;
    if (da < 0) {
      if (n >= MAX_VERTS) return -1;
      pieceB[to + n * 3] = pieceA[a]; pieceB[to + n * 3 + 1] = pieceA[a + 1]; pieceB[to + n * 3 + 2] = pieceA[a + 2]; n++;
    }
    if ((da < 0) !== (db < 0)) {
      if (n >= MAX_VERTS) return -1;
      const t = da / (da - db);
      for (let c = 0; c < 3; c++) pieceB[to + n * 3 + c] = pieceA[a + c] + (pieceA[b + c] - pieceA[a + c]) * t;
      n++;
    }
  }
  return n;
}

/** Cuts every piece of `pieceA` by one leaf (the loaded one) seen from the eye; the new piece count, or -1 (unsure: the pieces are unchanged). */
function cutByLeaf(count: number, v: Float64Array, o: number, ex: number, ey: number, ez: number): number {
  const axis = v[o + 14];
  const scale = v[o + 13];
  if (axis < 0 || !(scale > 1e-9)) return -1;
  rotate(ex - pos[0], ey - pos[1], ez - pos[2], true);
  const eyeDepth = rot[axis] / scale;
  if (eyeDepth > box[axis] - EYE_SLAB_MARGIN && eyeDepth < box[axis + 3] + EYE_SLAB_MARGIN) return -1;
  const a0 = v[o + 15], a1 = v[o + 16], b0 = v[o + 17], b1 = v[o + 18], d0 = v[o + 19], d1 = v[o + 20];
  let next = 0;
  for (let side = 0; side < 2; side++) {
    const depth = side === 0 ? d0 : d1;
    let cx = 0, cy = 0, cz = 0;
    for (let c = 0; c < 4; c++) {
      const a = c === 1 || c === 2 ? a1 : a0, b = c >= 2 ? b1 : b0;
      const lx = axis === 0 ? depth : a, lz = axis === 0 ? a : depth;
      rotate(lx * scale, b * scale, lz * scale, false);
      corners[c * 3] = pos[0] + rot[0]; corners[c * 3 + 1] = pos[1] + rot[1]; corners[c * 3 + 2] = pos[2] + rot[2];
      cx += corners[c * 3] / 4; cy += corners[c * 3 + 1] / 4; cz += corners[c * 3 + 2] / 4;
    }
    for (let e = 0; e < 4; e++) {
      const p = e * 3, q = ((e + 1) % 4) * 3;
      const ux = corners[p] - ex, uy = corners[p + 1] - ey, uz = corners[p + 2] - ez;
      const wx = corners[q] - ex, wy = corners[q + 1] - ey, wz = corners[q + 2] - ez;
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const len = Math.hypot(nx, ny, nz);
      if (!(len > 1e-6)) return -1;
      const sg = (nx * (cx - ex) + ny * (cy - ey) + nz * (cz - ez)) < 0 ? -1 / len : 1 / len;
      nx *= sg; ny *= sg; nz *= sg;
      for (let i = 0; i < count; i++) {
        if (next >= MAX_PIECES) return -1;
        const n = clipOutside(i, next, nx, ny, nz, ex, ey, ez);
        if (n < 0) return -1;
        if (n >= 3) lenB[next++] = n;
      }
    }
  }
  const t = pieceA; pieceA = pieceB; pieceB = t;
  const tl = lenA; lenA = lenB; lenB = tl;
  return next;
}

const contains = (a: ClipRect, b: ClipRect): boolean => a.x0 <= b.x0 && a.y0 <= b.y0 && a.x1 >= b.x1 && a.y1 >= b.y1;
const stripRect: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };

/** Adds `r` to the strips of the opening that starts at `from`, dropping a rectangle another one holds. Overlapping strips are NOT joined (their union would cover the leaf). */
function addStrip(out: DoorOpeningList, from: number, r: ClipRect): void {
  for (let i = from; i < out.stripCount; i++) if (contains(out.strips[i], r)) return;
  for (let i = from; i < out.stripCount; i++) {
    if (!contains(r, out.strips[i])) continue;
    const last = out.strips[--out.stripCount];
    out.strips[out.stripCount] = out.strips[i]; out.strips[i] = last; i--;
  }
  const s = out.strips[out.stripCount] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
  s.x0 = r.x0; s.y0 = r.y0; s.x1 = r.x1; s.y1 = r.y1;
  out.stripCount++;
}

/**
 * Turns one outside portal (`verts`, Y-up world, the eye on either side) into a door opening of `out`. True when the portal is handled here (a door opening was added, or
 * the portal is off screen); false when it is not a shut door's doorway or the leaf's view cannot be trusted, and the caller keeps the whole opening.
 */
export function addDoorOpening(
  out: DoorOpeningList, doors: DoorLeafList, verts: readonly Vec3Like[], ex: number, ey: number, ez: number, viewProj: ArrayLike<number>, parent: ClipRect,
): boolean {
  const nv = verts.length;
  if (out.count >= MAX_DOOR_OPENINGS || nv < 3 || nv > MAX_PORTAL_VERTS) return false;
  // The leaves standing in this doorway: every portal vertex must lie in some leaf's box, as the tracker asks of the building doorway.
  const v = doors.vals;
  let nMatched = 0;
  covered.fill(0);
  for (let l = 0; l < doors.count; l++) {
    const o = l * DOOR_LEAF_STRIDE;
    load(v, o);
    let any = false;
    for (let k = 0; k < nv; k++) {
      if (doorBoxGap(box, pos, quat, v[o + 13], verts[k].x, verts[k].y, verts[k].z) > DOOR_COVER_MARGIN) continue;
      covered[k] = 1; any = true;
    }
    if (!any) continue;
    if (nMatched === MAX_LEAVES) return false;
    matched[nMatched++] = o;
  }
  for (let k = 0; k < nv; k++) if (!covered[k]) return false;
  let count = 1;
  lenA[0] = nv;
  for (let k = 0; k < nv; k++) { pieceA[k * 3] = verts[k].x; pieceA[k * 3 + 1] = verts[k].y; pieceA[k * 3 + 2] = verts[k].z; }
  // Each leaf cuts its covered area out of the pieces. `used` is the first leaf that did: its axis gives the far plane.
  let used = -1;
  for (let m = 0; m < nMatched; m++) {
    const o = matched[m];
    load(v, o);
    const n = cutByLeaf(count, v, o, ex, ey, ez);
    if (n < 0) continue;
    count = n;
    if (used < 0) used = o;
  }
  if (used < 0) return false;
  const k = out.count;
  const whole = out.whole[k] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
  if (!portalClipRect(verts, viewProj, parent, whole)) return true; // off screen: no opening at all
  const from = out.stripCount;
  for (let i = 0; i < count; i++) {
    const n = lenA[i], poly = vertsOf(n), base = i * MAX_VERTS * 3;
    for (let j = 0; j < n; j++) { poly[j].x = pieceA[base + j * 3]; poly[j].y = pieceA[base + j * 3 + 1]; poly[j].z = pieceA[base + j * 3 + 2]; }
    if (portalClipRect(poly, viewProj, parent, stripRect)) addStrip(out, from, stripRect);
  }
  out.from[k] = from;
  out.n[k] = out.stripCount - from;
  // The far plane: the leaf's thickness axis pointing away from the eye, past the farthest box corner of every leaf in the doorway.
  load(v, used);
  const axis = v[used + 14];
  rotate(ex - pos[0], ey - pos[1], ez - pos[2], true);
  const away = rot[axis] / v[used + 13] < box[axis] ? 1 : -1;
  rotate(axis === 0 ? away : 0, 0, axis === 2 ? away : 0, false);
  const nx = rot[0], ny = rot[1], nz = rot[2];
  let far = -Infinity;
  for (let m = 0; m < nMatched; m++) {
    const o = matched[m];
    load(v, o);
    const s = v[o + 13];
    for (let c = 0; c < 8; c++) {
      rotate(box[(c & 1) ? 3 : 0] * s, box[(c & 2) ? 4 : 1] * s, box[(c & 4) ? 5 : 2] * s, false);
      far = Math.max(far, nx * (pos[0] + rot[0]) + ny * (pos[1] + rot[1]) + nz * (pos[2] + rot[2]));
    }
  }
  out.planes[k * 4] = nx; out.planes[k * 4 + 1] = ny; out.planes[k * 4 + 2] = nz; out.planes[k * 4 + 3] = -(far + DOOR_KEEP_MARGIN);
  out.count = k + 1;
  return true;
}
