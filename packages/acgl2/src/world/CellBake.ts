/**
 * Static light bake for env cells (M2, A2.3): the CPU half of retail's `D3DPolyRender::SetStaticLightingVertexColors` @ 0059cfe0.
 *
 * Retail burns every POOLED static light (`Render::world_lights.sorted_static_lights`, a point light of a static physics object, nearest first, capped at
 * `Render::max_static_lights`) into the vertex diffuse of each env cell's mesh through `calc_point_light` @ 0059c8b0, and fixed-function feeds that colour
 * to the pipeline as the EMISSIVE source. It burns again only when the pooled static COUNT differs from the count the mesh was burned with
 * (`MeshBuffer.burnedInStaticLights`, a byte: bit 7 = burned, bits 0..6 = the count). Verified in acclient.exe: `ConstructMesh` @ 0059dfa0 stores 0xff at 0059e013 for a
 * lit mesh (an impossible count, so the first draw burns), `onlyOnce` (.data 0x820e2c) is 1, and 0059d00c..0059d01e skips the burn when the byte's bit 7 is clear or its
 * count equals `Render::world_lights.num_static_lights` (.data 0x8673a4). This module mirrors both halves:
 *
 *   - `bakeCellColors`  the pure function: cell vertex positions + normals, a cell frame, the static light pool, an optional ambient -> packed RGBA8 words;
 *   - `CellBakeCache`   per-cell results keyed by the caller's cell key, `update()` rebakes the stale ones when `pool.count` changed (and does nothing,
 *                       allocating nothing, on every frame where it did not).
 *
 * What the per-vertex term IS is `@ac/world-geom` lightingMath's `retailStaticPointLight` (the same equation the three.js env-cell shader evaluates:
 * range = falloff * 1.3, wrapped N.L, linear window, 1/d^2 beyond a metre, capped at the light's colour). The loop calls its allocation-free twin
 * `retailStaticPointLightInto` (which `retailStaticPointLight` itself is built on, so there is one copy of the equation) with reused scratch arrays.
 *
 * AMBIENT. The `cell` program adds `Frame.ambient` itself (`clamp(baked + ambient + dynamic)`), and retail's world ambient is likewise render state, not part
 * of the burned colour. So the default bake carries NO ambient: pass none when the Frame block holds the ambient (the normal case), or the baked colour
 * counts it TWICE. `ambient` exists for a caller that wants the cell's complete static look in the colour (a sealed cell whose Frame ambient is zero; the
 * golden test, which compares three's env-cell term, ambient included). `SEALED_CELL_AMBIENT` is the dungeon value: a sealed cell's world ambient is the
 * constant white `DUNGEON_LIGHT_MINIMUM` (0.2) whatever the time of day (world-geom lightingMath documents the exe evidence); a SeenOutside cell's ambient
 * follows the sky, so it must never be baked.
 *
 * SPACE. Vertices are cell-local in the render axes (Y up: AC (x, y, z) -> (x, z, y)), exactly what world-geom `buildCellGeometryData` returns. The cell frame is
 * `origin` (f64, the renderer's world space) and `orientation` (quaternion x, y, z, w, render axes, the same one the host places the cell's group with):
 * world = origin + rotate(orientation, local). Lights are in f64 world space. Each light is brought into the cell's local frame ONCE per bake (retail does the
 * same: `LIGHTINFO::convert_to_local`), so the large world coordinates cancel in f64 before any f32 precision is involved.
 *
 * Scope: POINT lights only (DAT LightInfo type 0), like the rest of the acgl2 light model. Retail's static directional lights (type 1) are not baked; a host must
 * not put one in the pool.
 */
import { DUNGEON_LIGHT_MINIMUM, retailStaticPointLightInto } from '@ac/world-geom';
import { packVertexColor } from '../gl/MeshArena.js';

/** Words per light in the pool: x, y, z, r, g, b, intensity, falloff. */
export const STATIC_LIGHT_STRIDE = 8;
/** `burnedInStaticLights` keeps the count in 7 bits; the pool never holds more. (The host's cap is 40..60: `Render::max_static_lights`.) */
export const MAX_STATIC_LIGHTS = 127;

