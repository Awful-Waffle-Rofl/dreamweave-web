/**
 * TEXTURE_2D_ARRAY buckets keyed by (width, height, format, wrap).
 *
 * Every distinct image is one layer of the bucket that matches its size. Layers are reference counted by a caller-chosen image
 * id, freed layers are reused, and a full bucket doubles its layer count: a new texture, into which the GPU copies every layer the
 * old one holds current (`copyLayers`); only layers it does not hold (new ones, a changed chain) are uploaded from the CPU copy kept
 * per layer. Mip chains are complete: the caller gives level 0 (a box-filtered chain is built here, averaging in GAMMA space like
 * retail's D3D9 mip generation) or the whole chain.
 *
 * Limits (policy follows the renderer's former object batch, but every number derives from the device):
 *  - layers per bucket <= min(MAX_ARRAY_TEXTURE_LAYERS, floor(MAX_GROUP_BYTES / (w*h*4))); a bucket whose single layer would
 *    exceed MAX_GROUP_BYTES, or an image wider/taller than MAX_TEXTURE_SIZE, is refused (acquire returns null);
 *    A caller that passes `overflow` gets another bucket of the same size when that size's buckets are all full (a crowd's clothes are
 *    hundreds of 256x256 images, and one bucket holds 192); any other caller uses the size's first bucket only, and is refused when it is full;
 *  - all buckets together hold at most `maxTotalBytes` of level-0 bytes (new bucket or growth that would pass it is refused).
 *  The budgets count LEVEL 0 only, as the renderer's textureArrayGroup.ts does (policy parity). Real memory is larger: the mip
 *  chain adds 1/3, and every layer is held twice (GPU texture plus the CPU copy of the whole chain used to rebuild after a context loss),
 *  so a full budget costs about 2 * 4/3 = 2.7x its number (48 MiB per bucket -> ~128 MiB resident, 512 MiB total -> ~1365 MiB).
 *
 * Format: 'rgba8' only. Textures are plain 8-bit RGBA sampled WITHOUT an sRGB decode, as retail's D3D9 does (see shaders/common.ts);
 * SRGB8_ALPHA8 was dropped with the three-style round trip. Wrap: 'repeat' or 'clamp' (retail's TEXADDRESS_CLAMP for unstippled surfaces);
 * 'clampU' / 'clampV' clamp one axis and repeat the other (a cut-out card that tiles along one side only, world/CardEdges.ts).
 *
 * Uploads happen in `flush()`, bound on TEX_UNIT_ARRAY through the state cache so the cache stays truthful.
 */
import type { GlStateCache } from './GlStateCache.js';
import type { Limits } from './Capabilities.js';
import { TEX_UNIT_ARRAY } from './Units.js';
import { RETAIL_MIN_TEX_SIZE } from '@ac/world-geom';
import { COVERAGE_BUDGET_MS, coverageChain, coverageCredit, estimateCoverageMs } from './CoverageMips.js';
import { linkInFlight } from './LinkQueue.js';

export type ArrayFormat = 'rgba8';
export type WrapMode = 'repeat' | 'clamp' | 'clampU' | 'clampV';

export interface ArrayKey {
  width: number;
  height: number;
  format?: ArrayFormat;
  wrap?: WrapMode;
}

export interface LayerHandle {
  /** Stable bucket index (never reused). */
  bucket: number;
  layer: number;
}

/** CPU bytes (level 0) one bucket may hold, as textureArrayGroup.ts's MAX_GROUP_BYTES. */
export const MAX_GROUP_BYTES = 48 * 1024 * 1024;
/**
 * CPU bytes (level 0) all buckets may hold together. 512 MiB (owner decision 2026-12-13; textureArrayGroup.ts's MAX_REGISTRY_ARRAY_BYTES is 128 MiB): a long session on 128 MiB spent the
 * budget and left late textures flat or shrunk. `?acgl2texbudget=<MiB>` lowers it again for measurement.
 */
export const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const START_LAYERS = 16;
/**
 * A new bucket starts with at most this many level-0 bytes of layers (at least one layer): a 512x512 bucket opens with 2 layers, not 16. The byte budget counts a bucket's
 * CAPACITY, not its live layers, so 16 layers reserved for one rare size held 40 of the 128 MiB idle at Eastham and left no room for the next size's bucket. A bucket grows
 * by doubling as before, so a dense one reaches its old capacity after a few more (cheap, small) regrowths.
 */
export const START_BUCKET_BYTES = 2 * 1024 * 1024;

/**
 * Retail builds at most this many mip levels for a texture (`ImgTex::CreateD3DTexture @ 0053edb0`: the level count is floor(log2(max side)) + 1, then
 * `if (4 < n) n = 4`), counted from the size the texture is created at, which is its top level after Environment Texture Detail's `size >> scale`.
 */
export const RETAIL_MAX_MIP_LEVELS = 4;

export function mipLevelCount(w: number, h: number): number {
  return Math.floor(Math.log2(Math.max(w, h))) + 1;
}

export function mipSize(w: number, h: number, level: number): [number, number] {
  return [Math.max(1, w >> level), Math.max(1, h >> level)];
}

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function linToSrgbByte(v: number): number { const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; return Math.round(Math.min(1, Math.max(0, c)) * 255); }

/**
 * A full mip chain (level 0 first) by 2x2 box filtering. Every channel is averaged in GAMMA space (retail's mip generation) unless
 * `space` is 'linear': then the colour channels are averaged in linear light and re-encoded (what a driver does for an SRGB8_ALPHA8
 * texture); alpha is always averaged as is.
 */
