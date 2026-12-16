/**
 * Data textures the programs `texelFetch` from: the part-matrix texture and the surface-record texture.
 *
 * Both are RGBA32F, NEAREST, one item per fixed group of texels laid out left to right; a row holds `itemsPerRow` items
 * (width = itemsPerRow * texelsPerItem, at most min(MAX_TEXTURE_SIZE, 1024)). The CPU keeps the full shadow array, marks
 * dirty ROWS, and `flush()` issues ONE `texSubImage2D` per contiguous run of dirty rows. The texture grows by whole rows
 * (doubling, up to MAX_TEXTURE_SIZE rows) by reallocating and re-uploading the shadow.
 *
 * ---- Part-matrix texture: PART_TEXELS = 4 texels per part (item index = part index) -------------------------------------
 *   texel 0: ( m00, m01, m02, tx )   row 0 of the 3x4 affine (x' = row0 . (x,y,z,1))
 *   texel 1: ( m10, m11, m12, ty )
 *   texel 2: ( m20, m21, m22, tz )
 *   texel 3: ( blockIndex, lightSet, translucency, luminosity ) - ASSIGNED ONCE here, every program reads these meanings:
 *     x  blockIndex     index into the block-offset texture (the part's landblock slot). x = blockIndex + 4096 * hi, hi = dq + 256 * uvFlag: dq the part diffuse (0..255, below), uvFlag 1 =
 *                       the part scrolls: the `mesh` and `cell` programs add velocity * time, the (u, v) of part-UV texel `index` (`PartMatrices.uv`, PART_UV_FLAG), to the surface UV.
 *     y  lightSet       index of the part's light set in the Lights block (gl/Lights.ts), -1 = none (sun only / no point lights). An integer in -1..MAX_LIGHT_SETS-1.
 *     z  translucency   PART translucency 0..1, 0 = none; multiplies the alpha pass's alpha by (1 - z) on top of the surface's own translucency
 *     w  luminosity     PART luminosity 0..1 (the part material's emissive; -1, the default, = no part material = 0). The surface record's own luminosity
 *                       wins when it is above 0 and the part's value is used only otherwise (RenderMeshSubset @ 0059ca10; see world/PartFade.ts).
 *   For a `mesh` part, `y` = PART_DETAIL_BUILDING (512) marks a building shell part: it takes the BUILDING detail texture (A4.6).
 *   The defaults (-1, 0, -1) are M1's behaviour: no light set, no extra translucency, the surface's own luminosity. The `cell` program reads y, z and w;
 *   the `mesh` program reads z and w (A4.0: a dynamic object's translucency and luminosity) and y only for PART_DETAIL_BUILDING; `land` / `punch` read x alone.
 * Rotation/scale are in the world frame; (tx,ty,tz) is the part origin relative to ITS BLOCK's origin, computed in f64 by
 * `packPart` and stored f32. The vertex shader adds Blocks.offset[blockIndex] (= block origin - camera, f64 then f32), so
 * vertex positions stay camera-relative and f32-precise at any distance from the world origin. (The spec's 3 texels per part
 * leave no free channel for the block index, hence the 4th texel; the cost is one extra texel fetch.)
 * Inputs are column-major 4x4 matrices (PlacedObject.m); a bottom row other than (0,0,0,1) is ignored (affine only).
 *
 * ---- Surface-record texture: SURFACE_TEXELS = 2 texels per surface slot (item index = surface slot) ------------------------
 *   texel 0: ( bucket, layer, alphaRef, luminosity )
 *     bucket       index of the TextureArrays bucket (informational for the shader: the draw list binds the bucket)
 *     layer        array layer within that bucket (float, used as the texture3D-style z coordinate)
 *     alphaRef     alpha-test reference in 0..1 (retail: 100/255 palettised, 200/255 otherwise); used when the pass tests alpha
 *     luminosity   emissive term, 0..1 (D3DMATERIAL9.Emissive: summed into the vertex light before the clamp)
 *   texel 1: ( translucency, uvScrollU, uvScrollV, flags )
 *     translucency 0..1; 0 = opaque. Output alpha = (1 - translucency) * texel alpha in the alpha pass.
 *     uvScrollU/V  uv units per second, added as time * scroll (uv-anim); 0 = static
 *     flags        bitfield stored as a float: bit 0 = additive (fog off in the shader), others reserved
 */