/**
 * A sealed cell's world ambient: white * `DUNGEON_LIGHT_MINIMUM` (`SetWorldAmbientLight(DUNGEON_LIGHT_MINIMUM, 0xffffffff)`, lightingMath). It stays here and is
 * not a world-geom export: world-geom owns the scalar and the white colour constant (`DUNGEON_AMBIENT_COLOR`); this triple is only the packaging acgl2's `ambient`
 * option takes, and nothing outside acgl2 needs it.
 */
export const SEALED_CELL_AMBIENT: readonly [number, number, number] = Object.freeze([DUNGEON_LIGHT_MINIMUM, DUNGEON_LIGHT_MINIMUM, DUNGEON_LIGHT_MINIMUM] as [number, number, number]);

/**
 * Signature values are kept to 30 bits: a value above 2^30 is not a small integer (Smi) in V8 builds with 31-bit Smis, so it lives in a heap number, and every store of one
 * into a field, return through a call that is not inlined or compare against a field allocates 16 bytes. The frame path reads `sig` once per drawn cell per frame.
 */
const SIG_MASK = 0x3fffffff;
const HASH_F32 = new Float32Array(STATIC_LIGHT_STRIDE);
const HASH_I32 = new Int32Array(HASH_F32.buffer);

/**
 * The host's pooled static lights, in f64 world space (render axes), nearest the player first (the order retail sums them in). `count` is the first bake trigger
 * (retail's); `sig` is the second: the cache also rebakes a cell when the set of pooled lights that reach it changed, at the same count.
 * Fill it with `clear()` + `add()` whenever the host's pool is rebuilt.
 */
export class StaticLightPool {
  readonly data = new Float64Array(MAX_STATIC_LIGHTS * STATIC_LIGHT_STRIDE);
  /** One 30-bit hash per light (its eight numbers), parallel to `data`: `CellBakeCache` sums the ones that reach a cell into that cell's signature. */
  private readonly hashArr = new Int32Array(MAX_STATIC_LIGHTS);
  /** Order-independent hash of the whole set (the sum of the per-light hashes): changes when ANY light is swapped for another, whatever the count. */
  private sigSum = 0;
  /** True when `add` / `clear` ran since the hashes were last computed: they are made on the first read, NOT in `add` (see `rehash`). */
  private dirty = false;
  get sig(): number { if (this.dirty) this.rehash(); return this.sigSum; }
  /** The per-light hashes, parallel to `data` (computed on read, see `sig`). */
  get hashes(): Int32Array { if (this.dirty) this.rehash(); return this.hashArr; }
  private n = 0;
  /** Lights `add` refused (pool full, or a non-finite value), since construction. */
  refused = 0;

  get count(): number { return this.n; }

  /**
   * Hash every light and sum them into `sigSum`. Done on read rather than inside `add`: `add` takes eight doubles and is called once per pooled light per frame, and V8 passes
   * them unboxed only while it inlines `add` into the caller; the extra hashing made it too big to inline, which boxed every position into a heap number (about 640 B a frame in
   * tests/verify-acgl2-object-lights-alloc-dat.ts). The pool is refilled every frame but its signature is only read when something needs it.
   */
  private rehash(): void {
    const d = this.data, f = HASH_F32, w = HASH_I32, hs = this.hashArr;
    let sum = 0;
    for (let i = 0; i < this.n; i++) {
      const o = i * STATIC_LIGHT_STRIDE;
      for (let k = 0; k < STATIC_LIGHT_STRIDE; k++) f[k] = d[o + k];
      let h = 0x811c9dc5 | 0;
      for (let k = 0; k < STATIC_LIGHT_STRIDE; k++) h = Math.imul(h ^ w[k], 0x01000193);
      h ^= h >>> 15; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h &= SIG_MASK;
      hs[i] = h;
      sum = (sum + h) & SIG_MASK;
    }
    this.sigSum = sum;
    this.dirty = false;
  }

  clear(): void { this.n = 0; this.sigSum = 0; this.dirty = false; }

