/**
 * Dynamic parts (A3.0): server objects (creatures, players, items) the HOST animates and pushes poses for. acgl2 does no animation; it takes
 * the pose, composes it on the CPU and draws the parts through the same cull / list / executor path as the statics.
 *
 * ---- Contract --------------------------------------------------------------------------------------------------------------
 *   h = world.dyn.addObject(rec)                  an `ObjectRec` (ModelLib.objectFor) -> a handle (>= 0), or -1 when the band is full
 *   world.dyn.setObjectPose(h, entry, frames?)    entry = the object's world matrix (column-major f64, Y-up, block origin included, the same
 *                                                 `entry` `World.addObject` takes); frames = the animation pose, indexed by SETUP part index
 *                                                 (`AnimationPlayer.getPartTransforms()` as it is: AC axes `{ origin, orientation }`), or
 *                                                 omitted / null for the rest pose. A part whose frame is missing takes its rest pose.
 *   world.dyn.hideObject(h)                       unfile it (it draws nothing until the next `setObjectPose`)
 *   world.dyn.removeObject(h)                     free its rows, its cell nodes and its model references
 *   world.dyn.setRemap(h, remap | null)           per-object surface remap, applied at draw-list fill (A3.1 builds the remaps)
 *   world.dyn.drawnLastFrame / drawnLastFrameOf(h) which objects the most recent `cull` drew (>= 1 part past the frustum and level pick)
 *   world.dyn.stats                               counters (below); `Acgl2.uploadStats` is the upload cost
 *
 * ---- Band ------------------------------------------------------------------------------------------------------------------
 * Part rows [0, cap) of the part-matrix texture are the dynamic band (`World` starts its static parts at `cap`). An object takes ONE
 * contiguous run of rows for all its parts (first fit, lowest address), so a frame that moves N objects dirties a handful of adjacent texture
 * rows and `RowTexture.flush` sends them as one or two `texSubImage2D` runs, not one per object. Each band row has the same per-part arrays as a
 * static part (`cx`, `rad`, `chainOf`, ...), so `cull`, `pickLevel` and the draw-once stamp treat it exactly like a static part.
 *
 * ---- Filing ----------------------------------------------------------------------------------------------------------------
 * A posed part is filed in the 24 m cell lists its bounding sphere touches (the same circle-vs-square test as a static part), and re-filed only
 * when that set changes: moving inside the same set writes the matrix row and nothing else. A pose identical to the last one writes nothing at
 * all (no row write, so no upload). Block loads and unloads change which lists exist: they mark the band stale and the next `cull` re-files every
 * posed part (and re-binds a row whose block slot was freed or re-used). Env-cell lists (A2.2) join the touched-list set when they land on this
 * branch; the target list is the `h` value `World.dynTouchedCells` writes, so adding another kind of list is one more producer there.
 *
 * ---- Not modelled ----------------------------------------------------------------------------------------------------------
 * Hidden parts, per-part translucency / lighting (`PartMatrices.setLighting` on the part row works), shadows, particles. A remap changes a batch's
 * surface slot and texture bucket, never its pipeline.
 */
import { acFrameMatrixInto } from '@ac/world-geom';
import type { PartMatrices } from '../gl/DataTextures.js';
import type { ObjectRec } from './ModelLib.js';
import { mul4 } from './Math4.js';
import type { World } from './World.js';

/** A part frame as the animation system gives it: AC axes (Z up), origin and orientation quaternion. Structural: no import from the renderer. */
export interface PoseFrame {
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
}

/** Part flag set on every dynamic-band part. */
export const PART_DYNAMIC = 16;
/** Parts whose bounding sphere is larger than this (metres) are refused, not filed (a bad matrix would otherwise touch thousands of cells). */
export const MAX_DYNAMIC_RADIUS = 256;
/** The cell lists per block, as `World` files them (`h = slot * LISTS_PER_BLOCK + cell`). Pinned equal to World's by a test. */
export const LISTS_PER_BLOCK = 64;

/**
 * Surface slot -> replacement (slot, bucket) pairs for one object. `find(slot)` returns the pair's index or -1; linear, so keep it short (a
 * creature's recoloured / retextured surfaces: a handful). The replacement slot is a row of the surface-record texture, the bucket the texture
 * array it samples from (a draw record carries both).
 */
