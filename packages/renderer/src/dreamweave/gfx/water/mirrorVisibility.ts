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
 *    tested: the bank there stands at about H). visible = (rectangles' screen area) * (counted samples) / samples,
 *    and projected is recomputed the same way from the samples on water at H, in sight or not (so visible <= projected:
 *    the fill-weighted area of step 1, an even-spread assumption, could read lower than the sampled visible share).
 * 3. borderline top-up (optional `refine`, the mirror's WATER_MIRROR_REFINE): when the visible share after the base
 *    samples is under `refine.below`, sampling continues along the same sequence until one sample is worth at most
 *    `refine.perSample` of the screen and at least `refine.minSamples` are taken, capped at WATER_VIS_MAX_SAMPLES.
 *    Each sample is worth boxes / k, and thin water in large block boxes (a river crossing blocks corner to corner,
 *    seen at a grazing angle) made that as coarse as the thresholds themselves. The early stop (`stopAbove`) can still
 *    end the top-up before it reaches `minSamples`: the plain stop only past WATER_VIS_MIN_SAMPLES (above the base
 *    samples, so it never pre-empts the base estimate), and the open-water stop (half the samples in sight) already at
 *    WATER_VIS_OPEN_STOP_SAMPLES, which does end the base estimate early.
 * No allocation per call once the entry buffers have grown to the scene. Cost (the mirror's gate timing test): the
 * entries are flat arrays (WaterEntryTable, reloaded only on a field change), the entries at H are kept until H or
 * the table changes, each rectangle is tested against the six clip planes by its centre and half extents before any
 * clipping (most of a radius-25 field is rejected there), and only the planes it straddles clip it.
 */
import * as THREE from 'three';
import type { WaterBlockSummary } from './contract.js';
import { heightKey, type MirrorHeightScore } from './mirrorMath.js';

/** The terrain for the visibility test (water/field.ts WaterField). Where no block is loaded nothing occludes. */
export interface WaterHeightSampler {
  /** Whether the terrain surface at world (x, z) stands above y. */
  terrainAbove(x: number, z: number, y: number): boolean;
  /** The water surface height of the cell at world (x, z), or null for a dry cell. */
  waterHeightAt(x: number, z: number): number | null;
}

export interface VisibleWaterEstimate {
  /**
   * Screen fraction the water at H would cover with nothing in front of it (0..1): with terrain, the share of samples
   * that land on water at H; without, the fill-weighted area of the clipped rectangles.
   */
  projected: number;
  /** The screen fraction of water at H in sight over the terrain (0..1): never more than `projected`. */
  visible: number;
  /** Samples placed, how many landed on water at H, and how many of those are in sight of the camera. */
  samples: number;
  water: number;
  clear: number;
}

/** Line-of-sight points per evaluation (fixed: the cost is bounded by samples * steps height lookups). */
export const WATER_VIS_SAMPLES = 48;
/**
 * The most samples a borderline estimate may top up to (see `refine`). The resolution rule asks for boxShare / (OFF / 2)
 * samples; at a grazing river view the block boxes cover about half the screen (offline holtburg-river-night: 53%, which
 * asks for 177). 192 keeps full resolution for boxes up to 192 x 0.003 = 57.6% of the screen; past that a sample is worth
 * a little more than half the off threshold. Cost: the typical borderline view (most samples dry, so their line of sight
 * is never marched) measured 48 samples 0.006 ms, 192 samples 0.018 ms median. Since the mirror's top-up always runs to
 * this cap (WATER_MIRROR_REFINE.minSamples), the gate's thin-river timing test roughly doubled: medians 0.016 ms at
 * radius 8 and 0.017 ms at radius 25 with the per-sample rule alone, 0.028-0.048 ms and 0.029-0.052 ms with the cap
 * (vitest, a loaded machine). The worst case is a lake hidden behind a
 * wall near its shore: every sample is water, none is visible, so the top-up runs to the cap and every line of sight
 * marches nearly all WATER_VIS_STEPS steps before the wall stops it: 0.094 ms median for one evaluation at radius 8 under
 * plain tsx, 0.21-0.23 ms under vitest (verify-dreamweave-gfx-water-mirror.ts, hidden lake timing). It is paid only on a
 * frame the camera moved, and only while the view stays that way.
 */
export const WATER_VIS_MAX_SAMPLES = 192;
/**
 * The fewest samples an early stop (estimate's `stopAbove`) may rest on. Above WATER_VIS_SAMPLES on purpose: a short
 * prefix that happens to read high (20 samples put a coast view whose true share was 0.59% at 2.02%) stopped there,
 * turned the gate on, and skipped the top-up entirely. With 16, a 360 degree turn at the coast (0xE8D2, feet at
 * (12, 12), verify-dreamweave-gfx-water-gate-dats.ts) toggled the gate 48 times against the truth's 4; 48 left 8 to 14
 * on the measured views and pitches, and 64 matched estimating with no early stop at all on every one of them (8 at
 * that view). Open water keeps its cheap stop through WATER_VIS_OPEN_STOP_SAMPLES.
 */
export const WATER_VIS_MIN_SAMPLES = 64;
/**
 * The early stop for open water: after this many samples, the stop may fire when at least half of them are water in
 * sight. A prefix that reads high from a few lucky samples (the coast case above) has few clear ones, so it cannot
 * stop here. Without it, the gate's open-sea timing about doubled (radius 8 round medians 0.023-0.038 ms with a
 * 16-sample stop, 0.052-0.084 ms with every view held to 64 or the base 48); the measured coast, Holtburg and river
 * turns toggle exactly as often with it as without it.
 */
export const WATER_VIS_OPEN_STOP_SAMPLES = 16;
/**
 * Terrain heights tested along each line of sight. Fixed, not scaled by distance: a 4 km line at radius 25 is tested
 * every 170 m and can miss a ridge narrower than that, which errs toward rendering (a missed ridge reads as clear).
 * Scaling the count with distance would multiply the cost of exactly the long lines that dominate at radius 25, and
 * the offline accuracy (holtburg-noon, river, coast) was measured at 24.
 */
export const WATER_VIS_STEPS = 24;
/** The last metres before the water point are not tested: the bank there stands at about H. */
export const WATER_VIS_SHORE_SKIP_M = 12;
/** Terrain must stand this far above the line to block it (bilinear heights against the real triangle split). */
export const WATER_VIS_TERRAIN_MARGIN_M = 0.25;
/** Entries whose height is within this of H are the water at H (the summary merges heights within 1 cm). */
const HEIGHT_EPS = 0.011;
const CELL = 24;
/** A sample's outcome: the point is not water at H; water hidden by the terrain; water in sight. */
const DRY = 0, HIDDEN = 1, CLEAR = 2;
/** Vertices a rectangle can have after clipping against 6 planes. */
const MAX_VERTS = 10;

// R3 sequence (the plastic-number generalisation of the golden ratio): well-spread, deterministic sample coordinates.
const PHI3 = 1.2207440846057596;
const A1 = 1 / PHI3, A2 = 1 / (PHI3 * PHI3), A3 = 1 / (PHI3 * PHI3 * PHI3);
const frac = (x: number): number => x - Math.floor(x);

const grow64 = (a: Float64Array<ArrayBuffer>, n: number): Float64Array<ArrayBuffer> => {
  if (n <= a.length) return a;
  const b = new Float64Array(Math.max(n, a.length * 2)); b.set(a); return b;
};

/**
 * Every water entry of the summaries as flat arrays, for the mirror's per-evaluation work: the summaries hold every
 * loaded block (2601 at radius 25), and walking their objects (and asking the field for them) was most of the cost.
 * The mirror reloads it only when the field's version changes. `score` is mirrorMath.ts scoreWaterHeights over it.
 */
export class WaterEntryTable {
  n = 0;
  /** Bumped by every load: the estimator's cache of the entries at H is keyed on it. */
  loads = 0;
  x0 = new Float64Array(64);
  x1 = new Float64Array(64);
  z0 = new Float64Array(64);
  z1 = new Float64Array(64);
  h = new Float64Array(64);
  cells = new Float64Array(64);
  private readonly acc: { height: number; score: number; key: number }[] = [];
  private readonly pa = new Float64Array(6);
  private readonly pb = new Float64Array(6);
  private readonly pc = new Float64Array(6);
  private readonly pk = new Float64Array(6);

  /** Flatten the entries with water (cells > 0), in iteration order. */
  load(summaries: Iterable<WaterBlockSummary>): this {
    let n = 0;
    for (const block of summaries) {
      for (const e of block.heights) {
        if (e.cells <= 0) continue;
        if (n === this.x0.length) {
          this.x0 = grow64(this.x0, n + 1); this.x1 = grow64(this.x1, n + 1); this.z0 = grow64(this.z0, n + 1);
          this.z1 = grow64(this.z1, n + 1); this.h = grow64(this.h, n + 1); this.cells = grow64(this.cells, n + 1);
        }
        this.x0[n] = e.min.x; this.x1[n] = e.max.x; this.z0[n] = e.min.z; this.z1[n] = e.max.z;
        this.h[n] = e.height; this.cells[n] = e.cells;
        n++;
      }
    }
    this.n = n;
    this.loads++;
    return this;
  }

  /**
   * scoreWaterHeights (mirrorMath.ts) for the frustum of `pv`: per height, the sum of cells / max(d, minD)^2 over the
   * entries in view, sorted highest first (ties: lower height first). The frustum test is the same one (a box against
   * each plane by its farthest corner), here on the flat rectangle at the entry's height.
   */
  score(pv: THREE.Matrix4, cam: THREE.Vector3, minD: number): MirrorHeightScore[] {
    const m = pv.elements, pa = this.pa, pb = this.pb, pc = this.pc, pk = this.pk;
    // Plane p (w + x, w - x, w + y, w - y, w + z, w - z) at world (x, y, z): pa * x + pc * y + pb * z + pk.
    for (let p = 0; p < 6; p++) {
      const axis = p >> 1, sign = p & 1 ? -1 : 1;
      pa[p] = m[3] + sign * m[axis]; pc[p] = m[7] + sign * m[4 + axis]; pb[p] = m[11] + sign * m[8 + axis]; pk[p] = m[15] + sign * m[12 + axis];
    }
    const acc = this.acc;
    acc.length = 0;
    for (let i = 0; i < this.n; i++) {
      const x0 = this.x0[i], x1 = this.x1[i], z0 = this.z0[i], z1 = this.z1[i], y = this.h[i];
      const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, ex = (x1 - x0) / 2, ez = (z1 - z0) / 2;
      let out = false;
      for (let p = 0; p < 6; p++) {
        if (pa[p] * cx + pb[p] * cz + pc[p] * y + pk[p] + Math.abs(pa[p]) * ex + Math.abs(pb[p]) * ez < 0) { out = true; break; }
      }
      if (out) continue;
      const dx = Math.max(x0 - cam.x, 0, cam.x - x1), dy = y - cam.y, dz = Math.max(z0 - cam.z, 0, cam.z - z1);
      const d = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), minD);
      const add = this.cells[i] / (d * d), k = heightKey(y);
      let j = 0;
      while (j < acc.length && acc[j].key !== k) j++;
      if (j < acc.length) acc[j].score += add; else acc.push({ height: y, score: add, key: k });
    }
    return acc.map((a) => ({ height: a.height, score: a.score })).sort((a, b) => b.score - a.score || a.height - b.height);
  }
}

/**
 * The borderline top-up of estimate(): when the visible estimate after the base samples is under `below`, sampling
 * continues until one sample is worth at most `perSample` of the screen (the mirror passes 2 x its on threshold and half
 * its off threshold, water/mirror.ts WATER_MIRROR_REFINE).
 *
 * The early stop (`stopAbove`) stays active during the top-up: once the running estimate reaches it, past
 * WATER_VIS_MIN_SAMPLES samples, sampling ends with fewer samples than the top-up asked for, so it can pre-empt
 * `minSamples`. The mirror's stopAbove is 2 x the on threshold, where the gate is on either way, as long as the prefix
 * the stop rests on is long enough to be trusted (WATER_VIS_MIN_SAMPLES). Measured in review: 0 false "on" over 453 thin-river views, and the DAT yaw sweep
 * toggles once, as the truth does.
 */
export interface WaterVisRefine {
  readonly below: number;
  readonly perSample: number;
  /**
   * The fewest samples a borderline estimate rests on, whatever `perSample` asks for (capped at WATER_VIS_MAX_SAMPLES;
   * the early stop can end it sooner, see above). `perSample` bounds what ONE sample is worth, but not the sampling
   * noise: a far lake seen over broken hills (offline at 42.3N 33.3E, Holtburg, radius 15) has its block boxes at about
   * 8% of the screen, so `perSample` asks for only 26 samples and the base 48 stand, and the count of clear samples
   * varies by about as much as the gate's whole hysteresis band (0.6% to 1%). Over the DAT test's 60 degree turn there
   * (verify-dreamweave-gfx-water-gate-dats.ts) a 4096-sample estimate held 1.04% to 2.43% and never crossed a
   * threshold, while 48 samples read as low as 0.48% (truth 1.11%) and toggled the gate 8 times: the mirror switched on
   * and off as the camera moved (owner report 2026-12-03, "water in the distance is flashing").
   */
  readonly minSamples?: number;
}

export class WaterVisibilityEstimator {
  readonly samples: number;
  readonly steps: number;
  /** Per accepted entry: its clipped NDC polygon (x, y pairs), vertex count, and the cumulative screen share up to it. */
  private poly = new Float64Array(64 * MAX_VERTS * 2);
  private count = new Int32Array(64);
  private cum = new Float64Array(64);
  private entries = 0;
  /**
   * The water at H as flat arrays (x0, x1, z0, z1, fill per entry), kept until the table reloads or H changes: the
   * summaries hold every loaded block (2601 at radius 25), and walking their objects was most of an evaluation.
   */
  private rx0 = new Float64Array(64);
  private rx1 = new Float64Array(64);
  private rz0 = new Float64Array(64);
  private rz1 = new Float64Array(64);
  private rfill = new Float64Array(64);
  private rects = 0;
  private rectsFrom: WaterEntryTable | null = null;
  private rectsLoad = -1;
  private rectsH = NaN;
  /** For a call with plain summaries. */
  private readonly own = new WaterEntryTable();
  /** The six clip planes as functions of world (x, z) on the plane y = H: a * x + b * z + k (w + x, w - x, ...). */
  private readonly pa = new Float64Array(6);
  private readonly pb = new Float64Array(6);
  private readonly pk = new Float64Array(6);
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
   * samples, or WATER_VIS_OPEN_STOP_SAMPLES with half of them in sight, put the estimate at or above it (the caller's
   * decision is already made). Given a WaterEntryTable, the
   * entries at H are kept between calls until the table reloads or H changes. Writes into and returns `out`.
   */
  estimate(
    water: Iterable<WaterBlockSummary> | WaterEntryTable, h: number, pv: THREE.Matrix4, cam: THREE.Vector3,
    terrain: WaterHeightSampler | null, out: VisibleWaterEstimate, stopAbove?: number, refine?: WaterVisRefine,
  ): VisibleWaterEstimate {
    const table = water instanceof WaterEntryTable ? water : this.own.load(water);
    if (table !== this.rectsFrom || table.loads !== this.rectsLoad || h !== this.rectsH) this.loadRects(table, h);
    // The clip planes on y = h: clip coordinate c = M * (x, h, z, 1) is linear in x and z, so is each plane's w +- c.
    const m = pv.elements;
    for (let p = 0; p < 6; p++) {
      const axis = p >> 1, sign = p & 1 ? -1 : 1;
      this.pa[p] = m[3] + sign * m[axis];
      this.pb[p] = m[11] + sign * m[8 + axis];
      this.pk[p] = m[7] * h + m[15] + sign * (m[4 + axis] * h + m[12 + axis]);
    }
    this.entries = 0;
    let projected = 0, boxes = 0;
    const pa = this.pa, pb = this.pb, pk = this.pk;
    for (let r = 0; r < this.rects; r++) {
      const x0 = this.rx0[r], x1 = this.rx1[r], z0 = this.rz0[r], z1 = this.rz1[r];
      const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, ex = (x1 - x0) / 2, ez = (z1 - z0) / 2;
      // A rectangle's extremes against a plane are its centre's value plus or minus its half extents: outside one plane
      // entirely is rejected for a few multiplies (most of a radius-25 field), inside all six needs no clipping.
      let straddles = 0, out = false;
      for (let p = 0; p < 6; p++) {
        const c = pa[p] * cx + pb[p] * cz + pk[p], e = Math.abs(pa[p]) * ex + Math.abs(pb[p]) * ez;
        if (c + e < 0) { out = true; break; }
        if (c - e < 0) straddles |= 1 << p;
      }
      if (out) continue;
      const area = this.clipRect(pv, x0, x1, z0, z1, h, straddles);
      if (area <= 0) continue;
      boxes += area / 4;
      this.cum[this.entries - 1] = boxes;
      projected += (area / 4) * this.rfill[r];
    }
    out.projected = Math.min(1, projected);
    out.samples = 0;
    out.water = 0;
    out.clear = 0;
    if (!terrain || boxes <= 0 || this.samples <= 0) { out.visible = out.projected; return out; }

    this.inv.copy(pv).invert();
    this.wet = 0; this.clear = 0;
    let k = this.sample(0, this.samples, boxes, h, cam, terrain, stopAbove);
    // Borderline top-up: with every sample worth boxes / k of the screen, a view whose water is a thin strip inside large
    // block boxes reads in steps as coarse as the thresholds themselves (offline holtburg-river-night: 1.1% per sample
    // against a 1% on threshold, so one sample decided the gate and a sideways walk toggled it 3 times where the true share
    // crossed once). Below `refine.below`, the same sequence continues (not restarted: the first k points stay, so the
    // estimate only gains resolution) until a sample is worth at most `refine.perSample`, and to at least
    // `refine.minSamples` (the sampling noise, not only one sample's worth), capped at WATER_VIS_MAX_SAMPLES. Every
    // estimate under `refine.below` pays this, including views with little or no water in sight, not only borderline
    // ones; the early stop may still end it past WATER_VIS_MIN_SAMPLES.
    if (refine && k === this.samples && boxes * (this.clear / k) < refine.below) {
      const want = Math.min(WATER_VIS_MAX_SAMPLES, Math.max(refine.minSamples ?? 0, Math.ceil(boxes / refine.perSample)));
      if (want > k) k = this.sample(k, want, boxes, h, cam, terrain, stopAbove);
    }
    const wet = this.wet, clear = this.clear;
    out.samples = k;
    out.water = wet;
    out.clear = clear;
    // Both shares from the same samples, so visible <= projected always. (The fill-weighted box area above is only the
    // terrain-free estimate: it assumes each block's water is spread evenly over its box on screen, and at a coast or a
    // river bend it is not, by a factor of 1.5 to 2.5 either way at the measured scenes.)
    out.projected = Math.min(1, boxes * (wet / k));
    out.visible = Math.min(1, boxes * (clear / k));
    return out;
  }

  private wet = 0;
  private clear = 0;
  /**
   * Samples `from` .. `to` - 1 of the R3 sequence, adding to this.wet / this.clear; returns the count reached (an early
   * stop at `stopAbove` ends it sooner).
   */
  private sample(from: number, to: number, boxes: number, h: number, cam: THREE.Vector3, terrain: WaterHeightSampler, stopAbove: number | undefined): number {
    let k = from;
    for (; k < to; k++) {
      // Clearly enough already: every prefix of the R3 sequence is spread over the whole screen share, so a prefix's
      // estimate is a fair one, and open water (the costly case: every line of sight marched to the end) stops early.
      // A short prefix may stop only when at least half its samples are water in sight (open water, where the stop pays
      // most); otherwise it must reach WATER_VIS_MIN_SAMPLES (a few lucky samples read high: see that constant).
      if (stopAbove !== undefined && (k >= WATER_VIS_MIN_SAMPLES || (k >= WATER_VIS_OPEN_STOP_SAMPLES && 2 * this.clear >= k))
        && boxes * (this.clear / k) >= stopAbove) break;
      // Which entry: by the cumulative screen share (a binary search: hundreds of entries can be on screen).
      const u = frac(0.5 + k * A3) * boxes;
      let lo = 0, hi = this.entries - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (u < this.cum[mid]) hi = mid; else lo = mid + 1; }
      const ei = lo;
      // Where in it: a fan triangle by area, then a uniform point in that triangle.
      const r1 = frac(0.5 + (k + 1) * A1), r2 = frac(0.5 + (k + 1) * A2);
      this.pointIn(ei, r1, r2);
      const r = this.reaches(this.px, this.py, h, cam, terrain);
      if (r !== DRY) this.wet++;
      if (r === CLEAR) this.clear++;
    }
    return k;
  }

  /**
   * Clip the rectangle at y = h to the frustum, against only the planes it straddles (a bit per plane; 0: no clipping
   * at all); on a non-empty result store it as a new entry and return its NDC area.
   */
  private clipRect(pv: THREE.Matrix4, x0: number, x1: number, z0: number, z1: number, h: number, straddles: number): number {
    const m = pv.elements;
    if (straddles === 0) {
      // No clipping: the four corners straight to NDC (clip x, y and w are linear in x and z), then the quad's area.
      const ei = this.entries;
      this.grow(ei + 1);
      const base = ei * MAX_VERTS * 2, poly = this.poly;
      const dx = x1 - x0, dz = z1 - z0;
      const X = m[0] * x0 + m[4] * h + m[8] * z0 + m[12], Y = m[1] * x0 + m[5] * h + m[9] * z0 + m[13], Wc = m[3] * x0 + m[7] * h + m[11] * z0 + m[15];
      const ax = m[0] * dx, ay = m[1] * dx, aw = m[3] * dx, bx = m[8] * dz, by = m[9] * dz, bw = m[11] * dz;
      // Corner order (x0, z0), (x1, z0), (x1, z1), (x0, z1): the same as the clipping path.
      poly[base] = X / Wc; poly[base + 1] = Y / Wc;
      poly[base + 2] = (X + ax) / (Wc + aw); poly[base + 3] = (Y + ay) / (Wc + aw);
      poly[base + 4] = (X + ax + bx) / (Wc + aw + bw); poly[base + 5] = (Y + ay + by) / (Wc + aw + bw);
      poly[base + 6] = (X + bx) / (Wc + bw); poly[base + 7] = (Y + by) / (Wc + bw);
      const area = Math.abs((poly[base + 4] - poly[base]) * (poly[base + 7] - poly[base + 3]) - (poly[base + 6] - poly[base + 2]) * (poly[base + 5] - poly[base + 1])) / 2;
      if (area <= 0) return 0;
      this.count[ei] = 4;
      this.entries = ei + 1;
      return area;
    }
    let src = this.ca, dst = this.cb;
    for (let i = 0; i < 4; i++) {
      const x = i === 0 || i === 3 ? x0 : x1, z = i < 2 ? z0 : z1, o = i * 4;
      src[o] = m[0] * x + m[4] * h + m[8] * z + m[12];
      src[o + 1] = m[1] * x + m[5] * h + m[9] * z + m[13];
      src[o + 2] = m[2] * x + m[6] * h + m[10] * z + m[14];
      src[o + 3] = m[3] * x + m[7] * h + m[11] * z + m[15];
    }
    let cnt = 4;
    for (let p = 0; p < 6; p++) {
      if ((straddles & (1 << p)) === 0) continue;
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

  /** The NDC point's ray meets y = h: DRY (not water at h), HIDDEN (water behind the terrain) or CLEAR (in sight). */
  private reaches(nx: number, ny: number, h: number, cam: THREE.Vector3, terrain: WaterHeightSampler): number {
    this.v4.set(nx, ny, -1, 1).applyMatrix4(this.inv); this.near.set(this.v4.x / this.v4.w, this.v4.y / this.v4.w, this.v4.z / this.v4.w);
    this.v4.set(nx, ny, 1, 1).applyMatrix4(this.inv); this.far.set(this.v4.x / this.v4.w, this.v4.y / this.v4.w, this.v4.z / this.v4.w);
    const dy = this.far.y - this.near.y;
    if (Math.abs(dy) < 1e-9) return DRY;
    const t = (h - this.near.y) / dy;
    const wx = this.near.x + (this.far.x - this.near.x) * t, wz = this.near.z + (this.far.z - this.near.z) * t;
    const wh = terrain.waterHeightAt(wx, wz);
    if (wh === null || Math.abs(wh - h) > HEIGHT_EPS) return DRY;
    const ddx = wx - cam.x, ddy = h - cam.y, ddz = wz - cam.z;
    const len = Math.hypot(ddx, ddy, ddz);
    const lastS = len > 0 ? 1 - WATER_VIS_SHORE_SKIP_M / len : 0;
    for (let j = 1; j < this.steps; j++) {
      const s = j / this.steps;
      if (s > lastS) break;
      if (terrain.terrainAbove(cam.x + ddx * s, cam.z + ddz * s, cam.y + ddy * s + WATER_VIS_TERRAIN_MARGIN_M)) return HIDDEN;
    }
    return CLEAR;
  }

  private grow(n: number): void {
    if (n <= this.count.length) return;
    const cap = Math.max(n, this.count.length * 2);
    const poly = new Float64Array(cap * MAX_VERTS * 2); poly.set(this.poly); this.poly = poly;
    const count = new Int32Array(cap); count.set(this.count); this.count = count;
    const cum = new Float64Array(cap); cum.set(this.cum); this.cum = cum;
  }

  /** The entries at H, from the table (see rx0): only the rectangle and its fill are needed per evaluation. */
  private loadRects(t: WaterEntryTable, h: number): void {
    let n = 0;
    for (let i = 0; i < t.n; i++) {
      if (Math.abs(t.h[i] - h) > HEIGHT_EPS) continue;
      if (n === this.rx0.length) {
        this.rx0 = grow64(this.rx0, n + 1); this.rx1 = grow64(this.rx1, n + 1); this.rz0 = grow64(this.rz0, n + 1);
        this.rz1 = grow64(this.rz1, n + 1); this.rfill = grow64(this.rfill, n + 1);
      }
      const x0 = t.x0[i], x1 = t.x1[i], z0 = t.z0[i], z1 = t.z1[i];
      const spanCells = Math.max(1, Math.round((x1 - x0) / CELL) * Math.round((z1 - z0) / CELL));
      this.rx0[n] = x0; this.rx1[n] = x1; this.rz0[n] = z0; this.rz1[n] = z1;
      this.rfill[n] = Math.min(1, t.cells[i] / spanCells);
      n++;
    }
    this.rects = n;
    this.rectsFrom = t;
    this.rectsLoad = t.loads;
    this.rectsH = h;
  }
}

function triArea(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
}