export function buildMipChain(level0: Uint8Array, w: number, h: number, space: FilterSpace = 'gamma'): Uint8Array[] {
  if (level0.length !== w * h * 4) throw new Error(`buildMipChain: ${level0.length} bytes for ${w}x${h}`);
  const chain: Uint8Array[] = [level0];
  const n = mipLevelCount(w, h);
  const halve = space === 'linear' ? halveLinear : halveGamma;
  for (let l = 1; l < n; l++) {
    const [pw, ph] = mipSize(w, h, l - 1);
    const [cw, ch] = mipSize(w, h, l);
    const dst = new Uint8Array(cw * ch * 4);
    halve(chain[l - 1], pw, ph, dst, cw, ch);
    chain.push(dst);
  }
  return chain;
}

// The two level builders run once per texel of every image that arrives, so they allocate nothing per texel. A source side of 1 texel is sampled twice (`right`, `down` = 0);
// an odd side drops its last column or row, as `max(1, side >> 1)` output texels read only the first `2 * output` ones.

/** One level in gamma space: each byte is Math.round of the four bytes' mean, `(a + b + c + d + 2) >> 2`, two bytes of a texel at a time (a 16-bit lane holds 4 * 255 + 2). */
function halveGamma(src: Uint8Array, pw: number, ph: number, dst: Uint8Array, cw: number, ch: number): void {
  const aligned = src.byteOffset % 4 === 0 ? src : src.slice(); // only a caller's level 0 can be an unaligned view
  const s = new Uint32Array(aligned.buffer, aligned.byteOffset, pw * ph);
  const d = new Uint32Array(dst.buffer);
  const right = pw > 1 ? 1 : 0, down = ph > 1 ? pw : 0;
  for (let y = 0, o = 0; y < ch; y++) {
    for (let x = 0, i = y * 2 * pw; x < cw; x++, o++, i += 2) {
      const a = s[i], b = s[i + right], c = s[i + down], e = s[i + down + right];
      const even = (a & 0x00ff00ff) + (b & 0x00ff00ff) + (c & 0x00ff00ff) + (e & 0x00ff00ff) + 0x00020002;
      const odd = ((a >>> 8) & 0x00ff00ff) + ((b >>> 8) & 0x00ff00ff) + ((c >>> 8) & 0x00ff00ff) + ((e >>> 8) & 0x00ff00ff) + 0x00020002;
      d[o] = ((even >>> 2) & 0x00ff00ff) | ((odd << 6) & 0xff00ff00); // the lanes go back where they came from, so byte order does not matter
    }
  }
}

/** One level with the colour channels averaged in linear light and alpha as is (a measurement mode, `?acgl2filter=linear`). */
function halveLinear(src: Uint8Array, pw: number, ph: number, dst: Uint8Array, cw: number, ch: number): void {
  const right = pw > 1 ? 4 : 0, down = ph > 1 ? pw * 4 : 0;
  for (let y = 0, o = 0; y < ch; y++) {
    for (let x = 0, a = y * 2 * pw * 4; x < cw; x++, o += 4, a += 8) {
      const b = a + right, c = a + down, e = c + right;
      for (let k = 0; k < 3; k++) dst[o + k] = linToSrgbByte((SRGB_TO_LIN[src[a + k]] + SRGB_TO_LIN[src[b + k]] + SRGB_TO_LIN[src[c + k]] + SRGB_TO_LIN[src[e + k]]) / 4);
      dst[o + 3] = (src[a + 3] + src[b + 3] + src[c + 3] + src[e + 3] + 2) >> 2;
    }
  }
}

interface LayerRec {
  id: string | number;
  bucket: number;
  layer: number;
  refs: number;
  /** The plain box chain (level 0 first). */
  levels: Uint8Array[];
  /**
   * The alpha-test reference byte of a cut-out texture (retail's 100 or 200), 0 for a texture no alpha test reads. A cut-out layer can take a coverage-preserving chain
   * (`setCoverageMips`); others never do.
   */
  cutoutRef: number;
  /** The coverage chain (level 0 shared with `levels`), once built. Kept while the effect is off, so switching it on again costs an upload and no rebuild. */
  cov: Uint8Array[] | null;
  /** The coarsest level `cov` has scaled (levels past it are the box levels: the sampler's chain cap never reads them). */
  covTop: number;
  /** The chain the GPU copy of this layer holds (or will hold after its pending upload): the coverage chain when true. */
  covApplied: boolean;
  /** In the coverage queue (`coverageQueue`): its chain differs from what the effect wants. */
  covQueued: boolean;
  /** The first mip level the next upload of this layer writes (0 = the whole chain; a coverage flip changes levels 1 and up only). Reset to the level count after an upload. */
  dirtyFrom: number;
}

interface Bucket {
  index: number;
  width: number;
  height: number;
  format: ArrayFormat;
  wrap: WrapMode;
  mipLevels: number;
  maxLayers: number;
  capacity: number;
  glCapacity: number;
  texture: WebGLTexture | null;
  next: number;
  free: number[];
  live: Map<number, LayerRec>;
  /** Layers waiting for upload (ignored when `fullUpload`). */
  pending: number[];
  /** The GL texture must be (re)created and every live layer uploaded. */
  fullUpload: boolean;
  /** The anisotropy level set on the GL texture (0 = not set yet: a new or restored texture). */
  aniso: number;
  /** The minification filter set on the GL texture, as a MIP_FILTER_INDEX (-1 = not set yet). */
  minMode: number;
  /** The TEXTURE_BASE_LEVEL set on the GL texture (0 on a new or restored texture). */
  baseLevel: number;
  /** The TEXTURE_MAX_LEVEL set on the GL texture (the last stored level on a new or restored one: the GL default samples exactly that). */
  maxLevel: number;
}

