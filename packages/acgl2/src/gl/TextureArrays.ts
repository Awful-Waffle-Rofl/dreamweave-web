/**
 * TEXTURE_2D_ARRAY buckets keyed by (width, height, format, wrap).
 *
 * Every distinct image is one layer of the bucket that matches its size. Layers are reference counted by a caller-chosen image
 * id, freed layers are reused, and a full bucket doubles its layer count (a new texture that re-uploads every live layer from
 * the CPU copy held per layer; GL has no cheap layer copy). Mip chains are complete: the caller gives level 0 (a box-filtered
 * chain is built here, averaging in linear light for 'srgb8a8') or the whole chain.
 *
 * Limits (policy follows the renderer's objectBatch/textureArrayGroup.ts, but every number derives from the device):
 *  - layers per bucket <= min(MAX_ARRAY_TEXTURE_LAYERS, floor(MAX_GROUP_BYTES / (w*h*4))); a bucket whose single layer would
 *    exceed MAX_GROUP_BYTES, or an image wider/taller than MAX_TEXTURE_SIZE, is refused (acquire returns null);
 *  - all buckets together hold at most `maxTotalBytes` of level-0 bytes (new bucket or growth that would pass it is refused).
 *
 * Formats: 'srgb8a8' (SRGB8_ALPHA8; what the shaders assume for every colour texture, as three samples its sRGB maps) and
 * 'rgba8' (linear data). Wrap: 'repeat' or 'clamp' (retail's TEXADDRESS_CLAMP for unstippled surfaces).
 *
 * Uploads happen in `flush()`, bound on TEX_UNIT_ARRAY through the state cache so the cache stays truthful.
 */
import type { GlStateCache } from './GlStateCache.js';
import type { Limits } from './Capabilities.js';
import { TEX_UNIT_ARRAY } from './Units.js';

export type ArrayFormat = 'srgb8a8' | 'rgba8';
export type WrapMode = 'repeat' | 'clamp';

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
/** CPU bytes (level 0) all buckets may hold together, as textureArrayGroup.ts's MAX_REGISTRY_ARRAY_BYTES. */
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const START_LAYERS = 16;

export function mipLevelCount(w: number, h: number): number {
  return Math.floor(Math.log2(Math.max(w, h))) + 1;
}

export function mipSize(w: number, h: number, level: number): [number, number] {
  return [Math.max(1, w >> level), Math.max(1, h >> level)];
}

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LINEAR_TO_SRGB_LUT = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) {
  const l = i / 4096;
  const c = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB_LUT[i] = Math.max(0, Math.min(255, Math.round(c * 255)));
}

/** A full mip chain (level 0 first) by 2x2 box filtering; RGB averaged in linear light when `srgb`, alpha always linear. */
export function buildMipChain(level0: Uint8Array, w: number, h: number, srgb: boolean): Uint8Array[] {
  if (level0.length !== w * h * 4) throw new Error(`buildMipChain: ${level0.length} bytes for ${w}x${h}`);
  const chain: Uint8Array[] = [level0];
  const n = mipLevelCount(w, h);
  for (let l = 1; l < n; l++) {
    const [pw, ph] = mipSize(w, h, l - 1);
    const [cw, ch] = mipSize(w, h, l);
    const src = chain[l - 1];
    const dst = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      const y0 = Math.min(ph - 1, y * 2), y1 = Math.min(ph - 1, y * 2 + 1);
      for (let x = 0; x < cw; x++) {
        const x0 = Math.min(pw - 1, x * 2), x1 = Math.min(pw - 1, x * 2 + 1);
        const p = [(y0 * pw + x0) * 4, (y0 * pw + x1) * 4, (y1 * pw + x0) * 4, (y1 * pw + x1) * 4];
        const o = (y * cw + x) * 4;
        for (let c = 0; c < 3; c++) {
          if (srgb) {
            const lin = (SRGB_TO_LINEAR[src[p[0] + c]] + SRGB_TO_LINEAR[src[p[1] + c]] + SRGB_TO_LINEAR[src[p[2] + c]] + SRGB_TO_LINEAR[src[p[3] + c]]) * 0.25;
            dst[o + c] = LINEAR_TO_SRGB_LUT[Math.round(lin * 4096)];
          } else {
            dst[o + c] = Math.round((src[p[0] + c] + src[p[1] + c] + src[p[2] + c] + src[p[3] + c]) / 4);
          }
        }
        dst[o + 3] = Math.round((src[p[0] + 3] + src[p[1] + 3] + src[p[2] + 3] + src[p[3] + 3]) / 4);
      }
    }
    chain.push(dst);
  }
  return chain;
}

