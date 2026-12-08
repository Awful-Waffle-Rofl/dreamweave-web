/**
 * DreamWeave perf (doorway cull stage 2, design: /home/danie/repos/dw-web-r1-bh-design.md "Conservative-bounds rule"):
 * a screen opening as WORLD half-spaces, and bound-versus-opening tests that never need a bound to be in front of the eye.
 *
 * Why not the rectangle test. doorwayRectCull.ts tests the NDC rectangle of a bound's 8 corners against a rectangle of the
 * opening, and keeps the mesh whenever a corner is at or behind the eye (the rectangle of such a bound is unbounded). It also
 * bounds a punch TRIANGLE by its rectangle, and a furniture SPHERE by the box around it. Here an opening is a convex NDC
 * region; each of its edges a*x + b*y + c >= 0 becomes the world half-space
 *     (a*M0 + b*M1 + c*M3) . (p, 1) >= 0          (Mi = row i of M = projection * view, in clip coordinates X, Y, W)
 * because X/W = x and Y/W = y wherever W > 0: aX + bY + cW >= 0 IS a*x + b*y + c >= 0 there. A point with W <= 0 never
 * rasterises, so whichever side of a half-space it falls on, it can only make a bound look inside (keep); it cannot hide a
 * visible pixel. The function is linear in p, so a bound lies fully outside a half-space exactly when its extreme point does
 * (a sphere: n.c + d < -r with |n| = 1; a box: every corner), and then no point of the bound, in front of the eye or not, can
 * land inside the opening.
 *
 * Padding. Every opening is grown by `delta` NDC (the cull's DOORWAY_CULL_MARGIN_NDC: raster snapping, float32 against
 * float64, MSAA sample positions): a rectangle's sides move out by delta, a triangle's edges move out along their NDC normal.
 * A bound is skipped ONLY when it lies fully outside at least one half-space of EVERY opening of its set: an opening of no
 * half-space (a degenerate one that could not be bounded) contains everything, so it is never skipped over, and an empty set
 * skips everything (nothing is visible).
 *
 * A triangle's edge half-space is the plane through the eye and the edge (the cross product of its two clip vertices), signed
 * so the third vertex is inside, so the whole triangle is inside every one of its three half-spaces whatever part of it is
 * behind the eye: no eye cut is needed, and none of the cut's long artificial edges. A triangle seen exactly edge-on (its
 * plane through the eye) has no inside to sign by and falls back to the bounding rectangle of its part in front of the eye.
 *
 * Pure: no three, no globals but the pooled arrays of an instance (one per cull configuration).
 */

/** An NDC rectangle (the same shape as doorwayRectCull.ts NdcRect). */
export interface ViewRect { x0: number; y0: number; x1: number; y1: number }

/** Clip w a triangle's part is cut at for the edge-on fallback (as doorwayRectCull.ts PUNCH_MIN_W). */
const CUT_MIN_W = 1e-5;
/** Relative size under which a determinant or a line's NDC normal counts as zero. */
const REL_EPS = 1e-12;

export class PortalViews {
  /** Half-spaces, 4 numbers each: the unit normal (nx, ny, nz) and d, inside when n.p + d >= 0. */
  private h = new Float64Array(4 * 64);
  private count = 0;
  private readonly start: number[] = [];
  private readonly len: number[] = [];

  /** Forget every opening (the arrays are kept). */
  clear(): void { this.count = 0; this.start.length = 0; this.len.length = 0; }

  /** Openings added since the last clear. */
  get openings(): number { return this.start.length; }

  /** Half-spaces of one opening (0: it contains everything). */
  planeCount(id: number): number { return this.len[id]; }

  private begin(): number { this.start.push(this.count); this.len.push(0); return this.start.length - 1; }

