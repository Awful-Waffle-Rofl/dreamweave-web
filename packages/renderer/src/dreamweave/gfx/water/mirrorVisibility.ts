/**
 * Enhanced water High: how much of the screen the water at the mirror height H actually covers, for the mirror's
 * visibility gate (water/mirror.ts).
 *
 * Why it exists: the H score (mirrorMath.ts scoreWaterHeights, cells / d^2) says nothing about occlusion. From the
 * Holtburg hilltop the 28 m river scores 143x the old minimum, yet the hills hide all but a quarter of a percent of the
 * screen of it, and the mirror there cost +4.7 ms render CPU for an image nobody sees (gfx-ab water-live2). An offline
 * dat scan of the three gfx-ab water scenes (terrain ray-marched, no buildings) measured visible water at 0.27%
 * (holtburg-noon), 15.0% (holtburg-river-noon) and 30.5% (coast-noon); with nothing hiding it, the Holtburg water at
 * H would cover 4.8%, so no estimate that ignores occlusion separates the cases by much.
 *
 * The estimate, per evaluation:
 * 1. projected: each water entry at H (one per block, WaterHeightSummary) is its AABB's rectangle at y = H, clipped to
 *    the view frustum in clip space; its NDC area / 4 (the screen) times its fill (cells / the cells its box spans) is
 *    its share of the screen. Summed and capped at 1.
 * 2. visible: `samples` points are placed inside the projected rectangles in proportion to their screen area, at fixed
 *    quasi-random positions (the R3 low-discrepancy sequence: deterministic, the same points for the same view), each
 *    unprojected onto the plane y = H. A sample counts when the cell there is water at H (a block's box also spans its
 *    dry cells, so this measures the fill on screen rather than assuming it is even) AND its line of sight from the
 *    camera clears the terrain heights at `steps` evenly spaced points (the last SHORE_SKIP_M before the water are not
 *    tested: the bank there stands at about H). visible = (rectangles' screen area) * (counted samples) / samples.
 * No allocation per call once the entry buffers have grown to the scene.
 */
import * as THREE from 'three';
import type { WaterBlockSummary } from './contract.js';

/** The terrain for the visibility test (water/field.ts WaterField). Where no block is loaded nothing occludes. */
export interface WaterHeightSampler {
  /** Whether the terrain surface at world (x, z) stands above y. */
  terrainAbove(x: number, z: number, y: number): boolean;
  /** The water surface height of the cell at world (x, z), or null for a dry cell. */
  waterHeightAt(x: number, z: number): number | null;
}

export interface VisibleWaterEstimate {
  /** Screen fraction the water at H would cover with nothing in front of it (0..1). */
  projected: number;
  /** `projected` scaled by the share of line-of-sight samples that reached the water (0..1). */
  visible: number;
  /** Samples placed, and how many of them landed on water at H in sight of the camera. */
  samples: number;
  clear: number;
}

/** Line-of-sight points per evaluation (fixed: the cost is bounded by samples * steps height lookups). */
export const WATER_VIS_SAMPLES = 48;
/** The fewest samples an early stop (estimate's `stopAbove`) may rest on. */
export const WATER_VIS_MIN_SAMPLES = 16;
/** Terrain heights tested along each line of sight. */
export const WATER_VIS_STEPS = 24;
/** The last metres before the water point are not tested: the bank there stands at about H. */
export const WATER_VIS_SHORE_SKIP_M = 12;
/** Terrain must stand this far above the line to block it (bilinear heights against the real triangle split). */
export const WATER_VIS_TERRAIN_MARGIN_M = 0.25;
/** Entries whose height is within this of H are the water at H (the summary merges heights within 1 cm). */
const HEIGHT_EPS = 0.011;
const CELL = 24;
/** Vertices a rectangle can have after clipping against 6 planes. */
const MAX_VERTS = 10;

// R3 sequence (the plastic-number generalisation of the golden ratio): well-spread, deterministic sample coordinates.
const PHI3 = 1.2207440846057596;
const A1 = 1 / PHI3, A2 = 1 / (PHI3 * PHI3), A3 = 1 / (PHI3 * PHI3 * PHI3);
const frac = (x: number): number => x - Math.floor(x);

export class WaterVisibilityEstimator {
  readonly samples: number;
  readonly steps: number;
  /** Per accepted entry: its clipped NDC polygon (x, y pairs), vertex count and screen share. */
  private poly = new Float64Array(64 * MAX_VERTS * 2);
  private count = new Int32Array(64);
  private weight = new Float64Array(64);
  private entries = 0;
  // Clip buffers (x, y, z, w per vertex), ping-ponged.
  private readonly ca = new Float64Array(MAX_VERTS * 4);
  private readonly cb = new Float64Array(MAX_VERTS * 4);
  private readonly inv = new THREE.Matrix4();
  private readonly v4 = new THREE.Vector4();
  private readonly near = new THREE.Vector3();
  private readonly far = new THREE.Vector3();

