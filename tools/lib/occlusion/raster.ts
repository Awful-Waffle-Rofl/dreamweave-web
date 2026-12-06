/**
 * Occlusion spike: a conservative CPU software occlusion buffer. Pure code (no three.js, no DOM), so the unit tests and the probe share it.
 *
 * Model. The buffer holds one value per SAMPLE, a k x k block of canvas pixels (k = 1: the canvas itself). A sample holds the 1/w depth of the
 * nearest occluder that covers it (larger = nearer), or 0 = not covered. An occludee (a box) is occluded only when EVERY sample of its screen
 * box is covered and the box's nearest 1/w is behind the stored value.
 *
 * Conservative on every side:
 *   - Occluder coverage is the GPU's own rule: the sample centre is inside the triangle, with top-left fill, on vertices snapped to
 *     1/256 of a canvas pixel and edge functions in exact (integer-valued double) arithmetic. Two triangles that share an edge never double
 *     cover nor leave a gap (watertight).
 *   - Occluder depth is the FARTHEST 1/w of the surface over the sample's whole footprint (centre value minus the gradient times the half cell),
 *     not the centre value: a steep surface does not claim to be nearer than it is anywhere in the cell.
 *   - A triangle is clipped to the near and far planes (and a wide guard band) in clip space before the divide, so a vertex behind the eye
 *     never reaches the rasteriser.
 *   - The occludee box is the 8 bounds corners; one corner at w <= W_EPS keeps it (no clipping of the occludee), the screen box is
 *     expanded by BOX_MARGIN_NDC, rounded outward, plus one sample on each side.
 *   - A doorway punch (the GPU writes the far depth through it) erases every sample the polygon touches, even partially, plus a 0.25 px dilation.
 *
 * Not conservative, stated: at k > 1 coverage is decided at the sample centre, so a sliver of uncovered pixels thinner than k pixels between two
 * occluders can hide inside a "covered" sample. The one-sample pad around the occludee's box bounds the error to samples outside the box.
 */

/** Vertex snap: the GPU rasterises on a 1/256 pixel grid. */
export const SUBPIXEL = 256;
/** A box corner with clip w at or below this keeps the occludee (it is at or behind the eye plane). */
export const W_EPS = 1e-4;
/** The screen box is grown by this much in NDC (both axes) before it is rounded outward. */
export const BOX_MARGIN_NDC = 0.02;
/** Extra samples around the outward-rounded box. */
export const BOX_PAD_SAMPLES = 1;
/** The box's nearest 1/w must be below the stored depth by this relative amount to count as behind. */
export const BEHIND_REL = 1e-5;
/** Clip-space guard band: x and y are clipped at |x| <= GUARD * w so snapped coordinates stay exact in doubles. */
const GUARD = 4;
/** Punch erase dilation in canvas pixels. */
export const ERASE_DILATE_PX = 0.25;

/** Which faces a material draws: 0 both, 1 front faces only (three FrontSide), 2 back faces only (BackSide). */
export type CullMode = 0 | 1 | 2;

/** Knobs the mutation proofs flip. */
export interface RasterRules {
  /** Occluder depth is the farthest over the sample footprint (true) or the centre value (false). */
  farthestDepth: boolean;
  /** Occludee box margin in NDC. */
  marginNdc: number;
  /** Extra samples around the box. */
  padSamples: number;
  /** Punch erase covers every touched sample (true) or only samples whose centre is inside (false). */
  conservativeErase: boolean;
  /**
   * Exploratory, NOT part of the spec'd test (0 there): the occludee's nearest view depth is pushed this many world units away before the
   * "behind" comparison, because an interior cell's walls sit on the building shell's surface and its nearest corner lies at the shell's depth, not behind it.
   */
  depthBiasM: number;
}
export const DEFAULT_RULES: RasterRules = { farthestDepth: true, marginNdc: BOX_MARGIN_NDC, padSamples: BOX_PAD_SAMPLES, conservativeErase: true, depthBiasM: 0 };