  /**
   * One static point light: position (world, f64), `r g b` the raw DAT colour bytes / 255 (NOT multiplied by the intensity), `intensity`, `falloff` (the
   * LightInfo value; the bake's range is falloff * 1.3). Returns its index, or -1 (counted in `refused`) when the pool is full, a value is not finite, or the
   * colour, intensity or falloff is negative (a negative term would subtract light from the cell; DAT data carries none).
   */
  add(x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number): number {
    if (this.n >= MAX_STATIC_LIGHTS || !(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(r) && Number.isFinite(g)
      && Number.isFinite(b) && Number.isFinite(intensity) && Number.isFinite(falloff))
      || r < 0 || g < 0 || b < 0 || intensity < 0 || falloff < 0) { this.refused++; return -1; }
    const o = this.n * STATIC_LIGHT_STRIDE;
    const d = this.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = r; d[o + 4] = g; d[o + 5] = b; d[o + 6] = intensity; d[o + 7] = falloff;
    this.dirty = true;
    return this.n++;
  }
}

/** What a bake reads of one cell. The arrays are read, never written, and the cache keeps references to `positions` and `normals`: do not change them in place. */
export interface CellBakeSource {
  /** 3 floats per vertex, cell-local, render axes. */
  positions: ArrayLike<number>;
  /** 3 floats per vertex, cell-local, unit length, same count as `positions`. */
  normals: ArrayLike<number>;
  /** The cell frame's position in the renderer's world space (f64). Default (0, 0, 0). */
  origin?: ArrayLike<number>;
  /** The cell frame's orientation, quaternion x, y, z, w, render axes. Default identity. */
  orientation?: ArrayLike<number>;
}

export interface BakeOptions {
  /** Added to the static sum before the clamp. Default none (see AMBIENT above). */
  ambient?: ArrayLike<number> | null;
  /** Light with -N instead of N: the colours of a double-sided triangle's reversed copy (`MeshGeometryInput.backColors`). */
  negateNormals?: boolean;
}

function quat(q: ArrayLike<number> | undefined, out: Float64Array): void {
  if (!q) { out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1; return; }
  out[0] = q[0]; out[1] = q[1]; out[2] = q[2]; out[3] = q[3];
}

/**
 * Bake `src` against `pool` into `out` (one packed RGBA8 word per vertex, alpha 255; the same word `MeshGeometryInput.colors` takes). `out` is `Uint32Array`
 * or any array of the same length; a new `Uint32Array` is made when omitted. Allocates a few small scratch arrays per call (the pool's lights in the cell frame, their
 * views, the vertex scratch). A bake is a load-time and pool-change event, but while the player walks through a dense interior it can recur on many frames (the cells
 * drawn are rebaked unthrottled), so that allocation is per rebake, not zero; the cost per walk step is in the PR.
 *
 * Per channel: `clamp01(ambient + the sum of the static terms)`. Retail clamps the static sum to [0,1] and the pipeline adds the ambient and clamps again; for a
 * static sum over 1 both orders give 1 (the ambient is never negative), so one clamp is exact.
 * Each channel is stored as retail stores it: `trunc(float32(v) * 255)` (acclient.exe 0059d24b: `fmul` by 255.0f at .rdata 0x796188, then `_ftol2` @ 005de394, which truncates;
 * the word's alpha byte is 0xff, `or ebx, 0xffffff00` at 0059d266).
 */