export class SurfaceRemap {
  readonly from: Int32Array;
  readonly toSlot: Int32Array;
  readonly toBucket: Int32Array;
  constructor(pairs: ReadonlyArray<{ from: number; toSlot: number; toBucket: number }>) {
    this.from = Int32Array.from(pairs, (p) => p.from);
    this.toSlot = Int32Array.from(pairs, (p) => p.toSlot);
    this.toBucket = Int32Array.from(pairs, (p) => p.toBucket);
  }
  find(slot: number): number {
    const f = this.from;
    for (let j = 0; j < f.length; j++) if (f[j] === slot) return j;
    return -1;
  }
}

export interface DynamicStats {
  /** Live objects and parts, and the band's size and use (parts). */
  objects: number;
  parts: number;
  bandCapacity: number;
  bandUsed: number;
  /** Cell-list nodes the band holds. */
  filedNodes: number;
  /** Per frame (the interval before the last `cull`): part matrices written, parts left alone because their pose did not change, parts whose cell set changed. */
  posed: number;
  skipped: number;
  refiles: number;
  /** Parts not filed because their bounding sphere was not finite or larger than MAX_DYNAMIC_RADIUS (cumulative). */
  rejected: number;
  /** `addObject` calls that found no room (cumulative). Non-zero = creatures are missing. */
  refused: number;
}

const NO_REC: ObjectRec | null = null;

/**
 * Length of column `c` (xyz) of an affine matrix: the part's scale along that axis. `World.addPart` uses Math4's `colLen` (Math.hypot); this is
 * the same length by sqrt of the sum of squares, because Math.hypot allocates (measured: about 13 bytes a call on net 24) and this runs per part per frame.
 * The two can differ in the last bit; a test pins them equal to 1e-12 relative.
 */
function axisLen(m: ArrayLike<number>, c: number): number {
  const o = c * 4, a = m[o], b = m[o + 1], d = m[o + 2];
  return Math.sqrt(a * a + b * b + d * d);
}

export class DynamicParts {
  readonly stats: DynamicStats;
  private acc = { posed: 0, skipped: 0, refiles: 0 };

  // objects (a handle is an index; there are at most `cap` of them, since an object holds >= 1 row)
  private readonly objFirst: Int32Array;
  private readonly objCount: Int32Array;
  private readonly objLive: Uint8Array;
  private readonly objRec: Array<ObjectRec | null>;
  private readonly objRemap: Array<SurfaceRemap | null>;
  private objFree: number[] = [];
  private objTop = 0;

  // band rows
  private readonly partObj: Int32Array;
  private readonly posedRow: Uint8Array;
  private readonly rowSlot: Int32Array;
  private readonly worldM: Float64Array;
  private readonly filed: Array<Int32Array | null>;
  private readonly filedN: Int32Array;
  /** Free extents of the band, ascending: [start0, len0, start1, len1, ...]. */
  private freeExt: number[];

  private hScratch = new Int32Array(64);
  private readonly scratchL = new Float64Array(16);
  private readonly scratchM = new Float64Array(16);
  private readonly origin = new Float64Array(3);
  private stale = false;

  private readonly words: number;
  private cur: Uint32Array;
  private readonly last: Uint32Array;

  constructor(private readonly w: World, private readonly parts: PartMatrices, readonly cap: number) {
    this.objFirst = new Int32Array(cap); this.objCount = new Int32Array(cap); this.objLive = new Uint8Array(cap);
    this.objRec = new Array<ObjectRec | null>(cap).fill(NO_REC);
    this.objRemap = new Array<SurfaceRemap | null>(cap).fill(null);
    this.partObj = new Int32Array(cap).fill(-1);
    this.posedRow = new Uint8Array(cap);
    this.rowSlot = new Int32Array(cap).fill(-1);
    this.worldM = new Float64Array(cap * 16);
    this.filed = new Array<Int32Array | null>(cap).fill(null);
    this.filedN = new Int32Array(cap);
    this.freeExt = [0, cap];
    this.words = (cap + 31) >> 5;
    this.cur = new Uint32Array(this.words);
    this.last = new Uint32Array(this.words);
    this.stats = { objects: 0, parts: 0, bandCapacity: cap, bandUsed: 0, filedNodes: 0, posed: 0, skipped: 0, refiles: 0, rejected: 0, refused: 0 };
  }

