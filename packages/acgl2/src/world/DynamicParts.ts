/**
 * Dynamic parts (A3.0): server objects (creatures, players, items) the HOST animates and pushes poses for. acgl2 does no animation; it takes
 * the pose, composes it on the CPU and draws the parts through the same cull / list / executor path as the statics.
 *
 * ---- Contract --------------------------------------------------------------------------------------------------------------
 *   h = world.dyn.addObject(rec)                  an `ObjectRec` (ModelLib.objectFor) -> a handle (>= 0), or -1 when the band is full.
 *                                                 A handle is `reuseCount * cap + slot`, a plain number below 2^31 (the count wraps): one kept
 *                                                 past `removeObject` is refused by every call. `drawnLastFrame` is indexed by SLOT (`h % cap`),
 *                                                 not by handle: read it through `drawnLastFrameOf(h)`.
 *   world.dyn.setObjectPose(h, entry, frames?, cells?, nCells?)  entry = the object's world matrix (column-major f64, Y-up, block origin included, the same
 *                                                 `entry` `World.addObject` takes); frames = the animation pose, indexed by SETUP part index
 *                                                 (`AnimationPlayer.getPartTransforms()` as it is: AC axes `{ origin, orientation }`), or
 *                                                 omitted / null for the rest pose. A part whose frame is missing takes its rest pose.
 *                                                 cells = the ENV CELL ids the object is in (full ids, `0xXXYYCCCC`; the first `nCells` of the
 *                                                 array, default all): with at least one it is filed in those cells' part lists (the lists
 *                                                 `World.addCellPart` fills) and NOT in the 24 m grid; omitted / empty = outdoors, the grid.
 *   world.dyn.hideObject(h)                       unfile it (it draws nothing until the next `setObjectPose`)
 *   world.dyn.removeObject(h)                     free its rows, its cell nodes and its model references
 *   world.dyn.setRemap(h, remap | null)           per-object surface remap, applied at draw-list fill (A3.1 builds the remaps)
 *   world.dyn.setPartTranslucency(h, part, t)     part translucency 0..1 (A4.0, retail CPhysicsPart::SetTranslucency): `part` is a SETUP part index (the
 *                                                 `ObjectPart.index`, what a PartTranslucency hook names), -1 = every part. 1 = the part is not drawn; above 0
 *                                                 it is drawn with alpha x (1 - t) from the alpha list (see PartFade.ts). The object-level floor
 *                                                 (`translucencyOriginal`) and the Cloaked rule belong to the host.
 *   world.dyn.setPartLuminosity(h, part, v)       part luminosity 0..1 (CPhysicsPart::SetLuminosity); a negative value clears it. A luminous SURFACE wins.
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
 * posed part (and re-binds a row whose block slot was freed or re-used). Indoors the host names the cells (`cells`) and the object is filed in
 * exactly those lists, compared with the filed set the same way, so a change of cell set re-files even when the matrix did not change. The walk
 * over a cell's list (`World.cellListHead` / `claimPart`, A2.5) reaches a dynamic row like any other; every list walk calls
 * `World.markDrawn(i)` for a part it draws (the drawn bit and the remap), as `World.cull` does for the grid.
 *
 * ---- Not modelled ----------------------------------------------------------------------------------------------------------
 * Hidden parts (as opposed to hideObject), shadows, particles. A remap changes a batch's surface slot and texture bucket, never its pipeline.
 *
 * ---- Translucency and luminosity (A4.0) -----------------------------------------------------------------------------------
 * The values live in two per-row arrays here (so they can be set before the object is first posed, and survive a re-bind to another block slot) and in
 * the row's texel 3 (z, w) once the row is placed: `refile` writes them with every row it writes, `PartMatrices.setFadeFast` only when they changed. The
 * flags `PART_FADED` / `PART_UNDRAWN` on `World.flags[row]` are what the draw-list fill reads. Setting them allocates nothing and touches no cell list.
 */
import { acFrameMatrixInto, mul4Into } from '@ac/world-geom';
import { diffuseOfQ, diffuseQOf, type PartMatrices } from '../gl/DataTextures.js';
import type { ObjectRec } from './ModelLib.js';
import { colLen, mul4 } from './Math4.js';
import { PART_FADED, PART_UNDRAWN, clampUnit, fadeBitsOf } from './PartFade.js';
import { PART_NO_DEGRADE } from './PartFlags.js';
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
/** The largest sphere (metres) a WIDE part may have (`widePartsOn`): beyond this (or non-finite) a part is still refused. */
export const MAX_WIDE_RADIUS = 1e6;
/** The cell lists per block, as `World` files them (`h = slot * LISTS_PER_BLOCK + cell`). Pinned equal to World's by a test. */
export const LISTS_PER_BLOCK = 64;
/** H4 level 2: metres a part's sphere is grown by when it is filed (`paddedFiling`). */
export const FILING_PAD = 2;

/**
 * Surface slot -> replacement (slot, bucket) pairs for one object. A pair is for EVERY part of the object (`part` omitted or -1: `find(slot)` returns the
 * pair's index or -1; linear, so keep it short) or for ONE part (`part` = its position in the object's `ObjectRec.parts`): an ObjDesc's texture changes belong
 * to one part, so two parts drawing the same surface can need different replacements. `findAt(slot, ordinal)` is what the cull asks: a pair for that part wins
 * over a pair for every part. The replacement slot is a row of the surface-record texture, the bucket the texture array it samples from (a draw record carries both).
 * The pairs are stored global first, then by part ascending, so `findAt` scans the global pairs and the one part's own run only.
 */