export function bakeCellColors(src: CellBakeSource, pool: StaticLightPool, out?: Uint32Array, opts: BakeOptions = {}): Uint32Array {
  const pos = src.positions, nrm = src.normals;
  const vc = (pos.length / 3) | 0;
  if (nrm.length !== pos.length) throw new Error('bakeCellColors: positions and normals disagree');
  const res = out ?? new Uint32Array(vc);
  if (res.length !== vc) throw new Error('bakeCellColors: out length != vertex count');
  const amb = opts.ambient;
  const ar = amb ? amb[0] : 0, ag = amb ? amb[1] : 0, ab = amb ? amb[2] : 0;
  const sgn = opts.negateNormals ? -1 : 1;

  // Lights into the cell's local frame, once (LIGHTINFO::convert_to_local): local = rotate(conj(q), light - origin).
  const nl = pool.count;
  const loc = new Float64Array(nl * STATIC_LIGHT_STRIDE);
  const q = new Float64Array(4);
  quat(src.orientation, q);
  const qx = -q[0], qy = -q[1], qz = -q[2], qw = q[3];
  const ox = src.origin ? src.origin[0] : 0, oy = src.origin ? src.origin[1] : 0, oz = src.origin ? src.origin[2] : 0;
  const pd = pool.data;
  for (let i = 0; i < nl; i++) {
    const s = i * STATIC_LIGHT_STRIDE;
    const vx = pd[s] - ox, vy = pd[s + 1] - oy, vz = pd[s + 2] - oz;
    // v' = v + w t + u x t, t = 2 u x v, u = (qx, qy, qz)
    const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
    loc[s] = vx + qw * tx + (qy * tz - qz * ty);
    loc[s + 1] = vy + qw * ty + (qz * tx - qx * tz);
    loc[s + 2] = vz + qw * tz + (qx * ty - qy * tx);
    for (let k = 3; k < STATIC_LIGHT_STRIDE; k++) loc[s + k] = pd[s + k];
  }

  // Scratch for the per-light call: views into `loc` per light (made once per bake), one vertex, one normal, one term.
  const lpos: Float64Array[] = [], lcol: Float64Array[] = [];
  for (let i = 0; i < nl; i++) { const s = i * STATIC_LIGHT_STRIDE; lpos.push(loc.subarray(s, s + 3)); lcol.push(loc.subarray(s + 3, s + 6)); }
  const vtx = new Float64Array(3), nv = new Float64Array(3), term = new Float64Array(3);
  for (let v = 0; v < vc; v++) {
    vtx[0] = pos[v * 3]; vtx[1] = pos[v * 3 + 1]; vtx[2] = pos[v * 3 + 2];
    nv[0] = sgn * nrm[v * 3]; nv[1] = sgn * nrm[v * 3 + 1]; nv[2] = sgn * nrm[v * 3 + 2];
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < nl; i++) {
      const s = i * STATIC_LIGHT_STRIDE;
      retailStaticPointLightInto(vtx, nv, lpos[i], lcol[i], loc[s + 6], loc[s + 7], term);
      r += term[0]; g += term[1]; b += term[2];
    }
    r += ar; g += ag; b += ab;
    res[v] = packVertexColor(
      Math.floor(Math.fround(Math.min(1, Math.max(0, r))) * 255),
      Math.floor(Math.fround(Math.min(1, Math.max(0, g))) * 255),
      Math.floor(Math.fround(Math.min(1, Math.max(0, b))) * 255),
    );
  }
  return res;
}

/** One cell's baked colours: what `MeshArena.add` takes as `colors` / `backColors`, and the pool count they were baked at. */
export interface CellBakeResult {
  /** Lit with N: one word per base vertex. */
  colors: Uint32Array;
  /** Lit with -N, for the reversed copy of a double-sided triangle; null only when the cell was baked with `back: false`. */
  backColors: Uint32Array | null;
  /** `pool.count` when baked (retail's `burnedInStaticLights & 0x7f`). */
  bakedCount: number;
}

export interface CellBakeEntryOptions {
  /** See `BakeOptions.ambient`. The cache keeps its own copy. */
  ambient?: ArrayLike<number> | null;
  /**
   * Bake `backColors` (lit with -N) too. DEFAULT TRUE: a cell mesh with a double-sided surface gets reversed copies, retail lights those with -N, and a missing back
   * bake would silently light them with the front's colour. Pass `false` only for a cell known to have no double-sided triangle (it saves half the bake time);
   * `MeshArena` refuses a recolorable mesh with reversed copies and no `backColors`, so the mistake is loud there too.
   */
  back?: boolean;
}