import type { GlStateCache } from './GlStateCache.js';
import type { Limits } from './Capabilities.js';
import { MAX_BLOCKS, PART_TEXELS, SURFACE_TEXELS, partsPerRow, surfacesPerRow } from './Capabilities.js';
import { LIGHT_SET_OBJECT_BASE, MAX_LIGHT_SETS } from './Lights.js';
import { TEX_UNIT_PART_UV, TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from './Units.js';

/** Floats per part in the shadow array. */
export const PART_FLOATS = PART_TEXELS * 4;
export const SURFACE_FLOATS = SURFACE_TEXELS * 4;

export const SURFACE_FLAG_ADDITIVE = 1;

/**
 * Part texel 3 `y` of a part drawn by the `mesh` program that is a BUILDING shell part: the detail-texture mark (A4.6). The `mesh` program never lights from
 * sets (its parts are sun-lit), so `y` is free there; the value sits outside both light-set ranges (-1..191, 255..447) so it can never be read as a set.
 * The `cell` program needs no mark: a part there whose `y` is below LIGHT_SET_OBJECT_BASE - 1 is the cell's own structure (detail), one at or above it a stab (none).
 */
export const PART_DETAIL_BUILDING = 512;

/**
 * Writes one part (16 floats) into `out` at float offset `o`. `m` is a column-major 4x4 world matrix; `blockOrigin` is the
 * part's block origin in world space (same space as m's translation), subtracted in f64 before the f32 store.
 */
/** The three per-part values of texel 3 beyond the block index (see the layout above). */
export interface PartMeta {
  /** Index of the part's light set in the Lights block, -1 = none. */
  lightSet?: number;
  /** Part translucency 0..1. */
  translucency?: number;
  /** Luminosity override 0..1, or -1 = none. */
  luminosity?: number;
}

export const PART_META_DEFAULT = { lightSet: -1, translucency: 0, luminosity: -1 } as const;

/** Throws on a value texel 3 must not hold: a non-integer or out-of-range light set, a translucency outside 0..1, a luminosity that is neither -1 nor in 0..1 (NaN and Infinity included). */
export function validatePartMeta(meta: PartMeta): void {
  const { lightSet, translucency, luminosity } = meta;
  if (lightSet !== undefined && (!Number.isInteger(lightSet) || lightSet < -1 || (lightSet >= MAX_LIGHT_SETS && lightSet < LIGHT_SET_OBJECT_BASE - 1) || lightSet >= LIGHT_SET_OBJECT_BASE + MAX_LIGHT_SETS)) {
    throw new Error(`PartMatrices: light set ${lightSet} outside -1..${MAX_LIGHT_SETS - 1} (or ${LIGHT_SET_OBJECT_BASE - 1}..${LIGHT_SET_OBJECT_BASE + MAX_LIGHT_SETS - 1} for an object in a cell)`);
  }
  if (translucency !== undefined && !(translucency >= 0 && translucency <= 1)) throw new Error(`PartMatrices: translucency ${translucency} outside 0..1`);
  if (luminosity !== undefined && luminosity !== -1 && !(luminosity >= 0 && luminosity <= 1)) throw new Error(`PartMatrices: luminosity ${luminosity} is neither -1 (none) nor within 0..1`);
}

/**
 * Part diffuse (A4.7) rides in texel 3 x with the block index: x = blockIndex + DIFFUSE_STEP * dq, dq = round((1 - diffuse) * 255) in 0..255, so the
 * default (diffuse 1) is dq 0 and x is the plain block index, as before. MAX_BLOCKS (2688) is below DIFFUSE_STEP, and the largest x (255 * 4096 + 4095)
 * is below 2^24, so a float32 holds it exactly. The shaders read `int(x + 0.5) & 4095` and `>> 12`.
 */
export const DIFFUSE_STEP = 4096;
export const DIFFUSE_Q_MAX = 255;
/**
 * Texture scroll (retail `CPhysics::AddGfxVelocity @ 00509b60` / `UpdateTexVelocity @ 00509820`): the part's UV velocity in uv units per second. The shader adds velocity * the frame
 * time (`Frame.fogParams.w`) to the surface UV. x's `hi` field (x >> 12) holds the diffuse dq in its low 8 bits and this flag at bit 8, so x = blockIndex + DIFFUSE_STEP *
 * (dq + PART_UV_FLAG): a part whose flag is clear never reads the velocity texture, and the largest x (511 * 4096 + 4095) is still far below 2^24. The shaders read
 * `(x >> 12) & 255` for the diffuse and `(x >> 20) & 1` for the flag.
 */
export const PART_UV_FLAG = 256;
/**
 * Foliage wind sway (docs/acgl2-dropped-enhanced.md, "V5"): the part is vegetation and carries a sway record in the SAME per-part texel the UV velocity uses (`PartMatrices.uv`, whose z and w
 * are otherwise unused). x's `hi` field holds this flag at bit 9, so x = blockIndex + DIFFUSE_STEP * (dq + PART_UV_FLAG * uv + PART_SWAY_FLAG * sway); the largest x (1023 * 4096 + 4095) is
 * 2^22 - 1, still exact in a float32. The shaders read `(x >> 21) & 1`. The host's `foliage` switch decides whether a flagged part moves at all: the sway program variant is bound only while it is on (`Acgl2.swayProgramsReady`, `applySway`).
 */
export const PART_SWAY_FLAG = 512;
/** Sway record packing: z = riseQ + 4096 * heightQ (an integer below 2^24, exact in a float32), w = the phase in [0, 1). Quanta: the part origin's rise above the object base in 1/32 m (offset 64 m), the object height in 1/16 m. */
export const SWAY_RISE_STEP = 32;
export const SWAY_RISE_BIAS = 64;
export const SWAY_HEIGHT_STEP = 16;
export const SWAY_Q_MAX = 4095;

/** The packed z of a sway record: `rise` is the part origin's height above the object's base (m, may be negative), `height` the object's height (m). Clamped to the field ranges. */
export function packSwayZ(rise: number, height: number): number {
  const r = Math.min(SWAY_Q_MAX, Math.max(0, Math.round((rise + SWAY_RISE_BIAS) * SWAY_RISE_STEP)));
  const h = Math.min(SWAY_Q_MAX, Math.max(1, Math.round(height * SWAY_HEIGHT_STEP)));
  return r + 4096 * h;
}
/** The sway phase in [0, 1) of an object at world (x, z) (render axes): a fixed hash of the position in 1/16 m, so the same tree sways the same way every load and neighbours are out of step. */
export function swayPhase(x: number, z: number): number {
  const h = (Math.imul(Math.round(x * 16) | 0, 73856093) ^ Math.imul(Math.round(z * 16) | 0, 19349663)) >>> 0;
  return ((Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0) % 65536) / 65536;
}
/** What the shader decodes from a packed z (a test hook: the quantised values the draw side sees). */
export function unpackSwayZ(z: number, out: { rise: number; height: number }): void {
  const zi = Math.floor(z + 0.5);
  out.rise = (zi & 4095) / SWAY_RISE_STEP - SWAY_RISE_BIAS;
  out.height = (zi >> 12) / SWAY_HEIGHT_STEP;
}

/** dq (0..255) of a part diffuse in 0..1 (1 = the material's own diffuse = 0). */
export function diffuseQOf(diffuse: number): number {
  return diffuse >= 1 ? 0 : diffuse <= 0 ? DIFFUSE_Q_MAX : Math.round((1 - diffuse) * DIFFUSE_Q_MAX);
}
/** The diffuse a dq stands for (the shader's `1 - dq / 255`). */
export function diffuseOfQ(dq: number): number { return 1 - dq / DIFFUSE_Q_MAX; }

export function packPart(
  out: Float32Array, o: number, m: ArrayLike<number>, blockOrigin: ArrayLike<number>, blockIndex: number,
  lightSet = -1, translucency = 0, luminosity = -1, diffuseQ = 0, // the `hi` field of x: the diffuse dq, plus PART_UV_FLAG when the part scrolls
): void {
  out[o] = m[0]; out[o + 1] = m[4]; out[o + 2] = m[8]; out[o + 3] = m[12] - blockOrigin[0];
  out[o + 4] = m[1]; out[o + 5] = m[5]; out[o + 6] = m[9]; out[o + 7] = m[13] - blockOrigin[1];
  out[o + 8] = m[2]; out[o + 9] = m[6]; out[o + 10] = m[10]; out[o + 11] = m[14] - blockOrigin[2];
  out[o + 12] = blockIndex + diffuseQ * DIFFUSE_STEP; out[o + 13] = lightSet; out[o + 14] = translucency; out[o + 15] = luminosity;
}

export interface SurfaceRecord {
  bucket: number;
  layer: number;
  alphaRef: number;
  luminosity: number;
  translucency: number;
  uvScrollU: number;
  uvScrollV: number;
  flags: number;
}

export function packSurface(out: Float32Array, o: number, s: SurfaceRecord): void {
  out[o] = s.bucket; out[o + 1] = s.layer; out[o + 2] = s.alphaRef; out[o + 3] = s.luminosity;
  out[o + 4] = s.translucency; out[o + 5] = s.uvScrollU; out[o + 6] = s.uvScrollV; out[o + 7] = s.flags;
}

export function unpackSurface(a: ArrayLike<number>, o: number): SurfaceRecord {
  return { bucket: a[o], layer: a[o + 1], alphaRef: a[o + 2], luminosity: a[o + 3], translucency: a[o + 4], uvScrollU: a[o + 5], uvScrollV: a[o + 6], flags: a[o + 7] };
}

const INITIAL_ROWS = 16;

/** A growable RGBA32F texture of fixed-size items with row-coalesced dirty uploads. */
export class RowTexture {
  readonly width: number;
  private rows: number;
  private readonly floatsPerRow: number;
  private data: Float32Array;
  private dirty: Uint8Array;
  private tex: WebGLTexture | null = null;
  private glRows = 0;
  /** Highest item index written + 1. */
  private used = 0;
  private fullUpload = true;
  /** texSubImage2D calls issued by flush() since construction (a test hook). */
  uploadCalls = 0;
  /**
   * What `flush()` uploaded since the last `resetFrameStats()`: bytes sent, texSubImage2D calls (= contiguous runs of dirty rows; a re-upload of the
   * whole texture after growth or a context loss counts as one run) and how many of those were whole-texture re-uploads. Plain counters, no allocation.
   */
  frameBytes = 0;
  frameRuns = 0;
  frameFullUploads = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly cache: GlStateCache,
    private readonly unit: number,
    readonly texelsPerItem: number,
    readonly itemsPerRow: number,
    private readonly maxRows: number,
  ) {
    this.width = itemsPerRow * texelsPerItem;
    this.floatsPerRow = this.width * 4;
    this.rows = INITIAL_ROWS;
    this.data = new Float32Array(this.rows * this.floatsPerRow);
    this.dirty = new Uint8Array(this.rows);
  }

  get texture(): WebGLTexture | null { return this.tex; }
  get rowCount(): number { return this.rows; }
  get itemCapacity(): number { return this.rows * this.itemsPerRow; }
  get maxItems(): number { return this.maxRows * this.itemsPerRow; }
  get itemFloats(): number { return this.texelsPerItem * 4; }
  /** Read access to the shadow (tests, packers). */
  get shadow(): Float32Array { return this.data; }

  private ensure(items: number): void {
    if (items > this.maxItems) throw new Error(`RowTexture: item ${items - 1} exceeds the device limit of ${this.maxItems} items`);
    const needRows = Math.ceil(items / this.itemsPerRow);
    if (needRows <= this.rows) return;
    let rows = this.rows;
    while (rows < needRows) rows *= 2;
    rows = Math.min(rows, this.maxRows);
    const data = new Float32Array(rows * this.floatsPerRow);
    data.set(this.data);
    const dirty = new Uint8Array(rows);
    dirty.set(this.dirty);
    this.data = data; this.dirty = dirty; this.rows = rows;
    this.fullUpload = true;
  }

  /** The float view of item `index` (grows the texture as needed) and marks its row dirty: write through the returned view. */
  item(index: number): Float32Array {
    this.ensure(index + 1);
    this.dirty[Math.floor(index / this.itemsPerRow)] = 1;
    if (index >= this.used) this.used = index + 1;
    const f = this.itemFloats;
    return this.data.subarray(index * f, index * f + f);
  }

  /**
   * Like `item(index)` (grows the texture, marks the row dirty) but returns the float offset of the item inside `shadow` instead of a subarray view,
   * so a per-frame writer allocates nothing. Read `shadow` AFTER this call: growth replaces the array.
   */
  itemOffset(index: number): number {
    this.ensure(index + 1);
    this.dirty[Math.floor(index / this.itemsPerRow)] = 1;
    if (index >= this.used) this.used = index + 1;
    return index * this.texelsPerItem * 4;
  }

  resetFrameStats(): void { this.frameBytes = 0; this.frameRuns = 0; this.frameFullUploads = 0; }

  /** Upload work the next `flush()` would do: dirty rows, or 1 when the GL texture is missing or must be rebuilt. 0 = what the GPU holds is current. */
  get pendingRows(): number {
    if (!this.tex || this.fullUpload || this.glRows !== this.rows) return 1;
    let n = 0;
    for (let r = 0; r < this.rows; r++) if (this.dirty[r]) n++;
    return n;
  }

  /** Upload what changed: one texSubImage2D per run of dirty rows (or a whole re-upload after the texture grew). */
  flush(): void {
    const gl = this.gl;
    const usedRows = Math.max(1, Math.ceil(this.used / this.itemsPerRow));
    if (!this.tex || this.fullUpload || this.glRows !== this.rows) {
      const old = this.tex;
      this.cache.unpackDefaults();
      const tex = gl.createTexture();
      this.cache.bindTexture2D(this.unit, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, this.width, this.rows);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.width, usedRows, gl.RGBA, gl.FLOAT, this.data.subarray(0, usedRows * this.floatsPerRow));
      this.cache.note(7);
      this.uploadCalls++;
      this.frameBytes += usedRows * this.floatsPerRow * 4; this.frameRuns++; this.frameFullUploads++;
      this.tex = tex; this.glRows = this.rows; this.fullUpload = false;
      this.dirty.fill(0);
      if (old) { gl.deleteTexture(old); this.cache.note(); }
      return;
    }
    let r = 0;
    let bound = false;
    while (r < usedRows) {
      if (!this.dirty[r]) { r++; continue; }
      let e = r;
      while (e < usedRows && this.dirty[e]) e++;
      // bindTexture2D returns early when its shadow says this unit already holds the texture, WITHOUT making the unit active, and texSubImage2D goes to the
      // ACTIVE unit's texture: select the unit explicitly (a host that does not invalidate the cache between frames would otherwise patch another texture).
      if (!bound) { this.cache.unpackDefaults(); this.cache.bindTexture2D(this.unit, this.tex); this.cache.activeTexture(this.unit); bound = true; }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, this.width, e - r, gl.RGBA, gl.FLOAT, this.data, r * this.floatsPerRow); // srcOffset form (in elements): no subarray view per upload, so a frame that moves parts allocates nothing
      this.cache.note();
      this.uploadCalls++;
      this.frameBytes += (e - r) * this.floatsPerRow * 4; this.frameRuns++;
      this.dirty.fill(0, r, e);
      r = e;
    }
  }

  /** The GL context was lost and restored: forget the texture; the next flush re-creates it and re-uploads the whole shadow. */
  contextLost(): void {
    this.tex = null; this.glRows = 0; this.fullUpload = true;
  }

  dispose(): void {
    if (this.tex) this.gl.deleteTexture(this.tex);
    this.tex = null;
  }
}