  // ===================================================================================================== objects
  /**
   * Reserve rows for every part of `rec` and make the object known (not yet filed: it draws once `setObjectPose` places it). Returns the handle,
   * or -1 when the band has no contiguous run big enough (`stats.refused` counts it). The record's parts are retained like `World.addObject`'s.
   */
  addObject(rec: ObjectRec): number {
    const n = rec.parts.length;
    if (n === 0) return -1;
    const first = this.takeRun(n);
    if (first < 0) { this.stats.refused++; return -1; }
    const h = this.objFree.length > 0 ? this.objFree.pop()! : this.objTop++;
    const w = this.w;
    this.objFirst[h] = first; this.objCount[h] = n; this.objLive[h] = 1; this.objRec[h] = rec; this.objRemap[h] = null;
    for (let k = 0; k < n; k++) {
      const i = first + k, p = rec.parts[k];
      this.partObj[i] = h; this.posedRow[i] = 0; this.rowSlot[i] = -1; this.filedN[i] = 0;
      w.chainOf[i] = p.chain; w.flags[i] = PART_DYNAMIC; w.alive[i] = 1; w.stamp[i] = -1; w.punchOf[i] = -1;
      w.objOf[i] = rec.objId | 0; w.blockOf[i] = 0; w.nextInBlock[i] = -1;
      w.rad[i] = 0; w.invScale[i] = 1;
      w.liveParts++;
      w.store.retainObject?.(rec);
    }
    this.stats.objects++; this.stats.parts += n; this.stats.bandUsed += n;
    return h;
  }

  /** Free the object: rows, cell nodes, model references. False for a handle that is not live. */
  removeObject(h: number): boolean {
    if (!this.isLive(h)) return false;
    const rec = this.objRec[h]!, first = this.objFirst[h], n = this.objCount[h], w = this.w;
    for (let k = 0; k < n; k++) {
      const i = first + k;
      this.unfile(i);
      w.alive[i] = 0; w.liveParts--; this.parts.release(i);
      this.partObj[i] = -1; this.posedRow[i] = 0; this.rowSlot[i] = -1;
      w.store.releaseObject?.(rec);
    }
    this.objLive[h] = 0; this.objRec[h] = null; this.objRemap[h] = null;
    this.objFree.push(h);
    this.giveRun(first, n);
    this.stats.objects--; this.stats.parts -= n; this.stats.bandUsed -= n;
    w.store.collect?.();
    return true;
  }

  isLive(h: number): boolean { return h >= 0 && h < this.cap && this.objLive[h] === 1; }

  /** The first band row of an object and how many rows it has (tests, the host's diagnostics). */
  rowsOf(h: number, out: { first: number; count: number }): boolean {
    if (!this.isLive(h)) return false;
    out.first = this.objFirst[h]; out.count = this.objCount[h];
    return true;
  }

  /** First fit, lowest address. -1 when no free extent holds `n` rows. */
  private takeRun(n: number): number {
    const e = this.freeExt;
    for (let x = 0; x < e.length; x += 2) {
      if (e[x + 1] < n) continue;
      const start = e[x];
      if (e[x + 1] === n) e.splice(x, 2); else { e[x] += n; e[x + 1] -= n; }
      return start;
    }
    return -1;
  }

  /** Return a run to the free list, merging with its neighbours so a freed object leaves no seam. */
  private giveRun(start: number, n: number): void {
    const e = this.freeExt;
    let x = 0;
    while (x < e.length && e[x] < start) x += 2;
    e.splice(x, 0, start, n);
    if (x + 2 < e.length && e[x] + e[x + 1] === e[x + 2]) { e[x + 1] += e[x + 3]; e.splice(x + 2, 2); }
    if (x > 0 && e[x - 2] + e[x - 1] === e[x]) { e[x - 1] += e[x + 1]; e.splice(x, 2); }
  }

  /** The largest free run (tests). */
  get largestFreeRun(): number {
    let m = 0;
    for (let x = 1; x < this.freeExt.length; x += 2) if (this.freeExt[x] > m) m = this.freeExt[x];
    return m;
  }