interface Entry {
  /** The source with the cache's own copies of the frame, built once so a rebake allocates nothing for it. */
  src: CellBakeSource;
  ambient: Float64Array | null;
  result: CellBakeResult;
  /** The cell's bounding sphere in the renderer's world space: centre (f64) and radius. A pooled light whose range misses it cannot change one vertex colour. */
  bx: number; by: number; bz: number; br: number;
  /** The signature of the pooled lights that reach the sphere, as of the last bake; and the pool `sig` it was last checked against (so an unchanged pool costs one compare). */
  relSig: number;
  seenPoolSig: number;
}

/** The bake's range is `falloff * 1.3` (`retailStaticPointLightInto`): a light farther than that from every vertex adds exactly nothing. */
const BAKE_RANGE_FACTOR = 1.3;

/** A cell's bounding sphere in world space: the centre of its local bounding box (rotated and placed with the cell frame) and the farthest vertex from it. */
function boundSphere(src: CellBakeSource, out: Float64Array): void {
  const pos = src.positions, vc = (pos.length / 3) | 0;
  if (vc === 0) { out[0] = out[1] = out[2] = 0; out[3] = 0; return; }
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let v = 0; v < vc; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
  let r2 = 0;
  for (let v = 0; v < vc; v++) { const dx = pos[v * 3] - cx, dy = pos[v * 3 + 1] - cy, dz = pos[v * 3 + 2] - cz; const d = dx * dx + dy * dy + dz * dz; if (d > r2) r2 = d; }
  const q = src.orientation, qx = q ? q[0] : 0, qy = q ? q[1] : 0, qz = q ? q[2] : 0, qw = q ? q[3] : 1;
  // world = origin + rotate(q, c): v' = v + w t + u x t, t = 2 u x v
  const tx = 2 * (qy * cz - qz * cy), ty = 2 * (qz * cx - qx * cz), tz = 2 * (qx * cy - qy * cx);
  out[0] = (src.origin ? src.origin[0] : 0) + cx + qw * tx + (qy * tz - qz * ty);
  out[1] = (src.origin ? src.origin[1] : 0) + cy + qw * ty + (qz * tx - qx * tz);
  out[2] = (src.origin ? src.origin[2] : 0) + cz + qw * tz + (qx * ty - qy * tx);
  out[3] = Math.sqrt(r2);
}

const BOUND_SCRATCH = new Float64Array(4);

export interface CellBakeStats {
  /** Cells baked or rebaked, cumulative. */
  bakes: number;
  /** Of those, rebakes through `update` (the pool count had changed). */
  rebakes: number;
  /** Cells held. */
  cells: number;
}

/**
 * Baked colours per cell, rebaked when the pooled static count changes.
 *
 *   const cache = new CellBakeCache(pool);
 *   const r = cache.bake(cellKey, source);   // at load: feed r.colors / r.backColors to MeshArena.add(..., { recolorable: true })
 *   // every frame, after the host refilled `pool`:
 *   cache.update((key, res) => arena.updateColors(meshOf(key), res.colors, res.backColors ?? undefined));
 *
 * `update` costs one comparison on a frame where every cell is already baked at `pool.count`, and allocates nothing then or when it rebakes (the result arrays
 * are rewritten in place; the per-call scratch of `bakeCellColors` is the one small allocation, per rebaked cell and face). It rebakes at most `maxCells`
 * (default `DEFAULT_MAX_CELLS_PER_UPDATE`) per call, so a pool change spreads over several frames; a cell not yet rebaked keeps its old, still valid, colours until its
 * turn. Every cell whose own `bakedCount` differs from `pool.count` is rebaked, whatever order the counts came in (retail compares per mesh).
 */
/** Cells `CellBakeCache.update` rebakes per call unless told otherwise: bounds the frame-time cost of one pool-count change (a bake is O(vertices x lights)). */
export const DEFAULT_MAX_CELLS_PER_UPDATE = 8;