  /**
   * One NDC half-plane a*x + b*y + c >= 0 (interior positive), its line moved out by `delta`, as a world half-space of the
   * opening being built. A line whose NDC normal vanishes (an edge on the eye plane) constrains nothing and is dropped.
   */
  private plane(e: ArrayLike<number>, a: number, b: number, c: number, delta: number): void {
    const nrm = Math.hypot(a, b);
    if (!(nrm > REL_EPS * Math.hypot(a, b, c)) || !Number.isFinite(nrm) || !Number.isFinite(c)) return;
    const cc = c + delta * nrm;
    const nx = a * e[0] + b * e[1] + cc * e[3];
    const ny = a * e[4] + b * e[5] + cc * e[7];
    const nz = a * e[8] + b * e[9] + cc * e[11];
    const d = a * e[12] + b * e[13] + cc * e[15];
    const n = Math.hypot(nx, ny, nz);
    if (!(n > 0) || !Number.isFinite(n)) return; // a constant function: no constraint
    if (this.count * 4 + 4 > this.h.length) { const g = new Float64Array(this.h.length * 2); g.set(this.h); this.h = g; }
    const o = this.count * 4;
    this.h[o] = nx / n; this.h[o + 1] = ny / n; this.h[o + 2] = nz / n; this.h[o + 3] = d / n;
    this.count++;
    this.len[this.len.length - 1]++;
  }

  /** An opening that is a rectangle of NDC (a side that is not finite is not a constraint). Answers its id. */
  addRect(e: ArrayLike<number>, r: ViewRect, delta: number): number {
    const id = this.begin();
    if (Number.isFinite(r.x0)) this.plane(e, 1, 0, -r.x0, delta);
    if (Number.isFinite(r.x1)) this.plane(e, -1, 0, r.x1, delta);
    if (Number.isFinite(r.y0)) this.plane(e, 0, 1, -r.y0, delta);
    if (Number.isFinite(r.y1)) this.plane(e, 0, -1, r.y1, delta);
    return id;
  }

  /**
   * An opening that is a world triangle (x, y, z per vertex from `tris[t]`). Answers its id, or -1 (nothing added) when no part of
   * it is in front of the eye, because then it has no image.
   */
  addTriangle(e: ArrayLike<number>, tris: ArrayLike<number>, t: number, delta: number): number {
    const c = TRI_CLIP;
    for (let k = 0; k < 3; k++) {
      const x = tris[t + k * 3], y = tris[t + k * 3 + 1], z = tris[t + k * 3 + 2];
      c[k * 3] = e[0] * x + e[4] * y + e[8] * z + e[12];
      c[k * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      c[k * 3 + 2] = e[3] * x + e[7] * y + e[11] * z + e[15];
    }
    if (!(c[2] >= CUT_MIN_W || c[5] >= CUT_MIN_W || c[8] >= CUT_MIN_W)) return -1;
    // D = det[C0 C1 C2] = (C_i x C_j) . C_k for each cyclic edge (i, j) with third vertex k: one sign orients all three lines.
    const lx0 = c[1] * c[5] - c[2] * c[4], ly0 = c[2] * c[3] - c[0] * c[5], lz0 = c[0] * c[4] - c[1] * c[3];
    const D = lx0 * c[6] + ly0 * c[7] + lz0 * c[8];
    const scale = Math.hypot(c[0], c[1], c[2]) * Math.hypot(c[3], c[4], c[5]) * Math.hypot(c[6], c[7], c[8]);
    if (!(Math.abs(D) > REL_EPS * scale)) {
      // Edge-on (or collapsed): no inside to sign by. The bounding rectangle of the part in front of the eye is a safe opening.
      const r = TRI_RECT;
      if (!cutTriangleRect(c, r)) return -1;
      return this.addRect(e, r, delta);
    }
    const id = this.begin();
    const sg = D > 0 ? 1 : -1;
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      const ax = c[i * 3], ay = c[i * 3 + 1], aw = c[i * 3 + 2];
      const bx = c[j * 3], by = c[j * 3 + 1], bw = c[j * 3 + 2];
      this.plane(e, sg * (ay * bw - aw * by), sg * (aw * bx - ax * bw), sg * (ax * by - ay * bx), delta);
    }
    return id;
  }