/** The part-matrix texture (texture unit TEX_UNIT_PARTS). */
export class PartMatrices {
  readonly tex: RowTexture;
  /**
   * The per-part UV velocity texture: one RGBA32F texel (velU, velV, swayZ, swayPhase) per part index, `partsPerRow * PART_TEXELS` per row (the width of `tex`). A part's xy is read only
   * when its texel-3 flag (PART_UV_FLAG) is set, its zw only when PART_SWAY_FLAG is (`packSwayZ`), so a row nothing wrote costs nothing and the texture grows only as far as the highest
   * scrolling or swaying part.
   */
  readonly uv: RowTexture;

  constructor(gl: WebGL2RenderingContext, cache: GlStateCache, limits: Limits) {
    this.tex = new RowTexture(gl, cache, TEX_UNIT_PARTS, PART_TEXELS, partsPerRow(limits), limits.maxTextureSize);
    this.uv = new RowTexture(gl, cache, TEX_UNIT_PART_UV, 1, partsPerRow(limits) * PART_TEXELS, limits.maxTextureSize);
  }

  /** Rows whose texel 3 y/z/w have been written since the row was last released (1 = holds a live part's meta). */
  private metaLive = new Uint8Array(1024);
  /** Sway records kept aside until the foliage switch first turns on (`setSway`, `activateSway`): per part index, the packed z, the phase and whether one is held. */
  private pendHas = new Uint8Array(1024);
  private pendZ = new Float32Array(1024);
  private pendPh = new Float32Array(1024);
  private pendCount = 0;
  private swayLive = false;