/**
 * Retail's Texture Filtering as the MIP filter it picks (RenderDeviceD3D::SetSamplerFilterMode @ 005a3350): Trilinear, Sharp and Anisotropic keep
 * LINEAR mips ('linear'); Bilinear demotes the mip filter to POINT ('nearest': the nearest level, linearly filtered inside it); 'none' is a
 * sampler with no mip chain at all (the AC1999 client; the base level alone).
 */
export type MipFilter = 'linear' | 'nearest' | 'none';
const MIP_FILTER_INDEX: Readonly<Record<MipFilter, number>> = { linear: 0, nearest: 1, none: 2 };

/**
 * The TEXTURE_MAX_LEVEL for a bucket whose top level is `base`: `cap` levels from it (retail's chain length), never past the stored chain. cap 0 = no cap:
 * the last stored level, which is what a GL texture with the default max level samples anyway.
 */
export function bucketMaxLevel(mipLevels: number, base: number, cap: number): number {
  const last = mipLevels - 1;
  return cap > 0 ? Math.min(last, base + cap - 1) : last;
}

/**
 * The retail floor on a shrunk texture: `ImgTex::CreateD3DTexture @ 0053edb0` shifts each side by the texture scale but not below
 * `min_tex_size` (world-geom RETAIL_MIN_TEX_SIZE = 8; a side already smaller keeps its size). The largest shift <= `shift` that keeps
 * BOTH sides at or above the floor: a texture whose one side sits at the floor stays as it is (retail would still shrink its other side;
 * a base level cannot change the aspect ratio).
 */
export function bucketBaseLevel(width: number, height: number, shift: number, mipLevels: number): number {
  let s = 0;
  const floor = RETAIL_MIN_TEX_SIZE;
  while (s < shift && s + 1 < mipLevels && (width >> (s + 1)) >= Math.min(width, floor) && (height >> (s + 1)) >= Math.min(height, floor)) s++;
  return s;
}

/**
 * The colour space texels are filtered in. 'gamma' (the default) is retail's for textures built by `ImgTex::CreateD3DTexture @ 0053edb0`:
 * plain RGBA8, filtering on the display-encoded bytes, and a box-filtered mip chain (`D3DXFilterTexture` is called with filter 0x70005, box
 * plus the three mirror flags and no SRGB_IN / SRGB_OUT bits: acclient-decompiled.c:302591, the only call of it in the client), with no sRGB
 * sampler setters in `RenderDeviceD3D` are address mode, filter mode and mip LOD bias only (SetSamplerAddressMode @ 005a3310,
 * SetSamplerFilterMode @ 005a3350, SetSamplerMipmapLODBias @ 005a3410). `ImgTex::Load`, `RestoreResource` and `CreateFromRenderSurface_Internal`
 * all call CreateD3DTexture; `RenderTexture::ConstructTexture @ 0044ba70` (dat-supplied levels) has the one caller GetSubObjects. That world and
 * terrain textures take the ImgTex path is NOT traced here [?]; the sampler fact holds for both.
 * 'linear' is three.js's: SRGB8_ALPHA8 storage (the sampler decodes before it filters) and a mip chain averaged in linear light; the shader
 * must encode the sample again (ShaderParams.linearTex). It exists to MEASURE how much of the difference between acgl2 and three.js is
 * filtering space (tools/acgl2-live-twin.sh with ?acgl2filter=linear); it is not a look the world should ship.
 */
export type FilterSpace = 'gamma' | 'linear';

export interface TextureArraysOptions {
  maxGroupBytes?: number;
  maxTotalBytes?: number;
  startLayers?: number;
  /** Level-0 bytes a new bucket opens with at most (default START_BUCKET_BYTES; at least one layer). */
  startBucketBytes?: number;
  /** Default 'gamma' (retail). See FilterSpace. */
  filterSpace?: FilterSpace;
}