export class SurfaceRemap {
  readonly from: Int32Array;
  readonly toSlot: Int32Array;
  readonly toBucket: Int32Array;
  /** Per pair: the part ordinal it is for, -1 = every part. Ascending after the global pairs. */
  readonly part: Int32Array;
  private readonly nGlobal: number;
  /** `partStart[k] .. partStart[k + 1]` is part k's run in the arrays (length maxPart + 2); empty when no pair names a part. */
  private readonly partStart: Int32Array;
  constructor(pairs: ReadonlyArray<{ from: number; toSlot: number; toBucket: number; part?: number }>) {
    const norm = pairs.map((p) => ({ from: p.from, toSlot: p.toSlot, toBucket: p.toBucket, part: p.part !== undefined && p.part >= 0 ? p.part : -1 }));
    // Stable: the global pairs keep their given order, the per-part pairs are ordered by part and keep theirs within it.
    const global = norm.filter((p) => p.part < 0), scoped = norm.filter((p) => p.part >= 0).sort((a, b) => a.part - b.part);
    const all = global.concat(scoped);
    this.from = Int32Array.from(all, (p) => p.from);
    this.toSlot = Int32Array.from(all, (p) => p.toSlot);
    this.toBucket = Int32Array.from(all, (p) => p.toBucket);
    this.part = Int32Array.from(all, (p) => p.part);
    this.nGlobal = global.length;
    const maxPart = scoped.length > 0 ? scoped[scoped.length - 1].part : -1;
    this.partStart = new Int32Array(maxPart + 2);
    let k = this.nGlobal;
    for (let part = 0; part <= maxPart; part++) {
      this.partStart[part] = k;
      while (k < all.length && all[k].part === part) k++;
    }
    this.partStart[maxPart + 1] = all.length;
  }
  /** Any pair for `slot`, whatever part it is for (the first in storage order). */
  find(slot: number): number {
    const f = this.from;
    for (let j = 0; j < f.length; j++) if (f[j] === slot) return j;
    return -1;
  }
  /** The pair that applies to part `ordinal` drawing `slot`: that part's own pair, else a pair for every part; -1 for none. Allocates nothing. */
  findAt(slot: number, ordinal: number): number {
    const f = this.from;
    if (ordinal >= 0 && ordinal + 1 < this.partStart.length) {
      for (let j = this.partStart[ordinal], e = this.partStart[ordinal + 1]; j < e; j++) if (f[j] === slot) return j;
    }
    for (let j = 0, e = this.nGlobal; j < e; j++) if (f[j] === slot) return j;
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

/** True when `cells[b]` (as `id`) was already named at an earlier index. */
function dupBefore(cells: ArrayLike<number>, b: number, id: number): boolean {
  for (let a = 0; a < b; a++) if ((cells[a] | 0) === id) return true;
  return false;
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
  /** Reuse count per object slot: a handle is `gen * cap + slot`, so a handle kept past `removeObject` no longer names the object that took the slot. */
  private readonly objGen: Int32Array;
  /** Generations per slot before the count wraps, so `gen * cap + slot` stays below 2^31 (a handle is int32-safe; a handle that old being valid again is the accepted trade). */
  private readonly maxGen: number;
  private objTop = 0;

  // band rows
  private readonly partObj: Int32Array;
  private readonly posedRow: Uint8Array;
  /** Per object slot: 1 = a character (creature or player: its parts, and what it holds, cast into the near shadow cascade only; `PartCaster.ts`). */
  private readonly objChar: Uint8Array;
  /** Per band row: the part's translucency (0..1) and luminosity (-1 = none) as the host last set them (A4.0). */
  private readonly partT: Float32Array;
  private readonly partL: Float32Array;
  /** Per band row: the part's diffuse as a dq (`diffuseQOf`: 0 = the material's own diffuse 1, A4.7). */
  private readonly partD: Uint8Array;
  /** Per band row: the part's texture scroll velocity in uv units per second, what a TextureVelocity hook's host wrote (0, 0 = none; retail CPhysics::AddGfxVelocity @ 00509b60). */
  private readonly partU: Float32Array;
  private readonly partV: Float32Array;
  private readonly rowSlot: Int32Array;
  /** Per band row: how far the part's mesh reaches from the part's origin, scaled, over every level its chain can draw (`poseReach`). */
  private readonly partReach: Float64Array;
  /** Per band row: the part's Setup index, and the squared distance of its rest place from the object's origin (`poseReach`, kept flat for its loop). */
  private readonly partSetupIndex: Int32Array;
  private readonly partRest2: Float64Array;
  private readonly worldM: Float64Array;
  private readonly filed: Array<Int32Array | null>;
  private readonly filedN: Int32Array;
  /** The env cell ids each part is filed in (`id | 0`), when it was posed with `cells`. */
  private readonly envFiled: Array<Int32Array | null>;
  private readonly envN: Int32Array;
  /** Free extents of the band, ascending: [start0, len0, start1, len1, ...]. */
  private freeExt: number[];

  private hScratch = new Int32Array(64);
  /**
   * H4 `skipUnchanged` (default off): the last entry matrix each object was posed with (16 f64 per object slot) and the last animation frame each band row
   * was composed from (7 f64: origin xyz, orientation xyzw), with a state per row (0 none, 1 rest pose, 2 a frame). They are written only while the knob is on.
   */
  private sigEntry: Float64Array | null = null;
  private sigEntryOk: Uint8Array | null = null;
  private sigFrame: Float64Array | null = null;
  private sigState: Uint8Array | null = null;
  private skipOn = false;
  /** H4 level 2 (`paddedFiling`): the circle (centre x, z, radius) each outdoor part's cell lists were computed from, radius -1 = none recorded. */
  private fcx: Float64Array | null = null;
  private fcz: Float64Array | null = null;
  private frad: Float64Array | null = null;
  private padOn = false;
  private readonly scratchL = new Float64Array(16);
  private readonly scratchM = new Float64Array(16);
  private readonly origin = new Float64Array(3);
  private stale = false;

  private readonly words: number;
  private cur: Uint32Array;
  private readonly last: Uint32Array;
  /** Per band row: 0 = the part was not drawn by the most recent `cull`, else the degrade level it was drawn at plus one (A5.3, picking). */
  private readonly lvl: Uint8Array;

  constructor(private readonly w: World, private readonly parts: PartMatrices, readonly cap: number) {
    this.objGen = new Int32Array(cap);
    this.maxGen = Math.max(1, Math.floor(0x7fffffff / cap));
    this.objFirst = new Int32Array(cap); this.objCount = new Int32Array(cap); this.objLive = new Uint8Array(cap);
    this.objRec = new Array<ObjectRec | null>(cap).fill(NO_REC);
    this.objRemap = new Array<SurfaceRemap | null>(cap).fill(null);
    this.partObj = new Int32Array(cap).fill(-1);
    this.posedRow = new Uint8Array(cap);
    this.objChar = new Uint8Array(cap);
    this.partT = new Float32Array(cap);
    this.partL = new Float32Array(cap).fill(-1);
    this.partD = new Uint8Array(cap);
    this.partU = new Float32Array(cap);
    this.partV = new Float32Array(cap);
    this.rowSlot = new Int32Array(cap).fill(-1);
    this.partReach = new Float64Array(cap);
    this.partSetupIndex = new Int32Array(cap);
    this.partRest2 = new Float64Array(cap);
    this.worldM = new Float64Array(cap * 16);
    this.filed = new Array<Int32Array | null>(cap).fill(null);
    this.filedN = new Int32Array(cap);
    this.envFiled = new Array<Int32Array | null>(cap).fill(null);
    this.envN = new Int32Array(cap);
    this.freeExt = [0, cap];
    this.words = (cap + 31) >> 5;
    this.cur = new Uint32Array(this.words);
    this.last = new Uint32Array(this.words);
    this.lvl = new Uint8Array(cap);
    this.stats = { objects: 0, parts: 0, bandCapacity: cap, bandUsed: 0, filedNodes: 0, posed: 0, skipped: 0, refiles: 0, rejected: 0, refused: 0 };
  }

  /**
   * H4 (`?acgl2dynfeed=1` in the host): `setObjectPose` composes a part only when its inputs changed. A part whose entry matrix, animation frame (or rest pose)
   * and env cells all equal the ones it was last composed from is left alone: the matrix it would compose is bit for bit the one it already holds (the
   * composition is a pure function of those inputs and the part's own record), so nothing is written and nothing uploads, exactly as the matrix compare
   * `setObjectPose` always did, minus the work of composing the matrix to find that out. Off (default): every part is composed every pose, as before.
   * Turning it on forgets the signatures (they are not kept while it is off), so a pose made while it was off can never be mistaken for the last one.
   */
  get skipUnchanged(): boolean { return this.skipOn; }
  set skipUnchanged(on: boolean) {
    if (on === this.skipOn) return;
    this.skipOn = on;
    if (on) {
      if (this.sigFrame === null) {
        this.sigEntry = new Float64Array(this.cap * 16); this.sigEntryOk = new Uint8Array(this.cap);
        this.sigFrame = new Float64Array(this.cap * 7); this.sigState = new Uint8Array(this.cap);
      } else { this.sigEntryOk!.fill(0); this.sigState!.fill(0); }
    }
  }

  /**
   * H4 level 2 (`?acgl2dynfeed=2`, needs nothing from `skipUnchanged` but is meant to run with it): an outdoor part is filed in the cell lists its bounding sphere grown by
   * `FILING_PAD` metres touches, and a part whose sphere then moves while staying inside the circle it was filed with (an animation blending a limb, a walk of a metre) is not
   * re-filed: the row is rewritten and nothing else (no cell set to compute, compare or relink). Every cell a part's own sphere touches is still one of the lists it is in
   * (the filed circle contains the sphere), so the cull finds it wherever it did; it is in some lists it need not be, which costs the cull a test and nothing else (the
   * draw-once stamp keeps a part in two lists from drawing twice). Off (default): filed in exactly the lists the sphere touches, re-filed on every change of the set.
   * Either way the next cull re-files every posed part, so a toggle takes effect at once.
   */
  get paddedFiling(): boolean { return this.padOn; }
  set paddedFiling(on: boolean) {
    if (on === this.padOn) return;
    this.padOn = on;
    if (this.frad === null) { this.fcx = new Float64Array(this.cap); this.fcz = new Float64Array(this.cap); this.frad = new Float64Array(this.cap).fill(-1); }
    else this.frad.fill(-1);
    this.stale = true;
  }

  /**
   * M6 (`?acgl2feedfx`, host default ON): an OUTDOOR part whose sphere is larger than `MAX_DYNAMIC_RADIUS` is kept on `World`'s wide list (`dynWideAdd`: walked once per frame, drawn from the one land cell
   * nearest the viewer that its footprint touches) instead of being refused. Off: such a part is refused (`stats.rejected`) and the object stays with the host's other renderer. The next cull re-files every
   * posed part, so a toggle takes effect at once.
   */
  get widePartsOn(): boolean { return this.wideOn; }
  set widePartsOn(on: boolean) {
    if (on === this.wideOn) return;
    this.wideOn = on;
    this.stale = true;
    // Turning it off must take effect on the next pose, not the next cull: a wide part is un-posed and off the wide list now, so the feed's pose in this very frame is refused and
    // `isFiled` is false at once (a stale refresh skips un-posed rows, which is also why it could not hand the part back one frame later).
    if (!on) for (let a = this.w.wideCount - 1; a >= 0; a--) { const i = this.w.wideRowAt(a); this.posedRow[i] = 0; this.unfile(i); }
  }
  private wideOn = false;

  // ===================================================================================================== objects
  /** Distance from the part's origin to the farthest vertex of any mesh chain `chain` can draw, unscaled. */
  private meshReach(chain: number): number {
    const c = this.w.store.chains[chain];
    let reach = 0;
    for (let l = -1; l < c.levelMesh.length; l++) {
      const mesh = this.w.store.meshes[l < 0 ? c.boundsMesh : c.levelMesh[l]];
      if (!mesh) continue;
      const r = Math.sqrt(mesh.cx * mesh.cx + mesh.cy * mesh.cy + mesh.cz * mesh.cz) + mesh.radius;
      if (r > reach) reach = r;
    }
    return reach;
  }

  /**
   * Reserve rows for every part of `rec` and make the object known (not yet filed: it draws once `setObjectPose` places it). Returns the handle,
   * or -1 when the band has no contiguous run big enough (`stats.refused` counts it). The record's parts are retained like `World.addObject`'s.
   */
  addObject(rec: ObjectRec): number {
    const n = rec.parts.length;
    if (n === 0) return -1;
    const first = this.takeRun(n);
    if (first < 0) { this.stats.refused++; return -1; }
    const x = this.objFree.length > 0 ? this.objFree.pop()! : this.objTop++;
    const h = this.objGen[x] * this.cap + x;
    const w = this.w;
    // The sphere about the object's origin that holds every part in any pose (the Setup's rest placement plus two metres of slack: one for the animation, one for a held item reaching past the hand, which is decided with its holder (`setObjectShadowAnchor`)): what the sun shadow decides the whole creature by.
    let objR = 2;
    for (let k = 0; k < n; k++) {
      const p = rec.parts[k], L = p.local, mesh = w.store.meshes[w.store.chains[p.chain].boundsMesh];
      objR = Math.max(objR, Math.sqrt(L[12] * L[12] + L[13] * L[13] + L[14] * L[14]) + 2 + (mesh ? mesh.radius * Math.max(colLen(L, 0), colLen(L, 1), colLen(L, 2)) : 0));
    }
    this.objFirst[x] = first; this.objCount[x] = n; this.objLive[x] = 1; this.objRec[x] = rec; this.objRemap[x] = null; this.objChar[x] = 0;
    for (let k = 0; k < n; k++) {
      const i = first + k, p = rec.parts[k];
      this.partObj[i] = x; this.posedRow[i] = 0; this.rowSlot[i] = -1; this.filedN[i] = 0; this.envN[i] = 0;
      this.partT[i] = 0; this.partL[i] = -1; this.partD[i] = 0; this.partU[i] = 0; this.partV[i] = 0; this.lvl[i] = 0;
      w.doorExempt[i] = 0;
      w.resetFadeState(i); // V4: the row may carry the previous object's level history and a running fade
      this.partReach[i] = this.meshReach(p.chain) * Math.max(colLen(p.local, 0), colLen(p.local, 1), colLen(p.local, 2));
      this.partSetupIndex[i] = p.index;
      this.partRest2[i] = p.local[12] * p.local[12] + p.local[13] * p.local[13] + p.local[14] * p.local[14];
      w.chainOf[i] = p.chain; w.flags[i] = PART_DYNAMIC; w.alive[i] = 1; w.stamp[i] = -1; w.punchOf[i] = -1;
      w.casterFlags[i] = w.store.casterBits ? w.store.casterBits(p.chain, false) : 0;
      w.objOf[i] = rec.objId | 0; w.blockOf[i] = 0; w.nextInBlock[i] = -1;
      w.rad[i] = 0; w.invScale[i] = 1; w.objRad[i] = objR; w.objH[i] = objR; w.objRow[i] = i;
      if (this.frad !== null) this.frad[i] = -1;
      w.liveParts++;
      w.store.retainObject?.(rec);
    }
    this.stats.objects++; this.stats.parts += n; this.stats.bandUsed += n;
    return h;
  }

  /** Free the object: rows, cell nodes, model references. False for a handle that is not live. */
  removeObject(h: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    this.onRemoved?.(h);
    const rec = this.objRec[x]!, first = this.objFirst[x], n = this.objCount[x], w = this.w;
    for (let k = 0; k < n; k++) {
      const i = first + k;
      this.unfile(i);
      w.alive[i] = 0; w.liveParts--; this.parts.release(i);
      this.partObj[i] = -1; this.posedRow[i] = 0; this.rowSlot[i] = -1;
      w.store.releaseObject?.(rec);
    }
    this.objLive[x] = 0; this.objRec[x] = null; this.objRemap[x] = null;
    this.objGen[x] = (this.objGen[x] + 1) % this.maxGen; // the handle just given out is dead (until the count wraps, after maxGen reuses of this slot)
    const keep = ~(1 << (x & 31)); // a bit the removed object earned must not read as drawn for whoever takes the slot next
    this.last[x >> 5] &= keep; this.cur[x >> 5] &= keep;
    this.objFree.push(x);
    this.giveRun(first, n);
    this.stats.objects--; this.stats.parts -= n; this.stats.bandUsed -= n;
    w.store.collect?.();
    return true;
  }

  isLive(h: number): boolean { return this.slotOfHandle(h) >= 0; }

  /** The model record a live object was added with (null for a dead handle). */
  recOf(h: number): ObjectRec | null {
    const x = this.slotOfHandle(h);
    return x < 0 ? null : this.objRec[x];
  }

  /**
   * Debug read for the perf tools (tools/lib/server-object-records.ts): a COPY of a live object's part chains and surface-remap pairs, so a page expression cannot write the library's shared,
   * ref-counted `ObjectRec` or the live `SurfaceRemap` through it. Null for a dead handle. Allocates: never call it per frame.
   */
  debugModel(h: number): { readonly parts: ReadonlyArray<{ readonly index: number; readonly chain: number }>; readonly remap: { readonly from: number[]; readonly toSlot: number[]; readonly part: number[] } | null } | null {
    const x = this.slotOfHandle(h);
    const rec = x < 0 ? null : this.objRec[x];
    if (!rec) return null;
    const rm = this.objRemap[x];
    return { parts: rec.parts.map((p) => ({ index: p.index, chain: p.chain })), remap: rm ? { from: Array.from(rm.from), toSlot: Array.from(rm.toSlot), part: Array.from(rm.part) } : null };
  }

  /** The position of band row `i` in its object's parts (`ObjectRec.parts`), what a per-part `SurfaceRemap` pair names. Allocates nothing. */
  ordinalOf(i: number): number {
    const x = this.partObj[i];
    return x < 0 ? -1 : i - this.objFirst[x];
  }

  /** Called with the handle at the start of `removeObject` (while it is still live), for whoever holds per-object state keyed by it (A3.1's texture layers). */
  onRemoved: ((h: number) => void) | null = null;

  /** The object slot a handle names, or -1 when it is not an integer handle of a live object of the generation it was issued in. */
  private slotOfHandle(h: number): number {
    if (!(h >= 0) || !Number.isInteger(h)) return -1;
    const x = h % this.cap;
    return this.objLive[x] === 1 && this.objGen[x] * this.cap + x === h ? x : -1;
  }

  /** The first band row of an object and how many rows it has (tests, the host's diagnostics). */
  rowsOf(h: number, out: { first: number; count: number }): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    out.first = this.objFirst[x]; out.count = this.objCount[x];
    return true;
  }

  /**
   * Part `k` (its position in `ObjectRec.parts`, not the Setup part index) of object `h`: the f64 world matrix it was last posed with (Y-up,
   * block origin included, column-major) copied into `out`. False for a dead handle, a `k` out of range, or a part that is not posed (never posed, or
   * hidden since). Allocates nothing. For the host's diagnostics and the tests; the GPU row is the same matrix as float32 relative to its block.
   */
  partWorldInto(h: number, k: number, out: { [i: number]: number }): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0 || !(k >= 0 && k < this.objCount[x])) return false;
    const i = this.objFirst[x] + k;
    if (this.posedRow[i] !== 1) return false;
    const o = i * 16;
    for (let c = 0; c < 16; c++) out[c] = this.worldM[o + c];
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
  setObjectPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<PoseFrame | null | undefined> | null, cells?: ArrayLike<number> | null, nCells?: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const nc = cells ? (nCells === undefined ? cells.length : Math.min(nCells, cells.length)) : 0;
    const rec = this.objRec[x]!, first = this.objFirst[x], n = this.objCount[x];
    const m = this.scratchM, wm = this.worldM;
    const ox = entry[12], oy = entry[13], oz = entry[14];
    if (this.skipOn) return this.poseSkipping(x, entry, frames, cells ?? null, nc, rec, first, n, ox, oy, oz);
    for (let k = 0; k < n; k++) {
      const i = first + k, part = rec.parts[k];
      let local: ArrayLike<number> = part.local;
      if (frames) {
        const f = frames[part.index];
        if (f) local = acFrameMatrixInto(this.scratchL, f.origin, f.orientation, part.scale);
      }
      mul4(m, entry, local);
      let same = this.posedRow[i] === 1 && this.envSame(i, cells ?? null, nc);
      const o = i * 16;
      if (same) for (let c = 0; c < 16; c++) if (wm[o + c] !== m[c]) { same = false; break; }
      const w = this.w;
      w.ox[i] = ox; w.oy[i] = oy; w.oz[i] = oz;
      if (same) {
        // The matrix and the env cell set are unchanged, so the sphere and the filing are too (a block change re-files at the next cull): nothing to write.
        this.acc.skipped++;
        continue;
      }
      for (let c = 0; c < 16; c++) wm[o + c] = m[c];
      this.placeSphere(i, m);
      this.posedRow[i] = 1;
      this.acc.posed++;
      this.refile(i, true, cells ?? null, nc);
    }
    return true;
  }

  /**
   * `setObjectPose` with `skipUnchanged` on. The same per-part result as the loop above: a part is composed (and written when its matrix differs) unless its entry matrix,
   * frame and env cells all equal what it was last composed from, in which case its matrix is the one it holds and the loop above would have counted it skipped.
   * The signatures are recorded for every part that is composed, whether or not the matrix then turns out the same.
   */
  private poseSkipping(x: number, entry: ArrayLike<number>, frames: ArrayLike<PoseFrame | null | undefined> | null | undefined, cells: ArrayLike<number> | null, nc: number, rec: ObjectRec, first: number, n: number, ox: number, oy: number, oz: number): boolean {
    const m = this.scratchM, wm = this.worldM, w = this.w;
    const se = this.sigEntry!, sf = this.sigFrame!, ss = this.sigState!, eo = x * 16;
    let entrySame = this.sigEntryOk![x] === 1;
    for (let c = 0; c < 16; c++) {
      const v = entry[c];
      if (entrySame && se[eo + c] !== v) entrySame = false;
      se[eo + c] = v;
    }
    this.sigEntryOk![x] = 1;
    for (let k = 0; k < n; k++) {
      const i = first + k, part = rec.parts[k];
      const f = frames ? frames[part.index] : undefined;
      const b = i * 7;
      const state = f ? 2 : 1;
      if (entrySame && ss[i] === state && this.posedRow[i] === 1 && (f === undefined || f === null ? true : f.origin.x === sf[b] && f.origin.y === sf[b + 1] && f.origin.z === sf[b + 2] && f.orientation.x === sf[b + 3] && f.orientation.y === sf[b + 4] && f.orientation.z === sf[b + 5] && f.orientation.w === sf[b + 6]) && this.envSame(i, cells, nc)) {
        w.ox[i] = ox; w.oy[i] = oy; w.oz[i] = oz;
        this.acc.skipped++;
        continue;
      }
      let local: ArrayLike<number> = part.local;
      if (f) {
        local = acFrameMatrixInto(this.scratchL, f.origin, f.orientation, part.scale);
        const o = f.origin, q = f.orientation;
        sf[b] = o.x; sf[b + 1] = o.y; sf[b + 2] = o.z; sf[b + 3] = q.x; sf[b + 4] = q.y; sf[b + 5] = q.z; sf[b + 6] = q.w;
      }
      ss[i] = state;
      mul4Into(m, entry, local);
      let same = this.posedRow[i] === 1 && this.envSame(i, cells, nc);
      const o = i * 16;
      if (same) for (let c = 0; c < 16; c++) if (wm[o + c] !== m[c]) { same = false; break; }
      w.ox[i] = ox; w.oy[i] = oy; w.oz[i] = oz;
      if (same) { this.acc.skipped++; continue; }
      for (let c = 0; c < 16; c++) wm[o + c] = m[c];
      this.placeSphere(i, m);
      this.posedRow[i] = 1;
      this.acc.posed++;
      if (this.padOn && nc === 0 && this.keepsFiling(i)) continue;
      this.refile(i, true, cells, nc);
    }
    return true;
  }

  /**
   * H4 level 2: part `i` was just placed (`placeSphere`); when its sphere is still inside the circle its outdoor lists were computed from and it stays in the same block slot,
   * its filing stands: write the row and report true. False: the caller re-files.
   */
  private keepsFiling(i: number): boolean {
    const w = this.w, fr = this.frad!;
    const slack = fr[i] - w.rad[i];
    if (!(slack >= 0) || !(w.rad[i] <= MAX_DYNAMIC_RADIUS) || this.envN[i] !== 0 || this.filedN[i] === 0) return false;
    const dx = w.cx[i] - this.fcx![i], dz = w.cz[i] - this.fcz![i];
    if (!(dx * dx + dz * dz <= slack * slack)) return false; // written so NaN fails it too
    const slot = w.dynBlockSlotAt(w.cx[i], w.cz[i]);
    if (slot < 0 || slot !== this.rowSlot[i]) return false;
    this.writeRow(i, slot);
    const lists = this.filed[i]!;
    for (let a = 0, n = this.filedN[i]; a < n; a++) w.boundFiled(lists[a], i); // not re-filed, but it moved
    return true;
  }

  /** Write part `i`'s matrix row (its f64 world matrix relative to block `slot`) and its fade values, and bind it to the slot. */
  private writeRow(i: number, slot: number): void {
    const w = this.w;
    const wm = this.worldM, o = i * 16, m = this.scratchL;
    for (let c = 0; c < 16; c++) m[c] = wm[o + c];
    const bo = this.origin, so = slot * 3;
    bo[0] = w.blockOrigins[so]; bo[1] = w.blockOrigins[so + 1]; bo[2] = w.blockOrigins[so + 2];
    this.parts.set(i, m, bo, slot);
    this.parts.setFadeFast(i, this.partT[i], this.partL[i], this.partD[i]); // the first set of a row starts at the defaults: a value set before the first pose lands here
    this.parts.setUvVelocityFast(i, this.partU[i], this.partV[i]);
    this.rowSlot[i] = slot; w.blockOf[i] = slot;
  }

  /**
   * Set part translucency (A4.0). `part` is a Setup part index (`ObjectPart.index`), or -1 for every part. `t` is clamped to 0..1 (the part-level call in
   * retail takes any float; the object-level floor is the host's). False for a dead handle, a part the object has no row for, or a NaN. Allocates nothing.
   */
  setPartTranslucency(h: number, part: number, t: number): boolean {
    if (!(t === t)) return false;
    return this.setFade(h, part, clampUnit(t), 0);
  }

  /** Set part luminosity (A4.0): 0..1, a negative value clears it (the part has no material of its own). Same addressing as `setPartTranslucency`. */
  setPartLuminosity(h: number, part: number, v: number): boolean {
    if (!(v === v)) return false;
    return this.setFade(h, part, v < 0 ? -1 : v > 1 ? 1 : v, 1);
  }

  /**
   * Set part diffuse (A4.7, retail `CMaterial::SetDiffuseSimple @ 00539750` through `CPhysicsPart::SetLighting @ 0050e400`): 0..1, 1 = the material's own. The
   * sun and point-light terms of the part's subsets are multiplied by it, the ambient is not (D3D: MatAmbient * ambient + MatDiffuse * lights; the emissive is added after). Same addressing as
   * `setPartTranslucency`; quantised to 255 steps (`diffuseQOf`). Allocates nothing.
   */
  setPartDiffuse(h: number, part: number, d: number): boolean {
    if (!(d === d)) return false;
    return this.setFade(h, part, diffuseQOf(d), 2);
  }

  /**
   * Set part texture scroll: the UV velocity (uv units per second) of a TextureVelocity / TextureVelocityPart hook (retail `CPhysics::AddGfxVelocity @ 00509b60`; each frame the part's
   * subsets add velocity * time to their surface UV, retail's `UpdateTexVelocity @ 00509820` offset). `part` is a Setup part index, or -1 for every part of THIS object. (0, 0) clears it.
   * False for a dead handle, an unknown part or a non-finite value. Allocates nothing.
   */
  setPartUvVelocity(h: number, part: number, u: number, v: number): boolean {
    if (!Number.isFinite(u) || !Number.isFinite(v)) return false;
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const rec = this.objRec[x]!, first = this.objFirst[x], n = this.objCount[x];
    const fu = Math.fround(u), fv = Math.fround(v);
    let found = false;
    for (let k = 0; k < n; k++) {
      if (part !== -1 && rec.parts[k].index !== part) continue;
      found = true;
      const i = first + k;
      this.partU[i] = fu; this.partV[i] = fv;
      if (this.rowSlot[i] >= 0) this.parts.setUvVelocityFast(i, fu, fv);
    }
    return found;
  }

  /** The texture scroll velocity the host last set for `part` (a Setup part index) of `h` into `out`; false for a dead handle or an unknown part. */
  partUvVelocityOf(h: number, part: number, out: { u: number; v: number }): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const rec = this.objRec[x]!, first = this.objFirst[x];
    for (let k = 0; k < rec.parts.length; k++) if (rec.parts[k].index === part) { out.u = this.partU[first + k]; out.v = this.partV[first + k]; return true; }
    return false;
  }

  /** The translucency / luminosity the host last set for `part` (a Setup part index) of `h`; NaN for a dead handle or an unknown part. */
  partTranslucencyOf(h: number, part: number): number { return this.fadeOf(h, part, this.partT); }
  partLuminosityOf(h: number, part: number): number { return this.fadeOf(h, part, this.partL); }
  /** The diffuse the host last set for `part` of `h` (1 = default); NaN for a dead handle or an unknown part. */
  partDiffuseOf(h: number, part: number): number {
    const x = this.slotOfHandle(h);
    if (x < 0) return NaN;
    const rec = this.objRec[x]!, first = this.objFirst[x];
    for (let k = 0; k < rec.parts.length; k++) if (rec.parts[k].index === part) return diffuseOfQ(this.partD[first + k]);
    return NaN;
  }

  /** The translucency / luminosity of row `i` (a row of a live object; the viewport band writes them into its own rows' texel 3). */
  rowTranslucency(i: number): number { return this.partT[i]; }
  rowLuminosity(i: number): number { return this.partL[i]; }
  /** The diffuse of row `i` as a dq (`diffuseQOf`, 0 = default; A4.7): the viewport band writes it with the other two. */
  rowDiffuseQ(i: number): number { return this.partD[i]; }

  private fadeOf(h: number, part: number, arr: Float32Array): number {
    const x = this.slotOfHandle(h);
    if (x < 0) return NaN;
    const rec = this.objRec[x]!, first = this.objFirst[x];
    for (let k = 0; k < rec.parts.length; k++) if (rec.parts[k].index === part) return arr[first + k];
    return NaN;
  }

  /** `kind`: 0 translucency, 1 luminosity, 2 diffuse (a dq). */
  private setFade(h: number, part: number, v: number, kind: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const rec = this.objRec[x]!, first = this.objFirst[x], n = this.objCount[x];
    let found = false;
    for (let k = 0; k < n; k++) {
      if (part !== -1 && rec.parts[k].index !== part) continue;
      found = true;
      const i = first + k;
      if (kind === 0) this.partT[i] = v; else if (kind === 1) this.partL[i] = v; else this.partD[i] = v;
      const w = this.w;
      w.flags[i] = (w.flags[i] & ~(PART_FADED | PART_UNDRAWN)) | fadeBitsOf(this.partT[i]);
      if (this.rowSlot[i] >= 0) this.parts.setFadeFast(i, this.partT[i], this.partL[i], this.partD[i]);
    }
    return found;
  }

  /**
   * Mark every part row of THIS object as never degrading (A5.4, `PART_NO_DEGRADE`) or clear it: the degrade pick then returns level 0 whatever the distance.
   * Retail's rule is per CPhysicsObj (`physobj->id == player_iid`), so an item the object holds is not touched. Sets one bit on each row; allocates nothing and
   * does not touch the cell lists (the next cull reads the flag). False for a dead handle.
   */
  setObjectNoDegrade(h: number, on: boolean): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x], fl = this.w.flags;
    for (let k = 0; k < n; k++) fl[first + k] = on ? fl[first + k] | PART_NO_DEGRADE : fl[first + k] & ~PART_NO_DEGRADE;
    return true;
  }

  /**
   * Mark every part row of THIS object as exempt from the outdoor doorway cull (`World.doorExempt`) or clear it. Separate from `setObjectNoDegrade`: retail degrades an item the player
   * holds, but fdf0e334's doorway clip left the player's whole tree alone, so a held sword is never skipped while the body is drawn. Allocates nothing. False for a dead handle.
   */
  setObjectDoorwayExempt(h: number, on: boolean): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x], de = this.w.doorExempt;
    for (let k = 0; k < n; k++) de[first + k] = on ? 1 : 0;
    return true;
  }

  /**
   * Zero the shadow-caster bits of every row of THIS object (C3-an): a part filed in an env cell casts nothing into the sun's cascades, as a static cell part
   * (`PART_CELL`, `World.addPart`) does not. Do not call `setObjectCharacter` on the same handle afterwards (it recomputes the bits). Allocates nothing. False for a dead handle.
   */
  setObjectNoCast(h: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x], cf = this.w.casterFlags;
    for (let k = 0; k < n; k++) cf[first + k] = 0;
    return true;
  }

  /**
   * Decide object `h`'s shadow WITH `holderH` (a held item with its holder): from now on the item's rows take the holder's first row for the sun shadow's origin, radius and height, so the creature and the weapon in
   * its hand are in the map whole or both out of it. `holderH` -1 gives the item its own decision back. False for a dead handle. Allocates nothing.
   */
  setObjectShadowAnchor(h: number, holderH: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const hx = holderH >= 0 ? this.slotOfHandle(holderH) : -1;
    if (holderH >= 0 && hx < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x], w = this.w, to = hx >= 0 ? this.objFirst[hx] : -1;
    for (let k = 0; k < n; k++) w.objRow[first + k] = to >= 0 ? to : first + k;
    return true;
  }

  /**
   * Mark the object a character (a creature or the player) or not (M6 S1): the shadow-caster bits of its rows are recomputed, a character's parts casting into the
   * near cascade only whatever their size. The host's rule marks the objects that are creatures and the player, and what they hold (a held item is its own object,
   * so the host marks it too). Allocates nothing. False for a dead handle.
   */
  setObjectCharacter(h: number, on: boolean): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    this.objChar[x] = on ? 1 : 0;
    const first = this.objFirst[x], n = this.objCount[x], w = this.w;
    for (let k = 0; k < n; k++) w.casterFlags[first + k] = w.store.casterBits ? w.store.casterBits(w.chainOf[first + k], on) : 0;
    return true;
  }

  /** Whether dynamic row `i` is posed now (its object was placed and not hidden since): the shadow-caster query lists only posed rows. */
  isRowPosed(i: number): boolean { return this.posedRow[i] === 1; }

  /**
   * Into `out[0]`: the radius about the object's origin, in its own space (before the entry matrix), that holds every vertex of every part
   * when `setObjectPose` poses it with frames anywhere on the lines between `from` and `to` (a part with no frame there stands at its rest
   * place, as `setObjectPose` draws it). Into `out[1]`: `objRad`, the
   * radius the shadow pass gives the object, which is no part of the reach. False for a dead handle. Allocates nothing.
   */
  poseReach(h: number, from: ArrayLike<PoseFrame | null | undefined> | null, to: ArrayLike<PoseFrame | null | undefined> | null, out: Float64Array): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], end = first + this.objCount[x];
    const index = this.partSetupIndex, rest = this.partRest2, meshes = this.partReach;
    let reach = 0;
    for (let i = first; i < end; i++) {
      const at = index[i];
      const a = from ? from[at] : null;
      let d2 = rest[i];
      if (a) { const o = a.origin; d2 = o.x * o.x + o.y * o.y + o.z * o.z; }
      if (to !== from) {
        const b = to ? to[at] : null;
        let e2 = rest[i];
        if (b) { const o = b.origin; e2 = o.x * o.x + o.y * o.y + o.z * o.z; }
        if (e2 > d2) d2 = e2;
      }
      const mesh = meshes[i], room = reach - mesh;
      if (room < 0 || d2 > room * room) reach = Math.sqrt(d2) + mesh; // a square root only where the reach grows
    }
    out[0] = reach;
    out[1] = this.w.objRad[first]; // the radius the sun shadow pass decides this object by (draw/ShadowPass.ts), rest pose and unscaled
    return true;
  }

  /** Unfile the object: it draws nothing until its next `setObjectPose` (which always re-files it). */
  hideObject(h: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x];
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
    w.setLightSphere(i, m, mesh, Math.max(sx, sy, sz));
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
  private refile(i: number, writeRow: boolean, cells: ArrayLike<number> | null, nc: number): void {
    const w = this.w;
    const rad = w.rad[i];
    let n = 0;
    if (this.wideOn && nc === 0 && Number.isFinite(rad) && rad > MAX_DYNAMIC_RADIUS && rad <= MAX_WIDE_RADIUS && Number.isFinite(w.cx[i]) && Number.isFinite(w.cz[i])) {
      // A wide part: filed in no cell list (see `widePartsOn`); its row is bound to the block holding its centre, else to any loaded block.
      this.unfileLists(i);
      w.dynWideAdd(i);
      let wslot = w.dynBlockSlotAt(w.cx[i], w.cz[i]);
      if (wslot < 0) wslot = w.anyActiveSlot();
      if (wslot < 0) { this.rowSlot[i] = -1; return; }
      if (writeRow || wslot !== this.rowSlot[i]) this.writeRow(i, wslot);
      return;
    }
    w.dynWideRemove(i);
    if (Number.isFinite(rad) && rad <= MAX_DYNAMIC_RADIUS && Number.isFinite(w.cx[i]) && Number.isFinite(w.cz[i])) {
      if (nc === 0) { // outdoors: the 24 m grid. Indoors the object lives in its cells' lists only.
        const pad = this.padOn ? FILING_PAD : 0;
        n = w.dynTouchedCells(i, this.hScratch, pad);
        if (n > this.hScratch.length) {
          let cap = this.hScratch.length;
          while (cap < n) cap *= 2;
          this.hScratch = new Int32Array(cap);
          n = w.dynTouchedCells(i, this.hScratch, pad);
        }
        if (this.padOn) { this.fcx![i] = w.cx[i]; this.fcz![i] = w.cz[i]; this.frad![i] = rad + pad; }
      } else if (this.padOn) this.frad![i] = -1;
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
      else w.boundFiled(h, i); // it stays in this list and may have moved
    }
    let rec = old;
    if (n > 0 && (rec === null || rec.length < n)) { rec = new Int32Array(Math.max(8, 1 << (32 - Math.clz32(Math.max(1, n) - 1)))); this.filed[i] = rec; }
    for (let b = 0; b < n; b++) rec![b] = hs[b];
    this.filedN[i] = n;
    // The same diff for the env cell lists (keyed `id | 0`); a stale refresh passes the part's own record, which compares equal to itself.
    const eold = this.envFiled[i], eoldN = this.envN[i];
    for (let a = 0; a < eoldN; a++) {
      const id = eold![a];
      let keep = false;
      for (let b = 0; b < nc; b++) if ((cells![b] | 0) === id) { keep = true; break; }
      if (!keep) { w.dynUnlinkCell(id, i); this.stats.filedNodes--; changed = true; }
    }
    for (let b = 0; b < nc; b++) {
      const id = cells![b] | 0;
      if (dupBefore(cells!, b, id)) continue; // the host may name a cell twice: one node per cell
      let had = false;
      for (let a = 0; a < eoldN; a++) if (eold![a] === id) { had = true; break; }
      if (!had) { w.dynLinkCell(id, i); this.stats.filedNodes++; changed = true; }
    }
    if (cells !== eold) { // a refresh hands back the record itself: nothing to rewrite
      let erec = eold;
      if (nc > 0 && (erec === null || erec.length < nc)) { erec = new Int32Array(Math.max(4, 1 << (32 - Math.clz32(nc - 1)))); this.envFiled[i] = erec; }
      let u = 0;
      for (let b = 0; b < nc; b++) { const id = cells![b] | 0; if (!dupBefore(cells!, b, id)) erec![u++] = id; }
      this.envN[i] = u;
    }
    if (nc === 0 && eoldN > 0) this.parts.setLightSetFast(i, -1); // it left every cell: the light set a cell walk wrote on its row is not meant outdoors
    if (changed) this.acc.refiles++;
    // The row's block: the loaded block holding the sphere centre, else the first block the part is filed in (indoors: the first cell's landblock); none = nothing draws it, no row needed yet.
    let slot = w.dynBlockSlotAt(w.cx[i], w.cz[i]);
    for (let a = 0; slot < 0 && a < this.envN[i]; a++) slot = w.slotOf(this.envFiled[i]![a]); // the first named cell whose landblock has a slot
    if (slot < 0 && n > 0) slot = hs[0] / LISTS_PER_BLOCK | 0;
    if (slot < 0) { this.rowSlot[i] = -1; return; }
    if (writeRow || slot !== this.rowSlot[i]) this.writeRow(i, slot);
  }

  /** True when part `i` is already filed in exactly the env cells `cells[0..nc)` (nc = 0: filed in none). */
  private envSame(i: number, cells: ArrayLike<number> | null, nc: number): boolean {
    const have = this.envN[i];
    const rec = this.envFiled[i];
    let u = 0; // distinct ids named
    for (let b = 0; b < nc; b++) {
      const id = cells![b] | 0;
      if (dupBefore(cells!, b, id)) continue;
      u++;
      let found = false;
      for (let a = 0; a < have; a++) if (rec![a] === id) { found = true; break; }
      if (!found) return false;
    }
    return u === have;
  }

  private unfile(i: number): void {
    this.w.dynWideRemove(i);
    this.unfileLists(i);
  }

  /** `unfile` for the cell lists only (a part that turns wide keeps its wide-list entry). */
  private unfileLists(i: number): void {
    const old = this.filed[i], n = this.filedN[i];
    for (let a = 0; a < n; a++) { this.w.dynUnlink(old![a], i); this.stats.filedNodes--; }
    this.filedN[i] = 0;
    const eold = this.envFiled[i], en = this.envN[i];
    for (let a = 0; a < en; a++) { this.w.dynUnlinkCell(eold![a], i); this.stats.filedNodes--; }
    this.envN[i] = 0;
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
      for (let k = 0; k < n; k++) if (this.posedRow[first + k] === 1) this.refile(first + k, false, this.envFiled[first + k], this.envN[first + k]);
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
    this.lvl.fill(0);
  }

  /** End of `World.cull`: publish the drawn set. */
  endFrame(): void { this.last.set(this.cur); }

  /** `cull` drew part `i` (a band row): mark its object and return its remap, if any. */
  partDrawn(i: number): SurfaceRemap | null {
    const x = this.partObj[i];
    this.cur[x >> 5] |= 1 << (x & 31);
    return this.objRemap[x];
  }

  /**
   * `cull` drew band row `i` at degrade level `level` (the level `World.visitPart` picked; a part that is frustum-culled, has no mesh at its level or is
   * undrawn (translucency 1) is never recorded). Written only for drawn parts, so `drawnLevelAt` says exactly what retail would have handed
   * `GfxObjUnderSelectionRay`: the parts the last frame drew, at the level it drew them (A5.3).
   */
  noteDrawnLevel(i: number, level: number): void { this.lvl[i] = level < 254 ? level + 1 : 255; }

  /** The degrade level band row `i` was drawn at by the most recent `cull`, or -1 when it was not drawn. */
  drawnLevelAt(i: number): number { return i >= 0 && i < this.cap ? this.lvl[i] - 1 : -1; }

  // ---- picking reads (A5.3): slot-indexed so a pick walks the band without a closure or a handle round trip. Allocate nothing. ----
  /** One past the highest object slot ever used: slots `[0, slotTop)` may be live. */
  get slotTop(): number { return this.objTop; }
  /** The handle of the object in slot `x`, or -1 when the slot is free. */
  slotHandle(x: number): number { return this.objLive[x] === 1 ? this.objGen[x] * this.cap + x : -1; }
  slotFirst(x: number): number { return this.objFirst[x]; }
  slotCount(x: number): number { return this.objCount[x]; }
  slotRec(x: number): ObjectRec | null { return this.objRec[x]; }
  /** Copy band row `i`'s f64 world matrix (as last posed) into `out` (16 numbers). False when the row is not posed. */
  rowWorldInto(i: number, out: Float64Array): boolean {
    if (this.posedRow[i] !== 1) return false;
    const o = i * 16;
    for (let c = 0; c < 16; c++) out[c] = this.worldM[o + c];
    return true;
  }
  /** The world this band belongs to (its chains and part flags). */
  get world(): World { return this.w; }

  /** Bit `x` set = the object in slot `x` (`handle % cap`) had a part drawn by the most recent `cull`; `drawnLastFrameOf(handle)` does the mapping. The array is stable (rewritten in place at the end of each cull). */
  get drawnLastFrame(): Uint32Array { return this.last; }
  drawnLastFrameOf(h: number): boolean { const x = this.slotOfHandle(h); return x >= 0 && (this.last[x >> 5] & (1 << (x & 31))) !== 0; }

  /** Set (or with null clear) an object's surface remap; takes effect at the next `cull`. */
  setRemap(h: number, remap: SurfaceRemap | null): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    this.objRemap[x] = remap;
    return true;
  }

  /**
   * Whether any part of object `h` is filed in a cell list now (the grid, or an env cell's list): false for a dead handle, an object never posed or hidden,
   * and one whose pose put it where nothing is loaded (its sphere touches no loaded block outdoors) or was refused (`stats.rejected`). The host reads it right
   * after a pose to decide whether three.js may stop drawing the object: an object acgl2 cannot file draws nowhere. It is the filing as of that call; a block
   * loaded or unloaded afterwards re-files at the next `cull`. An object filed in an env cell's list is filed even while that cell is closed (the list keeps it).
   */
  isFiled(h: number): boolean {
    const x = this.slotOfHandle(h);
    if (x < 0) return false;
    const first = this.objFirst[x], n = this.objCount[x];
    for (let k = 0; k < n; k++) if (this.filedN[first + k] > 0 || this.envN[first + k] > 0 || (this.w.wideMark.length > 0 && this.w.wideMark[first + k] === 1 && this.rowSlot[first + k] >= 0)) return true;
    return false;
  }

  /** The env cell ids part row `i` is filed in (tests), as `id | 0`. */
  filedCells(i: number, out: number[] = []): number[] {
    const rec = this.envFiled[i];
    for (let a = 0; a < this.envN[i]; a++) out.push(rec![a]);
    return out;
  }

  /** The cell lists part row `i` is filed in (tests): `slot * 64 + cell` values. */
  filedLists(i: number, out: number[] = []): number[] {
    const rec = this.filed[i];
    for (let a = 0; a < this.filedN[i]; a++) out.push(rec![a]);
    return out;
  }
}