  constructor(opts: { samples?: number; steps?: number } = {}) {
    this.samples = opts.samples ?? WATER_VIS_SAMPLES;
    this.steps = opts.steps ?? WATER_VIS_STEPS;
  }

  /**
   * The estimate for the water at `h`, seen through `pv` (projection * view) from `cam`. `terrain` null skips the
   * line-of-sight test (visible = projected). With `stopAbove`, sampling stops once at least WATER_VIS_MIN_SAMPLES
   * samples put the estimate at or above it (the caller's decision is already made). Writes into and returns `out`.
   */
  estimate(
    summaries: Iterable<WaterBlockSummary>, h: number, pv: THREE.Matrix4, cam: THREE.Vector3,
    terrain: WaterHeightSampler | null, out: VisibleWaterEstimate, stopAbove?: number,
  ): VisibleWaterEstimate {
    this.entries = 0;
    let projected = 0, boxes = 0;
    for (const block of summaries) {
      for (const e of block.heights) {
        if (e.cells <= 0 || Math.abs(e.height - h) > HEIGHT_EPS) continue;
        const spanCells = Math.max(1, Math.round((e.max.x - e.min.x) / CELL) * Math.round((e.max.z - e.min.z) / CELL));
        const fill = Math.min(1, e.cells / spanCells);
        const area = this.clipRect(pv, e.min.x, e.max.x, e.min.z, e.max.z, h);
        if (area <= 0) continue;
        this.weight[this.entries - 1] = area / 4;
        boxes += area / 4;
        projected += (area / 4) * fill;
      }
    }
    out.projected = Math.min(1, projected);
    out.samples = 0;
    out.clear = 0;
    if (!terrain || boxes <= 0 || this.samples <= 0) { out.visible = out.projected; return out; }

    this.inv.copy(pv).invert();
    const n = this.samples;
    let clear = 0;
    let k = 0;
    for (; k < n; k++) {
      // Clearly enough already: every prefix of the R3 sequence is spread over the whole screen share, so a prefix's
      // estimate is a fair one, and open water (the costly case: every line of sight marched to the end) stops early.
      if (stopAbove !== undefined && k >= WATER_VIS_MIN_SAMPLES && boxes * (clear / k) >= stopAbove) break;
      // Which entry: by the cumulative screen share.
      let u = frac(0.5 + k * A3) * boxes;
      let ei = 0;
      for (; ei < this.entries - 1; ei++) { if (u < this.weight[ei]) break; u -= this.weight[ei]; }
      // Where in it: a fan triangle by area, then a uniform point in that triangle.
      const r1 = frac(0.5 + (k + 1) * A1), r2 = frac(0.5 + (k + 1) * A2);
      this.pointIn(ei, r1, r2);
      if (this.reaches(this.px, this.py, h, cam, terrain)) clear++;
    }
    out.samples = k;
    out.clear = clear;
    out.visible = Math.min(1, boxes * (clear / k));
    return out;
  }

  /** Clip the rectangle at y = h to the frustum; on a non-empty result store it as a new entry and return its NDC area. */
  private clipRect(pv: THREE.Matrix4, x0: number, x1: number, z0: number, z1: number, h: number): number {
    const m = pv.elements;
    let src = this.ca, dst = this.cb;
    for (let i = 0; i < 4; i++) {
      const x = i === 0 || i === 3 ? x0 : x1, z = i < 2 ? z0 : z1, o = i * 4;
      src[o] = m[0] * x + m[4] * h + m[8] * z + m[12];
      src[o + 1] = m[1] * x + m[5] * h + m[9] * z + m[13];
      src[o + 2] = m[2] * x + m[6] * h + m[10] * z + m[14];
      src[o + 3] = m[3] * x + m[7] * h + m[11] * z + m[15];
    }
    // Trivial cases first: all four corners outside one plane (rejected), or inside every plane (no clipping).
    let inside = true;
    for (let p = 0; p < 6; p++) {
      const axis = p >> 1, sign = p & 1 ? -1 : 1;
      let outs = 0;
      for (let i = 0; i < 4; i++) if (src[i * 4 + 3] + sign * src[i * 4 + axis] < 0) outs++;
      if (outs === 4) return 0;
      if (outs > 0) inside = false;
    }
    let cnt = 4;
    for (let p = 0; p < 6 && !inside; p++) {
      const axis = p >> 1, sign = p & 1 ? -1 : 1; // w + x, w - x, w + y, w - y, w + z, w - z
      let out = 0;
      for (let i = 0; i < cnt; i++) {
        const a = i * 4, b = ((i + 1) % cnt) * 4;
        const fa = src[a + 3] + sign * src[a + axis], fb = src[b + 3] + sign * src[b + axis];
        if (fa >= 0 && out < MAX_VERTS) { const o = out * 4; dst[o] = src[a]; dst[o + 1] = src[a + 1]; dst[o + 2] = src[a + 2]; dst[o + 3] = src[a + 3]; out++; }
        if ((fa >= 0) !== (fb >= 0) && out < MAX_VERTS) {
          const t = fa / (fa - fb), o = out * 4;
          for (let c = 0; c < 4; c++) dst[o + c] = src[a + c] + (src[b + c] - src[a + c]) * t;
          out++;
        }
      }
      cnt = out;
      if (cnt < 3) return 0;
      const t = src; src = dst; dst = t;
    }
    // NDC polygon and its area.
    const ei = this.entries;
    this.grow(ei + 1);
    const base = ei * MAX_VERTS * 2;
    let area = 0;
    for (let i = 0; i < cnt; i++) {
      this.poly[base + i * 2] = src[i * 4] / src[i * 4 + 3];
      this.poly[base + i * 2 + 1] = src[i * 4 + 1] / src[i * 4 + 3];
    }
    for (let i = 0; i < cnt; i++) {
      const j = (i + 1) % cnt;
      area += this.poly[base + i * 2] * this.poly[base + j * 2 + 1] - this.poly[base + j * 2] * this.poly[base + i * 2 + 1];
    }
    area = Math.abs(area) / 2;
    if (area <= 0) return 0;
    this.count[ei] = cnt;
    this.entries = ei + 1;
    return area;
  }