  /** Whether the sphere lies fully outside opening `id` (outside at least one of its half-spaces). */
  sphereOutside(id: number, cx: number, cy: number, cz: number, r: number): boolean {
    const h = this.h;
    const end = this.start[id] + this.len[id];
    for (let k = this.start[id]; k < end; k++) {
      const o = k * 4;
      if (h[o] * cx + h[o + 1] * cy + h[o + 2] * cz + h[o + 3] < -r) return true;
    }
    return false;
  }

  /** Whether the box (or any point cloud: `n` points, x y z each) lies fully outside opening `id`. */
  cornersOutside(id: number, pts: ArrayLike<number>, n: number): boolean {
    const h = this.h;
    const end = this.start[id] + this.len[id];
    for (let k = this.start[id]; k < end; k++) {
      const o = k * 4;
      const nx = h[o], ny = h[o + 1], nz = h[o + 2], d = h[o + 3];
      let all = true;
      for (let i = 0; i < n; i++) {
        if (nx * pts[i * 3] + ny * pts[i * 3 + 1] + nz * pts[i * 3 + 2] + d >= 0) { all = false; break; }
      }
      if (all) return true;
    }
    return false;
  }

  /** The first half-space (its index within the opening) the sphere is fully outside, or -1 (a probe's answer to "which side rejected it"). */
  spherePlane(id: number, cx: number, cy: number, cz: number, r: number): number {
    const h = this.h;
    const end = this.start[id] + this.len[id];
    for (let k = this.start[id]; k < end; k++) {
      const o = k * 4;
      if (h[o] * cx + h[o + 1] * cy + h[o + 2] * cz + h[o + 3] < -r) return k - this.start[id];
    }
    return -1;
  }

  /** The first half-space (its index within the opening) every one of the `n` points is outside, or -1. */
  cornersPlane(id: number, pts: ArrayLike<number>, n: number): number {
    const h = this.h;
    const end = this.start[id] + this.len[id];
    for (let k = this.start[id]; k < end; k++) {
      const o = k * 4;
      let all = true;
      for (let i = 0; i < n; i++) {
        if (h[o] * pts[i * 3] + h[o + 1] * pts[i * 3 + 1] + h[o + 2] * pts[i * 3 + 2] + h[o + 3] >= 0) { all = false; break; }
      }
      if (all) return k - this.start[id];
    }
    return -1;
  }

  /** Whether the sphere is skipped: outside every opening of `ids` (the first `n`). An empty set skips. */
  sphereOutsideAll(ids: ArrayLike<number>, n: number, cx: number, cy: number, cz: number, r: number): boolean {
    for (let i = 0; i < n; i++) if (!this.sphereOutside(ids[i], cx, cy, cz, r)) return false;
    return true;
  }

  /** Whether the point cloud is skipped: outside every opening of `ids` (the first `n`). An empty set skips. */
  cornersOutsideAll(ids: ArrayLike<number>, n: number, pts: ArrayLike<number>, count: number): boolean {
    for (let i = 0; i < n; i++) if (!this.cornersOutside(ids[i], pts, count)) return false;
    return true;
  }
}

const TRI_CLIP = new Float64Array(9);
const TRI_RECT: ViewRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
const cutA = new Float64Array(12);

/** The NDC bounding rectangle of a clip-space triangle's part with w >= CUT_MIN_W (false: none). Zero area is kept. */
function cutTriangleRect(c: Float64Array, out: ViewRect): boolean {
  let n = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const ax = c[i * 3], ay = c[i * 3 + 1], aw = c[i * 3 + 2];
    const bx = c[j * 3], by = c[j * 3 + 1], bw = c[j * 3 + 2];
    const da = aw - CUT_MIN_W, db = bw - CUT_MIN_W;
    if (da >= 0) { cutA[n * 3] = ax; cutA[n * 3 + 1] = ay; cutA[n * 3 + 2] = aw; n++; }
    if ((da >= 0) !== (db >= 0)) {
      const s = da / (da - db);
      cutA[n * 3] = ax + (bx - ax) * s; cutA[n * 3 + 1] = ay + (by - ay) * s; cutA[n * 3 + 2] = aw + (bw - aw) * s; n++;
    }
  }
  if (n === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = cutA[i * 3 + 2];
    const x = cutA[i * 3] / w, y = cutA[i * 3 + 1] / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}