export class CellBakeCache {
  private readonly entries = new Map<number, Entry>();
  /**
   * The one count every held cell is known to be baked at, or -1 when that is not known (cells at different counts, a partial pass, an invalidation). It is only
   * the zero-work shortcut of `update`: it is set when a full pass ends and when the first cell is baked, kept by `bake` while the new cell agrees with it, and
   * dropped to -1 the moment any cell may disagree, so it can never hide a stale cell.
   */
  private uniformCount = -1;
  /** The pool `sig` the uniform count was established at; the zero-work shortcut also needs the pool's content to be the one every cell was checked against. */
  private uniformSig = 0;
  readonly stats: CellBakeStats = { bakes: 0, rebakes: 0, cells: 0 };

  constructor(readonly pool: StaticLightPool) {}

  get size(): number { return this.entries.size; }

  /** Keys are held as int32 (`key | 0`): a cell id above 2^31 read from a typed array is a double, and a double Map key boxes a heap number per lookup. `onRebaked` therefore gets the int32 key (`>>> 0` for the id). */
  has(key: number): boolean { return this.entries.has(key | 0); }

  /** The cell's current result, or undefined. */
  get(key: number): CellBakeResult | undefined { return this.entries.get(key | 0)?.result; }

  /** True when the cell is unknown, was baked at a different pool count, or the pooled lights that reach it are no longer the ones it was baked with. */
  isStale(key: number): boolean {
    const e = this.entries.get(key | 0);
    return !e || this.stale(e);
  }

  /**
   * Whether a held cell's colours no longer match the pool. Retail compares the pooled COUNT alone (`burnedInStaticLights`), and that is kept as the first test; it is
   * not enough here: with every streamed cell feeding the pool the count sits at its cap, so a cell baked while the player was elsewhere (its own lamps not among the
   * nearest) kept dark walls when the player came to it, and a lit room could stay dark until the count happened to move. The second test is the CONTENT: when the pool
   * changed, a cell is stale only if the set of pooled lights that reach its bounding sphere changed (a light that cannot reach it leaves every vertex colour exactly
   * as it was), checked once per pool change per cell.
   */
  private stale(e: Entry): boolean {
    if (e.result.bakedCount !== this.pool.count) return true;
    const sig = this.pool.sig;
    if (e.seenPoolSig === sig) return false;
    if (this.reachSig(e) !== e.relSig) return true; // stays unmarked: a throttled `update` must find it stale again next call
    e.seenPoolSig = sig;
    return false;
  }

  /**
   * The order-independent signature of the pooled lights whose bake range reaches the cell's bounding sphere. Allocates nothing. It is a PROBABILISTIC test: a 30-bit additive
   * hash, so a swap whose sum collides with the old one (about 2^-30 per cell per pool change) leaves the cell as it was until the next change, and a light moved by less than
   * a float32 step is not seen. Neither is visible; `invalidateAll` is the escape hatch, and two lanes would make it exact.
   */
  private reachSig(e: Entry): number {
    const pool = this.pool, d = pool.data, n = pool.count, h = pool.hashes;
    let sum = 0, k = 0;
    for (let i = 0; i < n; i++) {
      const o = i * STATIC_LIGHT_STRIDE;
      const dx = d[o] - e.bx, dy = d[o + 1] - e.by, dz = d[o + 2] - e.bz;
      const reach = d[o + 7] * BAKE_RANGE_FACTOR + e.br;
      if (dx * dx + dy * dy + dz * dz <= reach * reach) { sum = (sum + h[i]) & SIG_MASK; k++; }
    }
    return (sum + Math.imul(k, 0x9e3779b1)) & SIG_MASK;
  }