interface LayerRec {
  id: string | number;
  bucket: number;
  layer: number;
  refs: number;
  levels: Uint8Array[];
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
}

export interface TextureArraysOptions {
  maxGroupBytes?: number;
  maxTotalBytes?: number;
  startLayers?: number;
}

export class TextureArrays {
  private readonly buckets: Bucket[] = [];
  private readonly byKey = new Map<string, Bucket>();
  private readonly byId = new Map<string | number, LayerRec>();
  private readonly maxGroupBytes: number;
  private readonly maxTotalBytes: number;
  private readonly startLayers: number;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, private readonly limits: Limits, opts: TextureArraysOptions = {}) {
    this.maxGroupBytes = opts.maxGroupBytes ?? MAX_GROUP_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
    this.startLayers = opts.startLayers ?? START_LAYERS;
  }

  get bucketCount(): number { return this.buckets.length; }

  /** Layers a bucket of this size may hold on this device (0 = refused). */
  maxLayersFor(width: number, height: number): number {
    if (width < 1 || height < 1 || width > this.limits.maxTextureSize || height > this.limits.maxTextureSize) return 0;
    return Math.max(0, Math.min(this.limits.maxArrayTextureLayers, Math.floor(this.maxGroupBytes / (width * height * 4))));
  }

  private totalBytes(): number {
    let n = 0;
    for (const b of this.buckets) n += b.capacity * b.width * b.height * 4;
    return n;
  }

  private bucketFor(key: ArrayKey): Bucket | null {
    const format = key.format ?? 'srgb8a8';
    const wrap = key.wrap ?? 'repeat';
    const k = `${key.width}x${key.height}:${format}:${wrap}`;
    const have = this.byKey.get(k);
    if (have) return have;
    const maxLayers = this.maxLayersFor(key.width, key.height);
    if (maxLayers < 1) return null;
    const capacity = Math.min(this.startLayers, maxLayers);
    if (this.totalBytes() + capacity * key.width * key.height * 4 > this.maxTotalBytes) return null;
    const b: Bucket = {
      index: this.buckets.length, width: key.width, height: key.height, format, wrap, mipLevels: mipLevelCount(key.width, key.height),
      maxLayers, capacity, glCapacity: 0, texture: null, next: 0, free: [], live: new Map(), pending: [], fullUpload: true,
    };
    this.buckets.push(b);
    this.byKey.set(k, b);
    return b;
  }

  /**
   * Take (or share, by `imageId`) a layer for an image. `levels` is level 0 alone or the full chain. Null when the bucket is
   * refused or full. A repeated `imageId` returns the same layer and bumps its count (the key must match).
   */
  acquire(imageId: string | number, key: ArrayKey, levels: Uint8Array | Uint8Array[]): LayerHandle | null {
    const known = this.byId.get(imageId);
    if (known) {
      const b = this.buckets[known.bucket];
      if (b.width !== key.width || b.height !== key.height) throw new Error(`TextureArrays.acquire: image ${String(imageId)} re-acquired with another size`);
      known.refs++;
      return { bucket: known.bucket, layer: known.layer };
    }
    const b = this.bucketFor(key);
    if (!b) return null;
    const chain = Array.isArray(levels) ? levels : buildMipChain(levels, b.width, b.height, b.format === 'srgb8a8');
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
        const cap = Math.min(b.maxLayers, b.capacity * 2);
        if (this.totalBytes() + (cap - b.capacity) * b.width * b.height * 4 > this.maxTotalBytes) return null;
        b.capacity = cap;
        b.fullUpload = true;
      }
      layer = b.next++;
    }
    const rec: LayerRec = { id: imageId, bucket: b.index, layer, refs: 1, levels: chain };
    b.live.set(layer, rec);
    this.byId.set(imageId, rec);
    if (!b.fullUpload) b.pending.push(layer);
    return { bucket: b.index, layer };
  }

  /** Drop one reference; at zero the layer is freed for reuse (its texels stay until overwritten). */
  release(imageId: string | number): void {
    const rec = this.byId.get(imageId);
    if (!rec) return;
    if (--rec.refs > 0) return;
    const b = this.buckets[rec.bucket];
    b.live.delete(rec.layer);
    b.free.push(rec.layer);
    b.pending = b.pending.filter((l) => l !== rec.layer);
    this.byId.delete(imageId);
  }

  refs(imageId: string | number): number { return this.byId.get(imageId)?.refs ?? 0; }

  liveLayers(bucket: number): number { return this.buckets[bucket]?.live.size ?? 0; }

  layerCapacity(bucket: number): number { return this.buckets[bucket]?.capacity ?? 0; }

  /** The bucket's current GL texture (replaced when it grows: read it at bind time). Null before the first flush. */
  texture(bucket: number): WebGLTexture | null { return this.buckets[bucket]?.texture ?? null; }

  info(bucket: number): { width: number; height: number; format: ArrayFormat; wrap: WrapMode; mipLevels: number; maxLayers: number } {
    const b = this.buckets[bucket];
    return { width: b.width, height: b.height, format: b.format, wrap: b.wrap, mipLevels: b.mipLevels, maxLayers: b.maxLayers };
  }

  /** Create/grow textures and upload pending layers. Call before the frame's draws. */
  flush(): void {
    const gl = this.gl;
    for (const b of this.buckets) {
      if (b.fullUpload || b.glCapacity !== b.capacity || !b.texture) {
        const old = b.texture;
        const tex = gl.createTexture();
        this.cache.bindTextureArray(TEX_UNIT_ARRAY, tex);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, b.mipLevels, b.format === 'srgb8a8' ? gl.SRGB8_ALPHA8 : gl.RGBA8, b.width, b.height, b.capacity);
        const wrap = b.wrap === 'clamp' ? gl.CLAMP_TO_EDGE : gl.REPEAT;
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, wrap);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, wrap);
        this.cache.note(6);
        b.texture = tex;
        b.glCapacity = b.capacity;
        for (const rec of b.live.values()) this.uploadLayer(b, rec);
        b.pending.length = 0;
        b.fullUpload = false;
        if (old) { gl.deleteTexture(old); this.cache.note(); }
      } else if (b.pending.length > 0) {
        this.cache.bindTextureArray(TEX_UNIT_ARRAY, b.texture);
        for (const layer of b.pending) {
          const rec = b.live.get(layer);
          if (rec) this.uploadLayer(b, rec);
        }
        b.pending.length = 0;
      }
    }
  }

  private uploadLayer(b: Bucket, rec: LayerRec): void {
    const gl = this.gl;
    for (let l = 0; l < rec.levels.length; l++) {
      const [w, h] = mipSize(b.width, b.height, l);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, l, 0, 0, rec.layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, rec.levels[l]);
    }
    this.cache.note(rec.levels.length);
  }

  dispose(): void {
    for (const b of this.buckets) if (b.texture) this.gl.deleteTexture(b.texture);
    this.buckets.length = 0; this.byKey.clear(); this.byId.clear();
  }
}