export class TextureArrays {
  private readonly buckets: Bucket[] = [];
  /** Every bucket of one (size, format, wrap), in the order they opened: more than one only for callers that pass `overflow`. */
  private readonly byKey = new Map<string, Bucket[]>();
  private readonly byId = new Map<string | number, LayerRec>();
  private readonly maxGroupBytes: number;
  private readonly maxTotalBytes: number;
  private readonly startLayers: number;
  private readonly startBucketBytes: number;
  /** The space this array filters in (see FilterSpace). */
  readonly filterSpace: FilterSpace;
  /** EXT_texture_filter_anisotropic's TEXTURE_MAX_ANISOTROPY_EXT, or 0 when the device lacks it. */
  private readonly anisoParam: number;
  /** The device's largest anisotropy (1 without the extension). */
  readonly maxAnisotropy: number;
  /** The level the next `flush` applies to every texture (1 = isotropic, the default). */
  private wantAniso = 1;
  /** The minification filter the next `flush` applies to every texture (retail Trilinear: 'linear'). */
  private wantMip: MipFilter = 'linear';
  /** The retail texture scale (a power-of-two shift of every texture's size) the next `flush` applies as the base mip level; 0 = full size. */
  private wantShift = 0;
  /** How many mip levels from the top level the sampler may use (retail's chain length, RETAIL_MAX_MIP_LEVELS); 0 = the whole stored chain. */
  private wantMaxLevels = 0;
  /** The `foliage` effect's texture half is on: cut-out layers draw from their coverage chain (see `setCoverageMips`). */
  private covOn = false;
  /** Cut-out layers whose chain is not the one wanted, oldest first (stepped by `stepCoverage`). */
  private readonly coverageQueue: LayerRec[] = [];
  /** Build credit in estimated ms (see `coverageCredit`): starts as one full burst, like the old window. */
  private covCredit = COVERAGE_BUDGET_MS;
  /** Whether a framebuffer can read an array layer on this context (undefined: not asked yet). Asked with the first texture made: the answer waits for the GPU process. */
  private canCopy: boolean | undefined;
  /** Every live cut-out layer (so a switch can queue them all). */
  private readonly cutouts = new Set<LayerRec>();
  /** Counters of the coverage work (a debug report). */
  readonly coverageStats = { built: 0, flipped: 0, deferred: 0, tooBig: 0 };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, private readonly limits: Limits, opts: TextureArraysOptions = {}) {
    this.maxGroupBytes = opts.maxGroupBytes ?? MAX_GROUP_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
    this.startLayers = opts.startLayers ?? START_LAYERS;
    this.startBucketBytes = opts.startBucketBytes ?? START_BUCKET_BYTES;
    this.filterSpace = opts.filterSpace ?? 'gamma';
    const ext = gl.getExtension('EXT_texture_filter_anisotropic') as { TEXTURE_MAX_ANISOTROPY_EXT: number; MAX_TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
    this.anisoParam = ext ? ext.TEXTURE_MAX_ANISOTROPY_EXT : 0;
    this.maxAnisotropy = ext ? Math.max(1, Math.floor(Number(gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)) : 1;
  }

  /**
   * Anisotropic filtering for every array texture (retail's Texture Filtering = Anisotropic: the sampler's max anisotropy at the device cap).
   * The level is clamped to [1, device max]; 1 (the default) leaves the filter isotropic. Applied at the next `flush`, to the existing
   * textures and to every one made after; without the extension it does nothing. Cheap to call every frame (no GL until the level changes).
   */
  setAnisotropy(level: number): void {
    const n = Math.floor(Number.isFinite(level) ? level : 1);
    this.wantAniso = Math.min(this.maxAnisotropy, Math.max(1, n));
  }

  /** The level `flush` applies (after the clamp). */
  get anisotropy(): number { return this.wantAniso; }

  /**
   * The mip filter for every array texture (retail's Texture Filtering: see MipFilter). Applied at the next `flush` to the existing textures and
   * to every one made after (a texParameteri per texture, only when the choice changes). An unknown value is 'linear'.
   */
  setMipFilter(mode: MipFilter): void { this.wantMip = typeof mode === 'string' && Object.hasOwn(MIP_FILTER_INDEX, mode) ? mode : 'linear'; }
  get mipFilter(): MipFilter { return this.wantMip; }

  /**
   * Retail's texture scale for these textures (Environment Texture Detail: `ImgTex::CreateD3DTexture @ 0053edb0` allocates every texture at
   * `size >> scale`): every texture is drawn from mip level `shift` as if it were its top level (TEXTURE_BASE_LEVEL), floored at the retail
   * minimum size (`bucketBaseLevel`). The chain is already stored, averaged in gamma space as retail's `D3DXFilterTexture` does, so no
   * upload happens and the change is live. Applied at the next `flush`; an integer >= 0 (anything else is 0).
   */
  setBaseShift(shift: number): void {
    const v = Number.isFinite(shift) && shift > 0 ? Math.floor(shift) : 0;
    if (v === this.wantShift) return;
    this.wantShift = v;
    this.requeueCoverageTops();
  }
  get baseShift(): number { return this.wantShift; }

  /**
   * Retail's chain length: a texture has at most `n` mip levels counted from its top level (`ImgTex::CreateD3DTexture @ 0053edb0`: 4), so the sampler is
   * kept from reading coarser levels than retail has (TEXTURE_MAX_LEVEL = top level + n - 1), where a distant surface would otherwise go on to 1 px. 0 (the
   * default) keeps the whole stored chain. Applied at the next `flush`; an integer >= 0 (anything else is 0).
   */
  setMaxMipLevels(n: number): void {
    const v = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (v === this.wantMaxLevels) return;
    this.wantMaxLevels = v;
    this.requeueCoverageTops();
  }
  get maxMipLevels(): number { return this.wantMaxLevels; }

  /** The max level a bucket's texture is set to now (tests). */
  maxLevelOf(bucket: number): number { const b = this.buckets[bucket]; return b ? bucketMaxLevel(b.mipLevels, bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels), this.wantMaxLevels) : 0; }

  /** The base level a bucket's texture is set to now (tests). */
  baseLevelOf(bucket: number): number { const b = this.buckets[bucket]; return b ? bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels) : 0; }

  get bucketCount(): number { return this.buckets.length; }

  /** Layers a bucket of this size may hold on this device (0 = refused). */
  maxLayersFor(width: number, height: number): number {
    if (width < 1 || height < 1 || width > this.limits.maxTextureSize || height > this.limits.maxTextureSize) return 0;
    return Math.max(0, Math.min(this.limits.maxArrayTextureLayers, Math.floor(this.maxGroupBytes / (width * height * 4))));
  }

  /** The books of every array: each bucket's size, wrap, layers in use and capacity, and the level-0 bytes held against the budget (a debug report; allocates). */
  summary(): { budgetBytes: number; heldBytes: number; buckets: Array<{ w: number; h: number; wrap: WrapMode; live: number; capacity: number; maxLayers: number }> } {
    return {
      budgetBytes: this.maxTotalBytes, heldBytes: this.totalBytes(),
      buckets: this.buckets.map((b) => ({ w: b.width, h: b.height, wrap: b.wrap, live: b.live.size, capacity: b.capacity, maxLayers: b.maxLayers })),
    };
  }

  private totalBytes(): number {
    let n = 0;
    for (const b of this.buckets) n += b.capacity * b.width * b.height * 4;
    return n;
  }

  /**
   * The bucket the next image of this size goes in. Without `overflow`: the size's first bucket, full or not. With it: the first that has a layer free (so a layer given back is used
   * again before anything grows), else the newest while it may still grow, else a new one. Null when a new one is needed and refused.
   */
  private bucketFor(key: ArrayKey, overflow: boolean): Bucket | null {
    const format = key.format ?? 'rgba8';
    const wrap = key.wrap ?? 'repeat';
    const k = `${key.width}x${key.height}:${format}:${wrap}`;
    const have = this.byKey.get(k);
    if (have) {
      if (!overflow) return have[0];
      for (const b of have) if (b.free.length > 0 || b.next < b.capacity) return b;
      const newest = have[have.length - 1];
      if (newest.capacity < newest.maxLayers) return newest;
    }
    const maxLayers = this.maxLayersFor(key.width, key.height);
    if (maxLayers < 1) return null;
    const capacity = Math.max(1, Math.min(this.startLayers, maxLayers, Math.floor(this.startBucketBytes / (key.width * key.height * 4))));
    if (this.totalBytes() + capacity * key.width * key.height * 4 > this.maxTotalBytes) return null;
    const b: Bucket = {
      index: this.buckets.length, width: key.width, height: key.height, format, wrap, mipLevels: mipLevelCount(key.width, key.height),
      maxLayers, capacity, glCapacity: 0, texture: null, next: 0, free: [], live: new Map(), pending: [], fullUpload: true, aniso: 0, minMode: -1, baseLevel: 0, maxLevel: mipLevelCount(key.width, key.height) - 1,
    };
    this.buckets.push(b);
    if (have) have.push(b); else this.byKey.set(k, [b]);
    return b;
  }

  /**
   * Take (or share, by `imageId`) a layer for an image. `levels` is level 0 alone or the full chain. Null when the bucket is
   * refused or full. A repeated `imageId` returns the same layer and bumps its count (the key must match).
   * `cutoutRef` (0..255, default 0): the alpha-test reference byte a clip surface tests this image with; non-zero marks the layer a cut-out, which takes a coverage-preserving mip chain while
   * `setCoverageMips(true)` is in force. A repeated acquire may add the mark, never remove it.
   * `overflow` (default false): when this size's bucket is full, take a layer in another of the same size instead of refusing (the byte budget still refuses). Only for a caller that
   * binds the bucket its handle names; the terrain arrays draw from one bucket, so they leave it off.
   */
  acquire(imageId: string | number, key: ArrayKey, levels: Uint8Array | Uint8Array[], cutoutRef = 0, overflow = false): LayerHandle | null {
    const known = this.byId.get(imageId);
    if (known) {
      const b = this.buckets[known.bucket];
      if (b.width !== key.width || b.height !== key.height || b.format !== (key.format ?? 'rgba8') || b.wrap !== (key.wrap ?? 'repeat')) {
        throw new Error(`TextureArrays.acquire: image ${String(imageId)} re-acquired with another size, format or wrap`);
      }
      known.refs++;
      if (cutoutRef > 0 && known.cutoutRef === 0) this.markCutout(known, cutoutRef);
      return { bucket: known.bucket, layer: known.layer };
    }
    const b = this.bucketFor(key, overflow);
    if (!b) return null;
    const chain = Array.isArray(levels) ? levels : buildMipChain(levels, b.width, b.height, this.filterSpace);
    if (chain.length !== b.mipLevels) throw new Error(`TextureArrays.acquire: ${chain.length} mip levels given, ${b.mipLevels} needed for ${b.width}x${b.height}`);
    for (let l = 0; l < chain.length; l++) {
      const [w, h] = mipSize(b.width, b.height, l);
      if (chain[l].length !== w * h * 4) throw new Error(`TextureArrays.acquire: level ${l} has ${chain[l].length} bytes, needs ${w * h * 4}`);
    }
    let layer: number;
    if (b.free.length > 0) layer = b.free.pop()!;
    else {
      if (b.next >= b.capacity) {
        if (b.capacity >= b.maxLayers) return null;
        const layerBytes = b.width * b.height * 4;
        let cap = Math.min(b.maxLayers, b.capacity * 2);
        if (this.totalBytes() + (cap - b.capacity) * layerBytes > this.maxTotalBytes) {
          // The doubling does not fit, but fewer layers may: take what the budget still holds (at least one more), but leave one start bucket of headroom free, so the
          // extension cannot spend the budget a new small bucket size would open in.
          cap = Math.min(b.maxLayers, b.capacity + Math.floor((this.maxTotalBytes - this.totalBytes() - this.startBucketBytes) / layerBytes));
          if (cap < b.capacity + 1) return null;
        }
        b.capacity = cap;
        b.fullUpload = true;
      }
      layer = b.next++;
    }
    const rec: LayerRec = { id: imageId, bucket: b.index, layer, refs: 1, levels: chain, cutoutRef: 0, cov: null, covTop: 0, covApplied: false, covQueued: false, dirtyFrom: 0 };
    b.live.set(layer, rec);
    this.byId.set(imageId, rec);
    if (!b.fullUpload) b.pending.push(layer);
    if (cutoutRef > 0) this.markCutout(rec, cutoutRef);
    return { bucket: b.index, layer };
  }

  /** Drop one reference; at zero the layer is freed for reuse (its texels stay until overwritten). */
  release(imageId: string | number): void {
    const rec = this.byId.get(imageId);
    if (!rec) return;
    if (--rec.refs > 0) return;
    const b = this.buckets[rec.bucket];
    b.live.delete(rec.layer);
    this.cutouts.delete(rec);
    b.free.push(rec.layer);
    b.pending = b.pending.filter((l) => l !== rec.layer);
    this.byId.delete(imageId);
    this.layersFreed++;
  }

  /** Layers returned to a free list so far (never decreases). A refused `acquire` can only start to succeed after this changes. */
  layersFreed = 0;

  refs(imageId: string | number): number { return this.byId.get(imageId)?.refs ?? 0; }

  liveLayers(bucket: number): number { return this.buckets[bucket]?.live.size ?? 0; }

  layerCapacity(bucket: number): number { return this.buckets[bucket]?.capacity ?? 0; }

  /** The bucket's current GL texture (replaced when it grows: read it at bind time). Null before the first flush. */
  texture(bucket: number): WebGLTexture | null { return this.buckets[bucket]?.texture ?? null; }

  info(bucket: number): { width: number; height: number; format: ArrayFormat; wrap: WrapMode; mipLevels: number; maxLayers: number } {
    const b = this.buckets[bucket];
    return { width: b.width, height: b.height, format: b.format, wrap: b.wrap, mipLevels: b.mipLevels, maxLayers: b.maxLayers };
  }

  /** Upload work the next `flush()` would do: layers waiting, plus one per bucket whose GL texture is missing or must grow. 0 = what the GPU holds is current. */
  get pendingLayers(): number {
    let n = 0;
    for (const b of this.buckets) n += (b.fullUpload || b.glCapacity !== b.capacity || !b.texture ? 1 : 0) + b.pending.length;
    return n;
  }

  /** Create/grow textures and upload pending layers. Call before the frame's draws. */
  flush(): void {
    const gl = this.gl;
    let primed = false;
    for (const b of this.buckets) {
      const remake = b.fullUpload || b.glCapacity !== b.capacity || !b.texture;
      if (!remake && b.pending.length === 0 && !this.samplerDirty(b)) continue;
      const lost = gl.isContextLost?.() === true;
      this.cache.note();
      if (lost) return; // nothing to write to: the work stays queued, and `contextLost()` re-queues the rest
      if (remake) {
        const old = b.texture;
        if (!primed) { this.cache.unpackDefaults(); primed = true; }
        const tex = gl.createTexture();
        this.cache.bindTextureArray(TEX_UNIT_ARRAY, tex);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, b.mipLevels, this.filterSpace === 'linear' ? gl.SRGB8_ALPHA8 : gl.RGBA8, b.width, b.height, b.capacity);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, b.wrap === 'clamp' || b.wrap === 'clampU' ? gl.CLAMP_TO_EDGE : gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, b.wrap === 'clamp' || b.wrap === 'clampV' ? gl.CLAMP_TO_EDGE : gl.REPEAT);
        this.cache.note(6);
        b.aniso = 0; b.minMode = 0; b.baseLevel = 0; b.maxLevel = b.mipLevels - 1; // a new texture: the defaults set just above (LINEAR_MIPMAP_LINEAR, level 0, no cap)
        this.applySampler(b);
        b.texture = tex;
        b.glCapacity = b.capacity;
        // The probe asks the context: a growth while a link is in flight and the answer unknown re-uploads instead, and asks another time.
        const canCopy = this.canCopy ?? (linkInFlight(this.gl) ? false : (this.canCopy = this.probeCopy(tex)));
        if (old && canCopy) this.copyLayers(b, old, tex);
        else for (const rec of b.live.values()) this.uploadLayer(b, rec, true);
        b.pending.length = 0;
        b.fullUpload = false;
        if (old) { gl.deleteTexture(old); this.cache.note(); }
      } else if (b.pending.length > 0) {
        if (!primed) { this.cache.unpackDefaults(); primed = true; }
        // bindTextureArray returns early when its shadow already holds the texture, WITHOUT making the unit active, and the uploads and
        // texParameter calls act on the ACTIVE unit's texture: select the unit explicitly (as DataTextures.flush does).
        this.cache.bindTextureArray(TEX_UNIT_ARRAY, b.texture);
        this.cache.activeTexture(TEX_UNIT_ARRAY);
        for (const layer of b.pending) {
          const rec = b.live.get(layer);
          if (rec) this.uploadLayer(b, rec);
        }
        b.pending.length = 0;
        this.applySampler(b);
      } else {
        this.cache.bindTextureArray(TEX_UNIT_ARRAY, b.texture);
        this.cache.activeTexture(TEX_UNIT_ARRAY); // as above: the bind may have been skipped
        this.applySampler(b);
      }
    }
  }

  /** Whether the sampler state wanted differs from what the bucket's GL texture holds (no GL, no allocation). */
  private samplerDirty(b: Bucket): boolean {
    return (this.anisoParam !== 0 && b.aniso !== this.wantAniso)
      || b.minMode !== MIP_FILTER_INDEX[this.wantMip]
      || b.baseLevel !== bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels)
      || b.maxLevel !== bucketMaxLevel(b.mipLevels, bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels), this.wantMaxLevels);
  }

  /** Set the wanted sampler state (anisotropy, mip filter, base level) on the texture bound to the array unit; each is a no-op when the texture already holds it. */
  private applySampler(b: Bucket): void {
    const gl = this.gl;
    if (this.anisoParam !== 0 && b.aniso !== this.wantAniso) {
      gl.texParameterf(gl.TEXTURE_2D_ARRAY, this.anisoParam, this.wantAniso);
      this.cache.note();
      b.aniso = this.wantAniso;
    }
    const mode = MIP_FILTER_INDEX[this.wantMip];
    if (b.minMode !== mode) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, mode === 0 ? gl.LINEAR_MIPMAP_LINEAR : mode === 1 ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR);
      this.cache.note();
      b.minMode = mode;
    }
    const base = bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels);
    if (b.baseLevel !== base) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_BASE_LEVEL, base);
      this.cache.note();
      b.baseLevel = base;
    }
    const top = bucketMaxLevel(b.mipLevels, base, this.wantMaxLevels);
    if (b.maxLevel !== top) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, top);
      this.cache.note();
      b.maxLevel = top;
    }
  }

  /**
   * Whether a framebuffer can read a layer of this array format. `checkFramebufferStatus` makes the main thread wait until the GPU process has run everything
   * queued, so it is asked once per context, when the first texture is made (world load), and never by a growth. False keeps the full re-upload.
   */
  private probeCopy(tex: WebGLTexture | null): boolean {
    const gl = this.gl;
    const fb = gl.createFramebuffer();
    if (!fb) return false;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, 0);
    const ok = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    this.cache.note(6);
    return ok;
  }

  /**
   * Fill a grown bucket's new texture (bound on the array unit) from the old one: a layer the old texture holds current is copied level by level on the GPU
   * (a framebuffer on the old layer, `copyTexSubImage3D`; the same format on both sides, so the bytes arrive unchanged), every other live layer is uploaded whole.
   * The old texture's level range is opened first (it is deleted next), so the levels the retail chain cap or the texture detail hides from the sampler are
   * read like any other.
   */
  private copyLayers(b: Bucket, old: WebGLTexture, tex: WebGLTexture | null): void {
    const gl = this.gl;
    const fb = gl.createFramebuffer();
    if (!fb) { for (const rec of b.live.values()) this.uploadLayer(b, rec, true); return; }
    this.cache.bindTextureArray(TEX_UNIT_ARRAY, old);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, b.mipLevels - 1);
    this.cache.bindTextureArray(TEX_UNIT_ARRAY, tex); // copies and uploads write to the texture bound here
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    let calls = 6; // create, two level parameters, bind, unbind, delete
    for (const rec of b.live.values()) {
      if (rec.dirtyFrom < b.mipLevels) { this.uploadLayer(b, rec, true); continue; } // new, or its chain changed since the last upload: the CPU copy wins
      for (let l = 0; l < b.mipLevels; l++) {
        const [w, h] = mipSize(b.width, b.height, l);
        gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, old, l, rec.layer);
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, l, 0, 0, rec.layer, 0, 0, w, h);
        calls += 2;
      }
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb); // so nothing keeps the old texture alive once it is deleted
    this.cache.note(calls);
  }

  /**
   * Write a layer's levels from `dirtyFrom` (0: the whole chain), from the chain it holds now (the coverage chain while `covApplied`, else the box chain). `whole` forces level 0 too (a
   * new GL texture holds nothing).
   */
  private uploadLayer(b: Bucket, rec: LayerRec, whole = false): void {
    const gl = this.gl;
    const chain = rec.covApplied && rec.cov ? rec.cov : rec.levels;
    const from = whole ? 0 : rec.dirtyFrom;
    for (let l = from; l < chain.length; l++) {
      const [w, h] = mipSize(b.width, b.height, l);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, l, 0, 0, rec.layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, chain[l]);
    }
    rec.dirtyFrom = chain.length;
    this.cache.note(Math.max(0, chain.length - from));
  }

  // ------------------------------------------------------------------------------------------------------ coverage mips

  private markCutout(rec: LayerRec, ref: number): void {
    rec.cutoutRef = ref;
    this.cutouts.add(rec);
    if (this.covOn) this.queueCoverage(rec);
  }

  private queueCoverage(rec: LayerRec): void {
    if (rec.covQueued) return;
    rec.covQueued = true;
    this.coverageQueue.push(rec);
  }

  /**
   * The `foliage` effect's texture half (old foliage/mipCoverage.ts): while on, every cut-out layer (an image a clip surface alpha-tests, `acquire`'s `cutoutRef`) draws from a mip chain
   * whose alpha keeps level 0's share of texels above the reference, instead of the box chain. Off, they go back to the box chain, which is kept as it was. The switch only QUEUES work:
   * `stepCoverage` (once per frame) builds and uploads a budgeted share of it, so a preset change never lands as one hitch and the layers still waiting keep the chain they have.
   * Cheap to call every frame (a compare).
   */
  setCoverageMips(on: boolean): void {
    if (on === this.covOn) return;
    this.covOn = on;
    for (const rec of this.cutouts) if (rec.covApplied !== on) this.queueCoverage(rec);
  }

  get coverageMips(): boolean { return this.covOn; }

  /** Cut-out layers waiting for a chain switch. */
  get coverageQueued(): number { return this.coverageQueue.length; }

  /** The number of live layers marked as cut-outs (tests, the debug report). */
  get cutoutLayers(): number { return this.cutouts.size; }

  /** The chain a layer's GPU copy will hold: 'coverage' or 'box' (tests). */
  chainOf(imageId: string | number): 'coverage' | 'box' | null {
    const rec = this.byId.get(imageId);
    return rec ? (rec.covApplied && rec.cov ? 'coverage' : 'box') : null;
  }

  /** The CPU copy of a layer's current chain, level 0 first (tests). */
  levelsOf(imageId: string | number): readonly Uint8Array[] | null {
    const rec = this.byId.get(imageId);
    return rec ? (rec.covApplied && rec.cov ? rec.cov : rec.levels) : null;
  }

  /** The coarsest level the sampler reads for a bucket now (retail's chain cap counted from the top level the base shift picks; the last level when the cap is off). */
  private coverageTop(b: Bucket): number {
    return bucketMaxLevel(b.mipLevels, bucketBaseLevel(b.width, b.height, this.wantShift, b.mipLevels), this.wantMaxLevels);
  }

  /** The chain cap or the base shift changed: a built coverage chain that stops short of what the sampler can now read is rebuilt (only while the effect is on; off, `stepCoverage` finds it stale when it comes on). */
  private requeueCoverageTops(): void {
    if (!this.covOn) return;
    for (const rec of this.cutouts) {
      const b = this.buckets[rec.bucket];
      if (rec.cov && b && rec.covTop < this.coverageTop(b)) this.queueCoverage(rec);
    }
  }

  /**
   * Switch cut-out layers to the chain the effect wants within the build credit (estimated ms from the level-0 size: no clock, so a run does not depend on machine speed), and queue their
   * upload (levels 1 and up: level 0 is the same image either way). Call once per frame, before the frame's `flush`, with the frame's time in ms: the credit grows by COVERAGE_DUTY (the old
   * build's 4 ms in a 16 ms window, a 25% duty cycle) of it and holds at most one COVERAGE_BUDGET_MS burst (`coverageCredit`); a layer is taken while its estimate fits what is left, so at
   * 300 fps a 512x512 build still happens, about every 11 ms, instead of every frame. A layer whose estimate alone exceeds a burst (1024 x 1024 and up) keeps the box chain for good.
   * Only the levels the sampler can read are scaled (`coverageChain`'s `top`): with retail's 4-level cap that is 4, not the whole chain.
   */
  stepCoverage(dtMs = 16): void {
    this.covCredit = coverageCredit(this.covCredit, dtMs);
    const q = this.coverageQueue;
    if (q.length === 0) return;
    let taken = 0;
    for (let i = 0; i < q.length; i++) {
      const rec = q[i];
      const b = this.buckets[rec.bucket];
      if (!b || b.live.get(rec.layer) !== rec) { rec.covQueued = false; taken++; continue; } // released since
      const want = this.covOn;
      const top = this.coverageTop(b);
      const stale = want && rec.cov !== null && rec.covTop < top; // built when the sampler read fewer levels
      if (rec.covApplied === want && !stale) { rec.covQueued = false; taken++; continue; }
      const est = estimateCoverageMs(b.width, b.height);
      if (want && (!rec.cov || stale)) {
        if (est > COVERAGE_BUDGET_MS) { rec.covQueued = false; this.coverageStats.tooBig++; taken++; continue; }
        if (est > this.covCredit) { this.coverageStats.deferred++; break; }
        rec.cov = coverageChain(rec.levels, b.width, b.height, rec.cutoutRef, top);
        rec.covTop = top;
        this.covCredit -= est;
        this.coverageStats.built++;
      } else {
        const flip = est * 0.25; // a flip of an already-built chain is an upload, about a quarter of a build
        if (flip > this.covCredit) { this.coverageStats.deferred++; break; }
        this.covCredit -= flip;
      }
      rec.covApplied = want;
      rec.covQueued = false;
      this.coverageStats.flipped++;
      rec.dirtyFrom = Math.min(rec.dirtyFrom, 1);
      if (!b.fullUpload && !b.pending.includes(rec.layer)) b.pending.push(rec.layer);
      taken++;
    }
    if (taken > 0) q.splice(0, taken);
  }

  /**
   * The GL context was lost and restored: every GL texture is gone, the CPU copies of every live layer are not. The next `flush`
   * re-creates each bucket's texture and re-uploads its live layers (same buckets, same layers, so every handle stays valid).
   */
  contextLost(): void {
    this.canCopy = undefined;
    for (const b of this.buckets) { b.texture = null; b.glCapacity = 0; b.pending.length = 0; b.fullUpload = true; }
  }

  dispose(): void {
    for (const b of this.buckets) if (b.texture) this.gl.deleteTexture(b.texture);
    this.buckets.length = 0; this.byKey.clear(); this.byId.clear();
  }
}