  private px = 0;
  private py = 0;
  /** A point (into px, py) in entry `ei`'s (convex) polygon: fan triangle chosen by area with r1, uniform inside it with (r1', r2). */
  private pointIn(ei: number, r1: number, r2: number): void {
    const base = ei * MAX_VERTS * 2, cnt = this.count[ei], p = this.poly;
    const ax = p[base], ay = p[base + 1];
    let total = 0;
    for (let i = 1; i < cnt - 1; i++) total += triArea(ax, ay, p[base + i * 2], p[base + i * 2 + 1], p[base + i * 2 + 2], p[base + i * 2 + 3]);
    let u = r1 * total, i = 1;
    for (; i < cnt - 2; i++) {
      const a = triArea(ax, ay, p[base + i * 2], p[base + i * 2 + 1], p[base + i * 2 + 2], p[base + i * 2 + 3]);
      if (u < a) { u /= a; break; }
      u -= a;
    }
    if (i === cnt - 2) {
      const a = triArea(ax, ay, p[base + i * 2], p[base + i * 2 + 1], p[base + i * 2 + 2], p[base + i * 2 + 3]);
      u = a > 0 ? Math.min(1, u / a) : 0;
    }
    const s = Math.sqrt(u), bx = p[base + i * 2], by = p[base + i * 2 + 1], cx = p[base + i * 2 + 2], cy = p[base + i * 2 + 3];
    this.px = (1 - s) * ax + s * (1 - r2) * bx + s * r2 * cx;
    this.py = (1 - s) * ay + s * (1 - r2) * by + s * r2 * cy;
  }

  /** The NDC point's ray meets y = h; is the cell there water at h, and in sight of the camera over the terrain? */
  private reaches(nx: number, ny: number, h: number, cam: THREE.Vector3, terrain: WaterHeightSampler): boolean {
    this.v4.set(nx, ny, -1, 1).applyMatrix4(this.inv); this.near.set(this.v4.x / this.v4.w, this.v4.y / this.v4.w, this.v4.z / this.v4.w);
    this.v4.set(nx, ny, 1, 1).applyMatrix4(this.inv); this.far.set(this.v4.x / this.v4.w, this.v4.y / this.v4.w, this.v4.z / this.v4.w);
    const dy = this.far.y - this.near.y;
    if (Math.abs(dy) < 1e-9) return false;
    const t = (h - this.near.y) / dy;
    const wx = this.near.x + (this.far.x - this.near.x) * t, wz = this.near.z + (this.far.z - this.near.z) * t;
    const wh = terrain.waterHeightAt(wx, wz);
    if (wh === null || Math.abs(wh - h) > HEIGHT_EPS) return false;
    const ddx = wx - cam.x, ddy = h - cam.y, ddz = wz - cam.z;
    const len = Math.hypot(ddx, ddy, ddz);
    const lastS = len > 0 ? 1 - WATER_VIS_SHORE_SKIP_M / len : 0;
    for (let j = 1; j < this.steps; j++) {
      const s = j / this.steps;
      if (s > lastS) break;
      if (terrain.terrainAbove(cam.x + ddx * s, cam.z + ddz * s, cam.y + ddy * s + WATER_VIS_TERRAIN_MARGIN_M)) return false;
    }
    return true;
  }

  private grow(n: number): void {
    if (n <= this.count.length) return;
    const cap = Math.max(n, this.count.length * 2);
    const poly = new Float64Array(cap * MAX_VERTS * 2); poly.set(this.poly); this.poly = poly;
    const count = new Int32Array(cap); count.set(this.count); this.count = count;
    const weight = new Float64Array(cap); weight.set(this.weight); this.weight = weight;
  }
}

function triArea(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
}