export class OcclusionBuffer {
  readonly width: number;
  readonly height: number;
  readonly k: number;
  readonly sw: number;
  readonly sh: number;
  readonly depth: Float32Array;
  /** Test aid: how many triangles covered each sample (null unless asked for). */
  readonly hits: Uint8Array | null;
  rules: RasterRules = DEFAULT_RULES;
  /**
   * The camera draws through the CORE.18 world mirror (projection negates clip x): the renderer inverts its front-face test for it
   * (scene/WorldMirror.ts installMirrorAwareCulling), so GL's front face is the CLOCKWISE triangle in NDC. Set per frame from the camera.
   */
  mirrored = false;
  /** Triangles that reached the fill stage (after clipping and culling). */
  trianglesFilled = 0;
  constructor(width: number, height: number, k = 1, trackHits = false) {
    if (!(k >= 1) || !Number.isInteger(k)) throw new Error(`scale k must be a positive integer, got ${k}`);
    this.width = width; this.height = height; this.k = k;
    this.sw = Math.ceil(width / k); this.sh = Math.ceil(height / k);
    this.depth = new Float32Array(this.sw * this.sh);
    this.hits = trackHits ? new Uint8Array(this.sw * this.sh) : null;
  }
  clear(): void { this.depth.fill(0); if (this.hits) this.hits.fill(0); this.trianglesFilled = 0; }
  /** Covered samples. */
  coveredCount(): number { let n = 0; const d = this.depth; for (let i = 0; i < d.length; i++) if (d[i] > 0) n++; return n; }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Clipping

const MAX_POLY = 12;
const polyA = new Float64Array(MAX_POLY * 4);
const polyB = new Float64Array(MAX_POLY * 4);

/** Signed distance of clip vertex (x, y, z, w) to plane p (0 near, 1 far, 2..5 the guard band); >= 0 is inside. */
function planeDist(p: number, x: number, y: number, z: number, w: number): number {
  switch (p) {
    case 0: return z + w;
    case 1: return w - z;
    case 2: return GUARD * w + x;
    case 3: return GUARD * w - x;
    case 4: return GUARD * w + y;
    default: return GUARD * w - y;
  }
}

/**
 * Clip the polygon in `src` (n vertices, x y z w each) against the six planes. Returns [array, count] in polyA / polyB; count 0 = nothing left.
 * The returned array is one of the two module scratch buffers: use it before the next call.
 */
function clipPolygon(src: Float64Array, n: number): { out: Float64Array; n: number } {
  let a = src, an = n;
  let useA = true;
  for (let p = 0; p < 6; p++) {
    const dst = useA ? polyA : polyB;
    let dn = 0;
    for (let i = 0; i < an; i++) {
      const j = i + 1 === an ? 0 : i + 1;
      const ix = a[i * 4], iy = a[i * 4 + 1], iz = a[i * 4 + 2], iw = a[i * 4 + 3];
      const jx = a[j * 4], jy = a[j * 4 + 1], jz = a[j * 4 + 2], jw = a[j * 4 + 3];
      const di = planeDist(p, ix, iy, iz, iw), dj = planeDist(p, jx, jy, jz, jw);
      if (di >= 0) { dst[dn * 4] = ix; dst[dn * 4 + 1] = iy; dst[dn * 4 + 2] = iz; dst[dn * 4 + 3] = iw; dn++; }
      if ((di >= 0) !== (dj >= 0)) {
        const t = di / (di - dj);
        dst[dn * 4] = ix + (jx - ix) * t; dst[dn * 4 + 1] = iy + (jy - iy) * t; dst[dn * 4 + 2] = iz + (jz - iz) * t; dst[dn * 4 + 3] = iw + (jw - iw) * t;
        dn++;
      }
      if (dn >= MAX_POLY - 1) break;
    }
    if (dn < 3) return { out: dst, n: 0 };
    a = dst; an = dn; useA = !useA;
  }
  return { out: a, n: an };
}

const triIn = new Float64Array(12);
const sx = new Float64Array(MAX_POLY);
const sy = new Float64Array(MAX_POLY);
const siw = new Float64Array(MAX_POLY);

/** True when every vertex is inside every plane (the common case: no clipping needed). */
function allInside(c: Float64Array): boolean {
  for (let v = 0; v < 3; v++) {
    const x = c[v * 4], y = c[v * 4 + 1], z = c[v * 4 + 2], w = c[v * 4 + 3];
    if (z + w < 0 || w - z < 0 || GUARD * w + x < 0 || GUARD * w - x < 0 || GUARD * w + y < 0 || GUARD * w - y < 0) return false;
  }
  return true;
}

/** True when all three vertices are outside the same plane. */
function allOutsideOnePlane(c: Float64Array): boolean {
  for (let p = 0; p < 6; p++) {
    if (planeDist(p, c[0], c[1], c[2], c[3]) < 0 && planeDist(p, c[4], c[5], c[6], c[7]) < 0 && planeDist(p, c[8], c[9], c[10], c[11]) < 0) return true;
  }
  return false;
}

/**
 * Rasterise one triangle given in CLIP space (12 numbers: x y z w per vertex, three.js / GL clip coordinates: x right, y up, z in [-w, w]).
 * `cull` says which faces are drawn; the facing is decided on the snapped screen triangle, front = counter-clockwise in NDC (y up), or clockwise when buf.mirrored.
 */
export function rasterClipTriangle(buf: OcclusionBuffer, c: Float64Array, cull: CullMode): void {
  if (allOutsideOnePlane(c)) return;
  if (allInside(c)) { projectAndFill(buf, c, 3, cull); return; }
  const r = clipPolygon(c, 3);
  if (r.n >= 3) projectAndFill(buf, r.out, r.n, cull);
}

/** Divide, snap to the sub-pixel grid and fill the fan of an n-gon. */
function projectAndFill(buf: OcclusionBuffer, p: Float64Array, n: number, cull: CullMode): void {
  const W = buf.width, H = buf.height;
  for (let i = 0; i < n; i++) {
    const w = p[i * 4 + 3];
    const inv = 1 / w;
    sx[i] = Math.round((p[i * 4] * inv * 0.5 + 0.5) * W * SUBPIXEL);
    sy[i] = Math.round((0.5 - p[i * 4 + 1] * inv * 0.5) * H * SUBPIXEL);
    siw[i] = inv;
  }
  for (let i = 1; i + 1 < n; i++) fillSnapped(buf, sx[0], sy[0], sx[i], sy[i], sx[i + 1], sy[i + 1], siw[0], siw[i], siw[i + 1], cull);
}

/**
 * Fill one snapped triangle. Coordinates are integers in 1/256 canvas pixels, y down. `cull` is applied here: a clockwise triangle on screen
 * (y down) is counter-clockwise in NDC, which is a front face (a back face when buf.mirrored).
 */
export function fillSnapped(buf: OcclusionBuffer, X0: number, Y0: number, X1: number, Y1: number, X2: number, Y2: number, iw0: number, iw1: number, iw2: number, cull: CullMode): void {
  let area2 = (X1 - X0) * (Y2 - Y0) - (Y1 - Y0) * (X2 - X0);
  if (area2 === 0) return;
  const front = (area2 < 0) !== buf.mirrored;
  if (cull === 1 && !front) return;
  if (cull === 2 && front) return;
  if (area2 < 0) { // orient so the interior has E >= 0 on every edge
    let t = X1; X1 = X2; X2 = t; t = Y1; Y1 = Y2; Y2 = t; const u = iw1; iw1 = iw2; iw2 = u;
    area2 = -area2;
  }
  const k = buf.k, sw = buf.sw, sh = buf.sh;
  const s = k * (SUBPIXEL / 2); // half a sample in snapped units: the sample centre of cell i is (2i+1) * s
  const cell = 2 * s;
  const minX = Math.min(X0, X1, X2), maxX = Math.max(X0, X1, X2), minY = Math.min(Y0, Y1, Y2), maxY = Math.max(Y0, Y1, Y2);
  let jLo = Math.max(0, Math.floor(minY / cell - 0.5) - 1), jHi = Math.min(sh - 1, Math.ceil(maxY / cell - 0.5) + 1);
  const iLo0 = Math.max(0, Math.floor(minX / cell - 0.5) - 1), iHi0 = Math.min(sw - 1, Math.ceil(maxX / cell - 0.5) + 1);
  if (jLo > jHi || iLo0 > iHi0) return;
  buf.trianglesFilled++;
  // Edges p -> q: E(P) = dx * (Py - yp) - dy * (Px - xp); inside when E >= 0; the edge owns its boundary when it is a left edge (dy < 0) or a top edge (dy == 0, dx > 0).
  const ex = [X0, X1, X2], ey = [Y0, Y1, Y2];
  const dxs = [X1 - X0, X2 - X1, X0 - X2], dys = [Y1 - Y0, Y2 - Y1, Y0 - Y2];
  const bias = [0, 0, 0];
  for (let e = 0; e < 3; e++) bias[e] = dys[e] < 0 || (dys[e] === 0 && dxs[e] > 0) ? 0 : 1;
  // Depth plane: iw(P) = iw0 + gX * (Px - X0) + gY * (Py - Y0).
  const gX = ((iw1 - iw0) * (Y2 - Y0) - (iw2 - iw0) * (Y1 - Y0)) / area2;
  const gY = ((iw2 - iw0) * (X1 - X0) - (iw1 - iw0) * (X2 - X0)) / area2;
  const half = buf.rules.farthestDepth ? (Math.abs(gX) + Math.abs(gY)) * s : 0;
  const depth = buf.depth, hits = buf.hits;
  const stepD = gX * cell;
  for (let j = jLo; j <= jHi; j++) {
    const Py = (2 * j + 1) * s;
    let lo = iLo0, hi = iHi0;
    for (let e = 0; e < 3 && lo <= hi; e++) {
      // E(i) = base + m * i, with Px = (2i + 1) * s
      const dx = dxs[e], dy = dys[e];
      const c0 = dx * (Py - ey[e]) + dy * ex[e];
      const base = c0 - dy * s;
      const m = -2 * dy * s;
      const b = bias[e];
      if (m === 0) { if (base < b) { lo = hi + 1; } continue; }
      if (m > 0) {
        let i0 = Math.ceil((b - base) / m);
        while (base + m * (i0 - 1) >= b) i0--;
        while (base + m * i0 < b) i0++;
        if (i0 > lo) lo = i0;
      } else {
        let i1 = Math.floor((b - base) / m);
        while (base + m * (i1 + 1) >= b) i1++;
        while (base + m * i1 < b) i1--;
        if (i1 < hi) hi = i1;
      }
    }
    if (lo > hi) continue;
    let d = iw0 + gX * ((2 * lo + 1) * s - X0) + gY * (Py - Y0) - half;
    let idx = j * sw + lo;
    for (let i = lo; i <= hi; i++, idx++, d += stepD) {
      if (d > depth[idx]) depth[idx] = d;
      if (hits !== null && hits[idx] < 255) hits[idx]++;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Meshes

/** A world-space triangle soup an occluder frame rasterises. `pos` is xyz per vertex; `idx` indexes triples (null: consecutive vertices). */
export interface OccluderMesh {
  tag: string;
  pos: Float32Array;
  idx: Uint16Array | Uint32Array | null;
  cull: CullMode;
}

let clipScratch = new Float64Array(0);

/** Rasterise a mesh with the 4x4 column-major view-projection matrix (three.js Matrix4.elements order). Returns the triangles submitted. */
export function rasterizeMesh(buf: OcclusionBuffer, mesh: OccluderMesh, vp: ArrayLike<number>): number {
  const nv = mesh.pos.length / 3;
  if (clipScratch.length < nv * 4) clipScratch = new Float64Array(nv * 4 + 4096);
  const cs = clipScratch, pos = mesh.pos;
  const m0 = vp[0], m1 = vp[1], m2 = vp[2], m3 = vp[3], m4 = vp[4], m5 = vp[5], m6 = vp[6], m7 = vp[7], m8 = vp[8], m9 = vp[9], m10 = vp[10], m11 = vp[11], m12 = vp[12], m13 = vp[13], m14 = vp[14], m15 = vp[15];
  for (let v = 0, o = 0, q = 0; v < nv; v++, o += 3, q += 4) {
    const x = pos[o], y = pos[o + 1], z = pos[o + 2];
    cs[q] = m0 * x + m4 * y + m8 * z + m12;
    cs[q + 1] = m1 * x + m5 * y + m9 * z + m13;
    cs[q + 2] = m2 * x + m6 * y + m10 * z + m14;
    cs[q + 3] = m3 * x + m7 * y + m11 * z + m15;
  }
  const idx = mesh.idx;
  const nt = idx ? idx.length / 3 : nv / 3;
  for (let t = 0; t < nt; t++) {
    const a = (idx ? idx[t * 3] : t * 3) * 4, b = (idx ? idx[t * 3 + 1] : t * 3 + 1) * 4, c = (idx ? idx[t * 3 + 2] : t * 3 + 2) * 4;
    triIn[0] = cs[a]; triIn[1] = cs[a + 1]; triIn[2] = cs[a + 2]; triIn[3] = cs[a + 3];
    triIn[4] = cs[b]; triIn[5] = cs[b + 1]; triIn[6] = cs[b + 2]; triIn[7] = cs[b + 3];
    triIn[8] = cs[c]; triIn[9] = cs[c + 1]; triIn[10] = cs[c + 2]; triIn[11] = cs[c + 3];
    rasterClipTriangle(buf, triIn, mesh.cull);
  }
  return nt;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Doorway punch

const eraseVerts = new Float64Array(MAX_POLY * 4);

/**
 * Erase the samples a doorway punch polygon (clip-space triangle) touches, even partially: the GPU writes the far depth through the punch, so
 * whatever was covered there before (terrain) is no longer an occluder. With rules.conservativeErase false only samples whose centre is inside are
 * erased (mutation proof: that leaves slivers covered).
 */
export function eraseClipTriangle(buf: OcclusionBuffer, c: Float64Array): void {
  if (allOutsideOnePlane(c)) return;
  let p: Float64Array = c, n = 3;
  if (!allInside(c)) { const r = clipPolygon(c, 3); p = r.out; n = r.n; if (n < 3) return; }
  const W = buf.width, H = buf.height;
  for (let i = 0; i < n; i++) {
    const inv = 1 / p[i * 4 + 3];
    eraseVerts[i * 2] = (p[i * 4] * inv * 0.5 + 0.5) * W;
    eraseVerts[i * 2 + 1] = (0.5 - p[i * 4 + 1] * inv * 0.5) * H;
  }
  for (let i = 1; i + 1 < n; i++) eraseScreenTriangle(buf, eraseVerts[0], eraseVerts[1], eraseVerts[i * 2], eraseVerts[i * 2 + 1], eraseVerts[i * 2 + 2], eraseVerts[i * 2 + 3]);
}

/** Erase every triangle of a punch mesh (world-space vertices, consecutive triples) with the view-projection matrix `vp`. */
export function erasePunchMesh(buf: OcclusionBuffer, mesh: OccluderMesh, vp: ArrayLike<number>): void {
  const pos = mesh.pos;
  const n = Math.floor(pos.length / 9);
  const c = eraseTri;
  for (let t = 0; t < n; t++) {
    for (let v = 0; v < 3; v++) {
      const o = t * 9 + v * 3, q = v * 4;
      const x = pos[o], y = pos[o + 1], z = pos[o + 2];
      c[q] = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
      c[q + 1] = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
      c[q + 2] = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
      c[q + 3] = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    }
    eraseClipTriangle(buf, c);
  }
}
const eraseTri = new Float64Array(12);

/** Erase for a triangle in unsnapped canvas pixel coordinates (y down). */
export function eraseScreenTriangle(buf: OcclusionBuffer, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number): void {
  const k = buf.k;
  const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if (area === 0) return;
  if (area < 0) { let t = x1; x1 = x2; x2 = t; t = y1; y1 = y2; y2 = t; }
  const conservative = buf.rules.conservativeErase;
  const dil = conservative ? ERASE_DILATE_PX : 0;
  const ex = [x0, x1, x2], ey = [y0, y1, y2];
  const dx = [x1 - x0, x2 - x1, x0 - x2], dy = [y1 - y0, y2 - y1, y0 - y2];
  const len = [Math.hypot(dx[0], dy[0]), Math.hypot(dx[1], dy[1]), Math.hypot(dx[2], dy[2])];
  const iLo = Math.max(0, Math.floor((Math.min(x0, x1, x2) - dil) / k)), iHi = Math.min(buf.sw - 1, Math.floor((Math.max(x0, x1, x2) + dil) / k));
  const jLo = Math.max(0, Math.floor((Math.min(y0, y1, y2) - dil) / k)), jHi = Math.min(buf.sh - 1, Math.floor((Math.max(y0, y1, y2) + dil) / k));
  const depth = buf.depth;
  for (let j = jLo; j <= jHi; j++) {
    for (let i = iLo; i <= iHi; i++) {
      let touched = true;
      for (let e = 0; e < 3 && touched; e++) {
        if (len[e] === 0) continue;
        // E = dx*(Py - yp) - dy*(Px - xp), interior E >= 0. Conservative: the cell corner that maximises E; centre-only: the centre.
        let px: number, py: number;
        if (conservative) { px = dy[e] > 0 ? i * k : (i + 1) * k; py = dx[e] > 0 ? (j + 1) * k : j * k; }
        else { px = (i + 0.5) * k; py = (j + 0.5) * k; }
        const E = dx[e] * (py - ey[e]) - dy[e] * (px - ex[e]);
        if (E / len[e] < -dil) touched = false;
      }
      if (touched) depth[j * buf.sw + i] = 0;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Occludee test

const nearestOut = { nearest: 0 };

/**
 * Is the box [min, max] (in the local space `mvp` takes to clip space; column-major) hidden by the buffer? true = occluded. Any corner at w <= W_EPS keeps it.
 * The box is the 8 corners, never clipped.
 */
export function boxOccluded(buf: OcclusionBuffer, mvp: ArrayLike<number>, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
  let nx0 = Infinity, nx1 = -Infinity, ny0 = Infinity, ny1 = -Infinity, nearest = 0;
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? maxX : minX, y = c & 2 ? maxY : minY, z = c & 4 ? maxZ : minZ;
    const w = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
    if (!(w > W_EPS)) return false;
    const inv = 1 / w;
    const nx = (mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12]) * inv;
    const ny = (mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13]) * inv;
    if (nx < nx0) nx0 = nx; if (nx > nx1) nx1 = nx;
    if (ny < ny0) ny0 = ny; if (ny > ny1) ny1 = ny;
    if (inv > nearest) nearest = inv;
  }
  nearestOut.nearest = nearest;
  const r = buf.rules;
  const m = r.marginNdc;
  const k = buf.k;
  // NDC -> canvas pixels (y down) -> samples, rounded outward, plus the pad.
  const px0 = ((nx0 - m) * 0.5 + 0.5) * buf.width, px1 = ((nx1 + m) * 0.5 + 0.5) * buf.width;
  const py0 = (0.5 - (ny1 + m) * 0.5) * buf.height, py1 = (0.5 - (ny0 - m) * 0.5) * buf.height;
  const i0 = Math.max(0, Math.floor(px0 / k) - r.padSamples), i1 = Math.min(buf.sw - 1, Math.floor(px1 / k) + r.padSamples);
  const j0 = Math.max(0, Math.floor(py0 / k) - r.padSamples), j1 = Math.min(buf.sh - 1, Math.floor(py1 / k) + r.padSamples);
  if (i0 > i1 || j0 > j1) return false; // wholly off screen: not this test's call
  const depth = buf.depth, sw = buf.sw;
  const lim = 1 - BEHIND_REL;
  const nearestB = r.depthBiasM > 0 ? 1 / (1 / nearest + r.depthBiasM) : nearest;
  const need = nearestB / lim; // stored must exceed this
  for (let j = j0; j <= j1; j++) {
    let idx = j * sw + i0;
    for (let i = i0; i <= i1; i++, idx++) {
      if (!(depth[idx] > need)) return false;
    }
  }
  return true;
}

/**
 * The same test on a box cut into `slices` slabs along the local axis that spans the most screen. Each slab brings its own nearest 1/w and its own
 * screen box, so a wall that recedes across the box no longer has to be behind the box's single nearest corner. Not part of the spec'd test: an
 * exploratory variant (the spike reports both). Every slab must be occluded; the corner rule applies to the whole box first.
 */
export function boxOccludedSliced(buf: OcclusionBuffer, mvp: ArrayLike<number>, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, slices: number): boolean {
  if (slices <= 1) return boxOccluded(buf, mvp, minX, minY, minZ, maxX, maxY, maxZ);
  // Screen span of each local axis, from the corner (min) to its neighbour along the axis; any corner at or behind the eye keeps the box.
  let best = 0, bestSpan = -1;
  const lo = [minX, minY, minZ], hi = [maxX, maxY, maxZ];
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? maxX : minX, y = c & 2 ? maxY : minY, z = c & 4 ? maxZ : minZ;
    if (!(mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15] > W_EPS)) return false;
  }
  const proj = (x: number, y: number, z: number): [number, number] => {
    const inv = 1 / (mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15]);
    return [(mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12]) * inv, (mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13]) * inv];
  };
  const o = proj(minX, minY, minZ);
  for (let a = 0; a < 3; a++) {
    const e = proj(a === 0 ? maxX : minX, a === 1 ? maxY : minY, a === 2 ? maxZ : minZ);
    const span = Math.hypot(e[0] - o[0], e[1] - o[1]);
    if (span > bestSpan) { bestSpan = span; best = a; }
  }
  for (let s = 0; s < slices; s++) {
    const a0 = lo[best] + ((hi[best] - lo[best]) * s) / slices, a1 = lo[best] + ((hi[best] - lo[best]) * (s + 1)) / slices;
    const l = [minX, minY, minZ], h = [maxX, maxY, maxZ];
    l[best] = a0; h[best] = a1;
    if (!boxOccluded(buf, mvp, l[0], l[1], l[2], h[0], h[1], h[2])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Small matrix helpers (column-major 4x4, three.js order)

/** out = a * b */
export function mul4(out: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}