  // ======================================================================================================== pose
  /**
   * Place and pose object `h`. `entry` is the object's world matrix; `frames` the part pose (see the header). Each part's matrix is
   * `entry * part frame`, where a posed part's frame is `acFrameMatrixInto(frame.origin, frame.orientation, the Setup's scale)` and a rest
   * part's is the library's `local`. Returns false for a handle that is not live. Allocates nothing once the band's records have reached their
   * working size (a part whose sphere touches more cells than it ever has grows its record once).
   */
  setObjectPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<PoseFrame | null | undefined> | null): boolean {
    if (!this.isLive(h)) return false;
    const rec = this.objRec[h]!, first = this.objFirst[h], n = this.objCount[h];
    const m = this.scratchM, wm = this.worldM;
    const ox = entry[12], oy = entry[13], oz = entry[14];
    for (let k = 0; k < n; k++) {
      const i = first + k, part = rec.parts[k];
      let local: ArrayLike<number> = part.local;
      if (frames) {
        const f = frames[part.index];
        if (f) local = acFrameMatrixInto(this.scratchL, f.origin, f.orientation, part.scale);
      }
      mul4(m, entry, local);
      let same = this.posedRow[i] === 1;
      const o = i * 16;
      if (same) for (let c = 0; c < 16; c++) if (wm[o + c] !== m[c]) { same = false; break; }
      const w = this.w;
      w.ox[i] = ox; w.oy[i] = oy; w.oz[i] = oz;
      if (same) {
        // The matrix is unchanged, so the sphere and the cell set are too (a block change re-files at the next cull): nothing to write.
        this.acc.skipped++;
        continue;
      }
      for (let c = 0; c < 16; c++) wm[o + c] = m[c];
      this.placeSphere(i, m);
      this.posedRow[i] = 1;
      this.acc.posed++;
      this.refile(i, true);
    }
    return true;
  }

  /** Unfile the object: it draws nothing until its next `setObjectPose` (which always re-files it). */
  hideObject(h: number): boolean {
    if (!this.isLive(h)) return false;
    const first = this.objFirst[h], n = this.objCount[h];
    for (let k = 0; k < n; k++) { this.unfile(first + k); this.posedRow[first + k] = 0; }
    return true;
  }

  /** The bounding sphere, sort centre and degrade scale of dynamic part `i` placed by world matrix `m` (the formulas of `World.addPart`). */
  private placeSphere(i: number, m: ArrayLike<number>): void {
    const w = this.w;
    const c = w.store.chains[w.chainOf[i]];
    const mesh = w.store.meshes[c.boundsMesh];
    const sx = axisLen(m, 0), sy = axisLen(m, 1), sz = axisLen(m, 2);
    w.cx[i] = m[0] * mesh.cx + m[4] * mesh.cy + m[8] * mesh.cz + m[12];
    w.cy[i] = m[1] * mesh.cx + m[5] * mesh.cy + m[9] * mesh.cz + m[13];
    w.cz[i] = m[2] * mesh.cx + m[6] * mesh.cy + m[10] * mesh.cz + m[14];
    w.rad[i] = mesh.radius * Math.max(sx, sy, sz);
    w.sx[i] = m[0] * c.sortX + m[4] * c.sortY + m[8] * c.sortZ + m[12];
    w.sy[i] = m[1] * c.sortX + m[5] * c.sortY + m[9] * c.sortZ + m[13];
    w.sz[i] = m[2] * c.sortX + m[6] * c.sortY + m[10] * c.sortZ + m[14];
    w.invScale[i] = sy > 1e-6 ? 1 / sy : 1;
  }

  /**
   * Bring part `i`'s cell lists and matrix row in line with its sphere. `writeRow` = the matrix changed (a stale refresh passes false and writes the
   * row only when its block slot changed). The touched-list set is compared with the filed one: lists that dropped out are unlinked, new ones
   * linked, the rest untouched.
   */
  private refile(i: number, writeRow: boolean): void {
    const w = this.w;
    const rad = w.rad[i];
    let n = 0;
    if (Number.isFinite(rad) && rad <= MAX_DYNAMIC_RADIUS && Number.isFinite(w.cx[i]) && Number.isFinite(w.cz[i])) {
      n = w.dynTouchedCells(i, this.hScratch);
      if (n > this.hScratch.length) {
        let cap = this.hScratch.length;
        while (cap < n) cap *= 2;
        this.hScratch = new Int32Array(cap);
        n = w.dynTouchedCells(i, this.hScratch);
      }
    } else { this.stats.rejected++; this.posedRow[i] = 0; this.unfile(i); return; }
    const hs = this.hScratch;
    const old = this.filed[i], oldN = this.filedN[i];
    let changed = false;
    for (let a = 0; a < oldN; a++) {
      const h = old![a];
      let keep = false;
      for (let b = 0; b < n; b++) if (hs[b] === h) { keep = true; break; }
      if (!keep) { w.dynUnlink(h, i); this.stats.filedNodes--; changed = true; }
    }
    for (let b = 0; b < n; b++) {
      const h = hs[b];
      let had = false;
      for (let a = 0; a < oldN; a++) if (old![a] === h) { had = true; break; }
      if (!had) { w.dynLink(h, i); this.stats.filedNodes++; changed = true; }
    }
    if (changed) this.acc.refiles++;
    let rec = old;
    if (rec === null || rec.length < n) { rec = new Int32Array(Math.max(8, 1 << (32 - Math.clz32(Math.max(1, n) - 1)))); this.filed[i] = rec; }
    for (let b = 0; b < n; b++) rec[b] = hs[b];
    this.filedN[i] = n;
    // The row's block: the loaded block holding the sphere centre, else the first block the part is filed in; none = nothing draws it, no row needed yet.
    let slot = w.dynBlockSlotAt(w.cx[i], w.cz[i]);
    if (slot < 0 && n > 0) slot = hs[0] / LISTS_PER_BLOCK | 0;
    if (slot < 0) { this.rowSlot[i] = -1; return; }
    if (writeRow || slot !== this.rowSlot[i]) {
      const wm = this.worldM, o = i * 16, m = this.scratchL;
      for (let c = 0; c < 16; c++) m[c] = wm[o + c];
      const bo = this.origin, so = slot * 3;
      bo[0] = w.blockOrigins[so]; bo[1] = w.blockOrigins[so + 1]; bo[2] = w.blockOrigins[so + 2];
      this.parts.set(i, m, bo, slot);
      this.rowSlot[i] = slot; w.blockOf[i] = slot;
    }
  }

  private unfile(i: number): void {
    const old = this.filed[i], n = this.filedN[i];
    for (let a = 0; a < n; a++) { this.w.dynUnlink(old![a], i); this.stats.filedNodes--; }
    this.filedN[i] = 0;
  }

  // ========================================================================================== block changes
  /** A block slot was added or freed: lists changed, so re-file every posed part at the next cull. */
  blocksChanged(): void { this.stale = true; }

  /** Block `slot`'s cell lists are about to be freed: forget them in every part's record (their nodes are freed with the lists). */
  blockLists(slot: number): void {
    this.stale = true;
    const lo = slot * LISTS_PER_BLOCK, hi = lo + LISTS_PER_BLOCK;
    for (let h = 0; h < this.objTop; h++) {
      if (!this.objLive[h]) continue;
      const first = this.objFirst[h], n = this.objCount[h];
      for (let k = 0; k < n; k++) {
        const i = first + k, rec = this.filed[i];
        let m = this.filedN[i];
        for (let a = 0; a < m;) {
          if (rec![a] >= lo && rec![a] < hi) { rec![a] = rec![--m]; this.stats.filedNodes--; } else a++;
        }
        this.filedN[i] = m;
        if (this.rowSlot[i] === slot) this.rowSlot[i] = -1;
      }
    }
  }

  /** Re-file every posed part against the blocks loaded now, and re-bind rows whose block slot went away. */
  private refresh(): void {
    this.stale = false;
    for (let h = 0; h < this.objTop; h++) {
      if (!this.objLive[h]) continue;
      const first = this.objFirst[h], n = this.objCount[h];
      for (let k = 0; k < n; k++) if (this.posedRow[first + k] === 1) this.refile(first + k, false);
    }
  }

  // ================================================================================================= frame hooks
  /** Start of `World.cull`: refresh after block changes, roll the per-frame counters, clear the drawn set under construction. */
  beginFrame(): void {
    if (this.stale) this.refresh();
    const s = this.stats, a = this.acc;
    s.posed = a.posed; s.skipped = a.skipped; s.refiles = a.refiles;
    a.posed = 0; a.skipped = 0; a.refiles = 0;
    this.cur.fill(0);
  }

  /** End of `World.cull`: publish the drawn set. */
  endFrame(): void { this.last.set(this.cur); }

  /** `cull` drew part `i` (a band row): mark its object and return its remap, if any. */
  partDrawn(i: number): SurfaceRemap | null {
    const h = this.partObj[i];
    this.cur[h >> 5] |= 1 << (h & 31);
    return this.objRemap[h];
  }

  /** Bit `h` set = object `h` had a part drawn by the most recent `cull`. The array is stable (rewritten in place at the end of each cull). */
  get drawnLastFrame(): Uint32Array { return this.last; }
  drawnLastFrameOf(h: number): boolean { return h >= 0 && h < this.cap && (this.last[h >> 5] & (1 << (h & 31))) !== 0; }

  /** Set (or with null clear) an object's surface remap; takes effect at the next `cull`. */
  setRemap(h: number, remap: SurfaceRemap | null): boolean {
    if (!this.isLive(h)) return false;
    this.objRemap[h] = remap;
    return true;
  }

  /** The cell lists part row `i` is filed in (tests): `slot * 64 + cell` values. */
  filedLists(i: number, out: number[] = []): number[] {
    const rec = this.filed[i];
    for (let a = 0; a < this.filedN[i]; a++) out.push(rec![a]);
    return out;
  }
}