  /**
   * Bake (or re-bake with a new source) the cell now and remember it. Returns the live result object, which is the SAME object for a key already held: its arrays
   * are rewritten in place when the vertex count and `back` are unchanged, and replaced (the object stays) when either changed, so re-read `.colors` and
   * `.backColors` after every `bake` rather than keeping the old arrays.
   */
  bake(key: number, src: CellBakeSource, opts: CellBakeEntryOptions = {}): CellBakeResult {
    const vc = (src.positions.length / 3) | 0;
    const back = opts.back !== false;
    key |= 0;
    const old = this.entries.get(key);
    const result: CellBakeResult = old ? old.result : { colors: new Uint32Array(vc), backColors: back ? new Uint32Array(vc) : null, bakedCount: -1 };
    if (result.colors.length !== vc) result.colors = new Uint32Array(vc);
    if (back) { if (!result.backColors || result.backColors.length !== vc) result.backColors = new Uint32Array(vc); } else result.backColors = null;
    boundSphere({ positions: src.positions, normals: src.normals, origin: src.origin, orientation: src.orientation }, BOUND_SCRATCH);
    const entry: Entry = {
      bx: BOUND_SCRATCH[0], by: BOUND_SCRATCH[1], bz: BOUND_SCRATCH[2], br: BOUND_SCRATCH[3], relSig: 0, seenPoolSig: 0,
      src: {
        positions: src.positions,
        normals: src.normals,
        origin: Float64Array.of(src.origin?.[0] ?? 0, src.origin?.[1] ?? 0, src.origin?.[2] ?? 0),
        orientation: Float64Array.of(src.orientation?.[0] ?? 0, src.orientation?.[1] ?? 0, src.orientation?.[2] ?? 0, src.orientation?.[3] ?? 1),
      },
      ambient: opts.ambient ? Float64Array.of(opts.ambient[0], opts.ambient[1], opts.ambient[2]) : null,
      result,
    };
    if (!old) this.stats.cells++;
    this.entries.set(key, entry);
    this.run(entry);
    if (this.entries.size === 1) { this.uniformCount = result.bakedCount; this.uniformSig = this.pool.sig; }
    else if (this.uniformCount !== result.bakedCount) this.uniformCount = -1;
    return result;
  }

  /** Forget a cell (its mesh was freed). */
  release(key: number): boolean {
    const had = this.entries.delete(key | 0);
    if (had) this.stats.cells--;
    return had;
  }

  /**
   * Rebake ONE cell now when it is baked at another pool count (retail burns a mesh's static light when it is drawn, so the host calls this for the cells it is about to
   * draw). `onRebaked(key, result)` follows a rebake. Returns whether it rebaked. Costs one lookup and a compare when the cell is current; allocates nothing then.
   */
  refresh(key: number, onRebaked: (key: number, result: CellBakeResult) => void): boolean {
    const k = key | 0;
    const e = this.entries.get(k);
    if (!e || !this.stale(e)) return false;
    this.run(e);
    this.stats.rebakes++;
    onRebaked(k, e.result);
    return true;
  }

  /** Mark every cell stale (a light's colour or position changed without the count moving, a context rebuild): the next `update` rebakes them all. */
  invalidateAll(): void {
    for (const e of this.entries.values()) e.result.bakedCount = -1;
    this.uniformCount = -1;
  }

  /**
   * Rebake every cell whose `bakedCount` differs from `pool.count`, calling `onRebaked(key, result)` after each so the caller can push the colours to the arena.
   * At most `maxCells` per call (default `DEFAULT_MAX_CELLS_PER_UPDATE`; pass `Infinity` to rebake them all at once); returns how many it rebaked. Nothing
   * happens, and nothing is allocated, when every cell is already baked at the pool's count.
   */
  update(onRebaked: (key: number, result: CellBakeResult) => void, maxCells = DEFAULT_MAX_CELLS_PER_UPDATE): number {
    const count = this.pool.count;
    if (count === this.uniformCount && this.pool.sig === this.uniformSig) return 0;
    let done = 0;
    for (const [key, e] of this.entries) {
      if (!this.stale(e)) continue;
      if (done >= maxCells) { this.uniformCount = -1; return done; } // cells are left at the old count: the next call continues
      this.run(e);
      this.stats.rebakes++;
      onRebaked(key, e.result);
      done++;
    }
    this.uniformCount = count;
    this.uniformSig = this.pool.sig;
    return done;
  }

  private run(e: Entry): void {
    bakeCellColors(e.src, this.pool, e.result.colors, { ambient: e.ambient });
    if (e.result.backColors) bakeCellColors(e.src, this.pool, e.result.backColors, { ambient: e.ambient, negateNormals: true });
    e.result.bakedCount = this.pool.count;
    e.relSig = this.reachSig(e);
    e.seenPoolSig = this.pool.sig;
    this.stats.bakes++;
  }
}