  /**
   * Place part `index`: its matrix and block (see packPart). This is the PLACEMENT write, safe to call again to move a part: it never touches the
   * part's light set, translucency or luminosity once they exist. The first `set` of a row (or the first after `release`) initialises them to
   * the defaults (-1, 0, -1); change them with `setLighting`. A part index that is freed and reused must be `release`d first (World does), or the new
   * part would inherit the old one's meta.
   */
  set(index: number, m: ArrayLike<number>, blockOrigin: ArrayLike<number>, blockIndex: number): void {
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= MAX_BLOCKS) throw new Error(`PartMatrices.set: block index ${blockIndex} outside 0..${MAX_BLOCKS - 1}`);
    const o = this.tex.itemOffset(index);
    if (index >= this.metaLive.length) {
      let n = this.metaLive.length;
      while (n <= index) n *= 2;
      const grown = new Uint8Array(n);
      grown.set(this.metaLive);
      this.metaLive = grown;
    }
    const row = this.tex.shadow; // after itemOffset: growth replaces the array. Written in place: a per-frame mover (dynamic parts) allocates nothing.
    if (this.metaLive[index] === 0) {
      packPart(row, o, m, blockOrigin, blockIndex);
      this.metaLive[index] = 1;
    } else {
      const y = row[o + 13], z = row[o + 14], w = row[o + 15];
      packPart(row, o, m, blockOrigin, blockIndex, y, z, w, (row[o + 12] | 0) >> 12);
    }
  }

  /** Change the named fields of part `index`'s texel 3 (the others keep their value). The row must have been placed with `set`. Validated: see validatePartMeta. */
  setLighting(index: number, meta: PartMeta): void {
    validatePartMeta(meta);
    if (index >= this.metaLive.length || this.metaLive[index] === 0) throw new Error(`PartMatrices.setLighting: part ${index} has not been placed with set()`);
    const row = this.tex.item(index);
    if (meta.lightSet !== undefined) row[13] = meta.lightSet;
    if (meta.translucency !== undefined) row[14] = meta.translucency;
    if (meta.luminosity !== undefined) row[15] = meta.luminosity;
  }

  /**
   * Re-pose an already placed part, in place: texels 0-2 (the affine) and the block index are rewritten, the part's light set, translucency and
   * luminosity are carried over unchanged. Allocates nothing (a per-frame writer: billboard parts), and marks only the part's row dirty, so it
   * coalesces with every other row write into the same `flush()` upload. The part must have been placed with `set`.
   */
  setPose(index: number, m: ArrayLike<number>, blockOrigin: ArrayLike<number>, blockIndex: number): void {
    if (index >= this.metaLive.length || this.metaLive[index] === 0) throw new Error(`PartMatrices.setPose: part ${index} has not been placed with set()`);
    const o = this.tex.itemOffset(index);
    const row = this.tex.shadow; // after itemOffset: growth replaces the array
    packPart(row, o, m, blockOrigin, blockIndex, row[o + 13], row[o + 14], row[o + 15], (row[o + 12] | 0) >> 12);
  }

  /** `setLighting({ lightSet })` for a hot path: no object, no validation (the caller passes a value `lightSetValue` made); writes (and dirties the row) only when it changes. */
  setLightSetFast(index: number, value: number): void {
    const sh = this.tex.shadow;
    if (sh[index * 16 + 13] === value) return;
    this.tex.item(index)[13] = value;
  }

  /**
   * `setLighting({ translucency, luminosity })` for a hot path (A4.0: the dynamic band writes it with every row it places), plus the part diffuse's dq (A4.7,
   * `diffuseQOf`; 0 = the material's own): no object, no validation (the
   * caller passes a clamped translucency, a luminosity that is -1 or in 0..1 and a dq in 0..255), and a write (and a dirty row) only when a value changes. The row must have
   * been placed with `set`; an unplaced row is ignored, so the caller keeps the values and writes them after its first `set`.
   */
  setFadeFast(index: number, translucency: number, luminosity: number, diffuseQ = 0): void {
    if (index >= this.metaLive.length || this.metaLive[index] === 0) return;
    const sh = this.tex.shadow, o = index * 16;
    const x = sh[o + 12] | 0;
    if (sh[o + 14] === translucency && sh[o + 15] === luminosity && ((x >> 12) & DIFFUSE_Q_MAX) === diffuseQ) return;
    this.tex.itemOffset(index); // marks the row dirty without the subarray view `item` would allocate
    const row = this.tex.shadow;
    row[o + 12] = (x & (DIFFUSE_STEP - 1)) + (diffuseQ + ((x >> 12) & (PART_UV_FLAG | PART_SWAY_FLAG))) * DIFFUSE_STEP; row[o + 14] = translucency; row[o + 15] = luminosity; // the scroll and sway flags are kept
  }

  /**
   * Texture scroll of part `index` (retail `CGfxObj::TexVelocity @ 005341d0`): the UV velocity (uv units per second) the shaders integrate against the frame time and add to every
   * subset's surface UV. (0, 0) clears the part's flag (it reads nothing again); anything else sets it and writes the texel. Writes (and dirties a row) only on a change; the row must have
   * been placed with `set` (an unplaced row is ignored, so the caller keeps the values and writes them after its first `set`). Allocates nothing once the texture holds the row.
   */
  setUvVelocityFast(index: number, u: number, v: number): void {
    if (index >= this.metaLive.length || this.metaLive[index] === 0) return;
    const sh = this.tex.shadow, o = index * 16;
    const x = sh[o + 12] | 0;
    const on = ((x >> 12) & PART_UV_FLAG) !== 0;
    if (u !== 0 || v !== 0) {
      if (on) { const us = this.uv.shadow, uo = index * 4; if (us[uo] === u && us[uo + 1] === v) return; }
      const uo = this.uv.itemOffset(index);
      const us = this.uv.shadow;
      us[uo] = u; us[uo + 1] = v;
      if (!on) { this.tex.itemOffset(index); this.tex.shadow[o + 12] = x + PART_UV_FLAG * DIFFUSE_STEP; }
    } else if (on) {
      this.tex.itemOffset(index); this.tex.shadow[o + 12] = x - PART_UV_FLAG * DIFFUSE_STEP;
    }
  }

  /**
   * Foliage sway of part `index` (`packSwayZ(rise, height)`, `phase` in [0, 1)). Until the host's `foliage` switch first turns on (`activateSway`) the record is only KEPT here, in three small CPU
   * arrays: nothing is written to the UV texture or the part row, so a Classic build never grows or uploads the texture for sway. From the first activation the part is marked as vegetation
   * (PART_SWAY_FLAG) and its record written to the zw of its texel in the UV texture; both are load-time data, nothing here runs per frame, and the sway program variant (bound only while the switch
   * is on) moves the part. The xy of the texel are zeroed when the part does not scroll, so a reused row never inherits an old velocity. The row must have been placed with `set` (an unplaced row
   * is ignored).
   */
  setSway(index: number, rise: number, height: number, phase: number): void {
    if (index >= this.metaLive.length || this.metaLive[index] === 0) return;
    const z = packSwayZ(rise, height);
    if (this.swayLive) { this.writeSway(index, z, phase); return; }
    if (index >= this.pendHas.length) {
      const n = Math.max(index + 1, this.pendHas.length * 2);
      const has = new Uint8Array(n), zs = new Float32Array(n), ph = new Float32Array(n);
      has.set(this.pendHas); zs.set(this.pendZ); ph.set(this.pendPh);
      this.pendHas = has; this.pendZ = zs; this.pendPh = ph;
    }
    this.pendHas[index] = 1; this.pendZ[index] = z; this.pendPh[index] = phase; this.pendCount++;
  }

  private writeSway(index: number, z: number, phase: number): void {
    const sh = this.tex.shadow, o = index * 16;
    const x = sh[o + 12] | 0;
    const uvOn = ((x >> 12) & PART_UV_FLAG) !== 0;
    const uo = this.uv.itemOffset(index);
    const us = this.uv.shadow;
    if (!uvOn) { us[uo] = 0; us[uo + 1] = 0; }
    us[uo + 2] = z; us[uo + 3] = phase;
    if (((x >> 12) & PART_SWAY_FLAG) === 0) { this.tex.itemOffset(index); this.tex.shadow[o + 12] = x + PART_SWAY_FLAG * DIFFUSE_STEP; }
  }

  /** True from the first `activateSway`: sway records are written as they come. */
  get swayActive(): boolean { return this.swayLive; }

  /** Sway records kept aside and not yet written (a test hook: 0 once activated). */
  get swayPending(): number { return this.pendCount; }

  /** The host's `foliage` switch is on for the first time: write every record kept aside (the flag bit and the zw of the UV texel), then write later records as they come. Once. */
  activateSway(): void {
    if (this.swayLive) return;
    this.swayLive = true;
    for (let i = 0; i < this.pendHas.length; i++) {
      if (this.pendHas[i] === 0) continue;
      this.pendHas[i] = 0;
      if (i < this.metaLive.length && this.metaLive[i] !== 0) this.writeSway(i, this.pendZ[i], this.pendPh[i]);
    }
    this.pendCount = 0;
  }

  /** The sway record part `index`'s shader reads into `out` (rise and height as quantised, the phase): false when its flag is clear (a test hook: what the draw side receives). */
  swayOf(index: number, out: { rise: number; height: number; phase: number }): boolean {
    const x = this.tex.shadow[index * 16 + 12] | 0;
    if (((x >> 12) & PART_SWAY_FLAG) === 0) return false;
    unpackSwayZ(this.uv.shadow[index * 4 + 2], out);
    out.phase = this.uv.shadow[index * 4 + 3];
    return true;
  }

  /** The (u, v) velocity part `index`'s shader reads into `out`: (0, 0) when its flag is clear (a test hook: what the draw side receives). */
  uvVelocityOf(index: number, out: { u: number; v: number }): void {
    const x = this.tex.shadow[index * 16 + 12] | 0;
    if (((x >> 12) & PART_UV_FLAG) === 0) { out.u = 0; out.v = 0; return; }
    out.u = this.uv.shadow[index * 4]; out.v = this.uv.shadow[index * 4 + 1];
  }

  /** Mark part `index` (drawn by the `mesh` program) as a building shell part: it takes the building detail texture (PART_DETAIL_BUILDING). Writes only when it changes. */
  setBuildingDetail(index: number): void {
    const sh = this.tex.shadow;
    if (sh[index * 16 + 13] === PART_DETAIL_BUILDING) return;
    this.tex.item(index)[13] = PART_DETAIL_BUILDING;
  }

  /** The part index is being freed: its next `set` starts from the default meta again. */
  release(index: number): void {
    if (index >= this.metaLive.length) return;
    this.metaLive[index] = 0;
    if (index < this.pendHas.length && this.pendHas[index] !== 0) { this.pendHas[index] = 0; this.pendCount--; }
    // a released row loses its flag with its part (hygiene: a dead row is never drawn, and `set` on a released row resets the field anyway; a pose update on a LIVE row keeps it)
    const o = index * 16, x = this.tex.shadow[o + 12] | 0;
    const gone = ((x >> 12) & PART_UV_FLAG) + ((x >> 12) & PART_SWAY_FLAG);
    if (gone !== 0) { this.tex.itemOffset(index); this.tex.shadow[o + 12] = x - gone * DIFFUSE_STEP; }
  }

  flush(): void { this.tex.flush(); this.uv.flush(); }
  dispose(): void { this.tex.dispose(); this.uv.dispose(); }
}

/** The surface-record texture (texture unit TEX_UNIT_SURFACES). */
export class SurfaceRecords {
  readonly tex: RowTexture;

  constructor(gl: WebGL2RenderingContext, cache: GlStateCache, limits: Limits) {
    this.tex = new RowTexture(gl, cache, TEX_UNIT_SURFACES, SURFACE_TEXELS, surfacesPerRow(limits), limits.maxTextureSize);
  }

  set(slot: number, s: SurfaceRecord): void {
    packSurface(this.tex.item(slot), 0, s);
  }

  flush(): void { this.tex.flush(); }
  dispose(): void { this.tex.dispose(); }
}
