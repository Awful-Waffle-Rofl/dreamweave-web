import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Texture } from '@ac/dat-parser/file-types/Texture.js';
import { SurfaceTexture } from '@ac/dat-parser/file-types/SurfaceTexture.js';
import { Palette } from '@ac/dat-parser/file-types/Palette.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { LruMap } from './LruMap.js';

/**
 * TextureDecoder - the three.js-free half of the texture path: dat texture ->
 * RGBA pixels (every format Texture.toRGBA handles), palette application,
 * highres level selection and the decoded-image LRU. The three.js renderer's
 * TextureManager and the acgl2 renderer share this one decoder; only the
 * wrapping of the pixels in a GPU texture differs.
 *
 * Moved verbatim out of TextureManager (no behaviour change): cache keys,
 * sizes and eviction order are the old ones.
 */

/** Decoded RGBA8888 pixels, 4 bytes per pixel, row-major. */
export interface RgbaImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * A lazy decoder for a SurfaceTexture's level-0 (highres) image: read from client_highres.dat (or portal.dat) only when
 * Very High first asks for it. Returns null when the level does not exist.
 */
export type HiResSource = () => RgbaImage | null;

/** Which SurfaceTexture level to decode: the portal level (retail's High, the last entry) or level 0 (the highres level). */
export type SurfaceTextureLevel = 'portal' | 'hires';

/**
 * ASSESS: stable 64-bit-ish hash of a composite palette's colors so
 * palette-swapped textures can be cached by content. Two independent
 * FNV-1a passes (different offset bases) keep the collision probability
 * negligible for the few thousand distinct palettes a session sees.
 */
export function hashPaletteColors(colors: number[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < colors.length; i++) {
    const c = colors[i] >>> 0;
    h1 = Math.imul(h1 ^ (c & 0xffff), 0x01000193);
    h1 = Math.imul(h1 ^ (c >>> 16), 0x01000193);
    h2 = Math.imul(h2 ^ (c >>> 16), 0x01000193);
    h2 = Math.imul(h2 ^ (c & 0xffff), 0x01000193);
  }
  return `${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}.${colors.length}`;
}

/** ImgTex::min_tex_size (.data 0x81e918). */
export const RETAIL_MIN_TEX_SIZE = 8;

/**
 * RENDER.alpha-ref-follows-bound-texture - decoded images that came from a
 * palettized (P8 / INDEX16) texture, i.e. retail's ImgTex has an
 * `m_pPalette`: D3DPolyRender::SetSurface @ 0059c4d0 alpha-tests those
 * against s_256AlphaTestRef (100), anything else (DXT highres levels
 * included) against s_ddsAlphaTestRef (200). The decoder marks the images it
 * decodes; the three.js sampler prefs tag the texture with the image it binds
 * (`userData.acPaletted`), so the tag follows a Very High level swap.
 */
const PALETTED_IMAGES = new WeakSet<object>();
export function markPalettedImage<T extends object>(image: T): T {
  PALETTED_IMAGES.add(image);
  return image;
}
export function isPalettedImage(image: object | null | undefined): boolean {
  return !!image && PALETTED_IMAGES.has(image);
}

/**
 * ImgTex::CreateD3DTexture's size rule: `size >> shift`, but never below
 * min_tex_size unless the source itself is smaller than that.
 */
export function shiftedTextureSize(size: number, shift: number, minSize = RETAIL_MIN_TEX_SIZE): number {
  if (shift <= 0 || size <= 0) return size;
  const shifted = Math.max(1, size >> shift);
  if (shifted >= minSize) return shifted;
  return Math.min(size, minSize);
}

/**
 * Box-filter an RGBA image down by integer factors (fx × fy source pixels
 * per output pixel, rounded average - what a D3D mip-chain fill does level
 * by level). Odd remainders fold into the last cell; the result never
 * drops below 1 px on either axis.
 */
export function boxDownsampleRGBA(src: RgbaImage, fx: number, fy: number): RgbaImage {
  fx = Math.max(1, Math.floor(fx));
  fy = Math.max(1, Math.floor(fy));
  if (fx === 1 && fy === 1) return src;
  const sw = src.width;
  const sh = src.height;
  const w = Math.max(1, Math.floor(sw / fx));
  const h = Math.max(1, Math.floor(sh / fy));
  const out = new Uint8Array(w * h * 4);
  const n = fx * fy;
  const half = n >> 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < fy; dy++) {
        const sy = Math.min(sh - 1, y * fy + dy);
        for (let dx = 0; dx < fx; dx++) {
          const sx = Math.min(sw - 1, x * fx + dx);
          const i = (sy * sw + sx) * 4;
          r += src.data[i]; g += src.data[i + 1]; b += src.data[i + 2]; a += src.data[i + 3];
        }
      }
      const o = (y * w + x) * 4;
      out[o] = (r + half) / n | 0;
      out[o + 1] = (g + half) / n | 0;
      out[o + 2] = (b + half) / n | 0;
      out[o + 3] = (a + half) / n | 0;
    }
  }
  return { data: out, width: w, height: h };
}

/** Halve an image `shift` times (2×2 box per step), stopping at 1×1. */
export function downsampleRGBA(src: RgbaImage, shift: number): RgbaImage {
  let cur = src;
  for (let s = 0; s < shift; s++) {
    if (cur.width <= 1 && cur.height <= 1) break;
    cur = boxDownsampleRGBA(cur, cur.width > 1 ? 2 : 1, cur.height > 1 ? 2 : 1);
  }
  return cur;
}

/**
 * Downsample to exactly the retail target size - `shiftedTextureSize` per
 * axis, so a texture whose short side hits the min_tex_size floor keeps
 * that side while the long side still shrinks (CreateD3DTexture sizes the
 * axes independently). Returns the source image itself when nothing
 * changes.
 */
export function scaleRGBAForShift(src: RgbaImage, shift: number, minSize = RETAIL_MIN_TEX_SIZE): RgbaImage {
  const targetW = shiftedTextureSize(src.width, shift, minSize);
  const targetH = shiftedTextureSize(src.height, shift, minSize);
  if (targetW === src.width && targetH === src.height) return src;
  return boxDownsampleRGBA(src, src.width / targetW, src.height / targetH);
}

/**
 * TileCSI's effect on a merge window smaller than the source: the top-left
 * w×h pixels, copied (the source itself when nothing is cut).
 */
export function cropRGBA(src: RgbaImage, w: number, h: number): RgbaImage {
  w = Math.max(1, Math.min(src.width, Math.floor(w)));
  h = Math.max(1, Math.min(src.height, Math.floor(h)));
  if (w === src.width && h === src.height) return src;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(src.data.subarray(y * src.width * 4, (y * src.width + w) * 4), y * w * 4);
  }
  return { data: out, width: w, height: h };
}

/**
 * MergeTexture's alpha read when the alpha map is larger than the merge
 * window: every (width / M)-th texel of every (height / M)-th row, the
 * first of each block (nearest, no averaging). Returns the source itself
 * when nothing shrinks.
 */
export function pointSubsampleRGBA(src: RgbaImage, w: number, h: number): RgbaImage {
  w = Math.max(1, Math.min(src.width, Math.floor(w)));
  h = Math.max(1, Math.min(src.height, Math.floor(h)));
  if (w === src.width && h === src.height) return src;
  const fx = Math.floor(src.width / w);
  const fy = Math.floor(src.height / h);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const row = y * fy * src.width;
    for (let x = 0; x < w; x++) {
      const i = (row + x * fx) * 4;
      const o = (y * w + x) * 4;
      out[o] = src.data[i];
      out[o + 1] = src.data[i + 1];
      out[o + 2] = src.data[i + 2];
      out[o + 3] = src.data[i + 3];
    }
  }
  return { data: out, width: w, height: h };
}

export class TextureDecoder {
  private portalDb: DatFileSource;
  private highResDb: DatDatabase | null;
  /** SurfaceTexture id → its level list (highest detail first), parsed once. */
  private surfaceLevelCache = new Map<number, number[] | null>();
  // ASSESS: bounded leak backstop (fresh-eyes audit 2026-06-10). A Palette is
  // ≤2048 numbers (~16KB as JS array); 512 entries covers far more distinct
  // 0x04 palettes than any session loads (~8MB worst case) and a miss just
  // re-parses from the in-memory portal DAT.
  private paletteCache = new LruMap<number, number[]>(512);
  // LRU order lives in the Map itself (ES Map iteration is insertion order):
  // a touch re-inserts the key at the end, eviction takes the first key.
  private rgbaCache = new Map<string, RgbaImage>();
  /** Max RGBA entries before eviction (0 = unlimited) */
  private maxRgbaEntries: number;

  constructor(portalDb: DatFileSource, maxRgbaEntries = 4096, highResDb: DatDatabase | null = null) {
    this.portalDb = portalDb;
    this.highResDb = highResDb;
    this.maxRgbaEntries = maxRgbaEntries;
  }

  /** Mount (or unmount) client_highres.dat. Already-decoded level-0 images stay cached. */
  setHighResDb(db: DatDatabase | null): void {
    this.highResDb = db;
  }

  /** The mounted client_highres.dat, if any. */
  get highRes(): DatDatabase | null {
    return this.highResDb;
  }

  /** A 0x06 Texture file's bytes: portal.dat first, then client_highres.dat. */
  private readTextureFile(textureId: number): ArrayBuffer | null {
    return this.portalDb.getFileData(textureId) ?? this.highResDb?.getFileData(textureId) ?? null;
  }

  /** A SurfaceTexture's level list (highest detail first), or null when the 0x05 file is absent. */
  getSurfaceTextureLevels(surfaceTextureId: number): number[] | null {
    const cached = this.surfaceLevelCache.get(surfaceTextureId);
    if (cached !== undefined) return cached;
    const epoch = datMissEpoch();
    const stData = this.portalDb.getFileData(surfaceTextureId);
    const levels = stData ? SurfaceTexture.read(new DatReader(stData)).textures : null;
    if (noDatMissSince(epoch)) this.surfaceLevelCache.set(surfaceTextureId, levels);
    return levels;
  }

  /**
   * The 0x06 id a level resolves to: the last entry for the portal level
   * (what retail draws at High: DropUnwantedLevels keeps the tail), index 0
   * for the highres level - only when the list has more than one entry
   * (a single-level list has no highres level to keep) and the file exists
   * in portal.dat or client_highres.dat.
   */
  resolveLevelTextureId(surfaceTextureId: number, level: SurfaceTextureLevel): number | null {
    const levels = this.getSurfaceTextureLevels(surfaceTextureId);
    if (!levels || levels.length === 0) return null;
    if (level === 'portal') return levels[levels.length - 1];
    if (levels.length < 2) return null;
    const l0 = levels[0];
    return this.portalDb.hasFile(l0) || (this.highResDb?.hasFile(l0) ?? false) ? l0 : null;
  }

  /** Whether a SurfaceTexture has a highres (level-0) entry that can be drawn now. */
  hasHighResLevel(surfaceTextureId: number): boolean {
    return this.resolveLevelTextureId(surfaceTextureId, 'hires') !== null;
  }

  /** Touch an RGBA cache key (move to the most-recently-used end). */
  private touchRgba(key: string): void {
    const v = this.rgbaCache.get(key);
    if (v === undefined) return;
    this.rgbaCache.delete(key);
    this.rgbaCache.set(key, v);
  }

  /** Evict least recently used RGBA entries when over limit. */
  private evictRgba(): void {
    if (this.maxRgbaEntries <= 0) return;
    while (this.rgbaCache.size > this.maxRgbaEntries) {
      this.rgbaCache.delete(this.rgbaCache.keys().next().value as string);
    }
  }

  /**
   * Get RGBA pixel data using a composite palette.
   */
  getRGBAWithPalette(surfaceTextureId: number, paletteColors: number[], isClipMap = false, level: SurfaceTextureLevel = 'portal'): RgbaImage | null {
    const texId = this.resolveLevelTextureId(surfaceTextureId, level);
    if (texId === null) return null;
    const texData = this.readTextureFile(texId);
    if (!texData) return null;

    const texture = Texture.read(new DatReader(texData));

    // Use composite palette if the texture is palette-indexed
    if (texture.defaultPaletteId !== null) {
      return markPalettedImage(texture.toRGBAWithPalette(paletteColors, isClipMap));
    }
    return texture.toRGBA();
  }

  /**
   * Get RGBA pixel data from a SurfaceTexture ID.
   * Resolves SurfaceTexture → picks the requested level (the portal level by
   * default - the last entry, retail's High; 'hires' = index 0, the
   * client_highres.dat level, null when the list has no such level) →
   * converts to RGBA.
   */
  getRGBA(surfaceTextureId: number, paletteId?: number, isClipMap = false, level: SurfaceTextureLevel = 'portal'): RgbaImage | null {
    const key = `${surfaceTextureId}:${paletteId ?? 0}:${isClipMap ? 'c' : 'n'}${level === 'hires' ? ':h' : ''}`;
    const cached = this.rgbaCache.get(key);
    if (cached) {
      this.touchRgba(key);
      return cached;
    }

    const texId = this.resolveLevelTextureId(surfaceTextureId, level);
    if (texId === null) return null;
    const epoch = datMissEpoch();
    const texData = this.readTextureFile(texId);
    if (!texData) return null;

    const texture = Texture.read(new DatReader(texData));

    let rgba: RgbaImage;

    // Apply palette if needed and available
    if (paletteId && texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(paletteId);
      if (colors) {
        rgba = texture.toRGBAWithPalette(colors, isClipMap);
      } else {
        rgba = texture.toRGBA();
      }
    } else if (texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(texture.defaultPaletteId);
      if (colors) {
        rgba = texture.toRGBAWithPalette(colors, isClipMap);
      } else {
        rgba = texture.toRGBA();
      }
    } else {
      rgba = texture.toRGBA();
    }
    if (texture.defaultPaletteId !== null) markPalettedImage(rgba);

    // RELEASE.streaming-regression-gate - decoded without a streamed palette: not cached.
    if (!noDatMissSince(epoch)) return rgba;
    this.rgbaCache.set(key, rgba);
    this.touchRgba(key);
    this.evictRgba();
    return rgba;
  }

  /**
   * Load and cache palette colors from a palette ID (0x04xxxxxx).
   */
  getPaletteColors(paletteId: number): number[] | null {
    const cached = this.paletteCache.get(paletteId);
    if (cached) return cached;

    const data = this.portalDb.getFileData(paletteId);
    if (!data) return null;

    const palette = Palette.read(new DatReader(data));
    this.paletteCache.set(paletteId, palette.colors);
    return palette.colors;
  }

  /** The highres (level-0) RGBA of a SurfaceTexture, or null when it has none (see getRGBA). */
  getHighResRGBA(surfaceTextureId: number, paletteId?: number, isClipMap = false): RgbaImage | null {
    return this.getRGBA(surfaceTextureId, paletteId, isClipMap, 'hires');
  }

  /**
   * Get RGBA pixel data from a raw Texture ID (0x06xxxxxx).
   * Unlike getRGBA() which expects a SurfaceTexture (0x05), this loads
   * the texture directly.
   */
  getDirectRGBA(textureId: number, paletteId?: number): RgbaImage | null {
    const key = `direct:${textureId}:${paletteId ?? 0}`;
    const cached = this.rgbaCache.get(key);
    if (cached) {
      this.touchRgba(key);
      return cached;
    }

    const epoch = datMissEpoch();
    const texData = this.readTextureFile(textureId);
    if (!texData) return null;

    const texture = Texture.read(new DatReader(texData));

    let rgba: RgbaImage;
    if (paletteId && texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(paletteId);
      rgba = colors ? texture.toRGBAWithPalette(colors) : texture.toRGBA();
    } else if (texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(texture.defaultPaletteId);
      rgba = colors ? texture.toRGBAWithPalette(colors) : texture.toRGBA();
    } else {
      rgba = texture.toRGBA();
    }

    // RELEASE.streaming-regression-gate - decoded without a streamed palette: not cached.
    if (!noDatMissSince(epoch)) return rgba;
    this.rgbaCache.set(key, rgba);
    this.touchRgba(key);
    this.evictRgba();
    return rgba;
  }

  /**
   * Get RGBA pixel data from any icon/texture ID, auto-detecting whether
   * it's a SurfaceTexture, direct Texture, or other type.
   */
  // TextureManager keeps its own copy of this dispatch (and of getIconRGBAAsync) so that an instance
  // override of its getRGBA / getDirectRGBA is honoured (verify-phase38); keep the two in step.
  getIconRGBA(iconId: number, paletteId?: number): RgbaImage | null {
    const fileType = (iconId >> 24) & 0xFF;
    if (fileType === PortalFileType.SurfaceTexture) {
      return this.getRGBA(iconId, paletteId);
    } else if (fileType === PortalFileType.Texture) {
      return this.getDirectRGBA(iconId, paletteId);
    } else {
      // Try as SurfaceTexture first, fall back to direct
      const result = this.getRGBA(iconId, paletteId);
      if (result) return result;
      return this.getDirectRGBA(iconId, paletteId);
    }
  }

  /**
   * Get a data URL for a JPEG texture (format 0x1f4) directly from its raw bytes.
   * Returns null if the texture is not JPEG format or not found.
   * This avoids async decoding - the JPEG bytes become a data:image/jpeg URL.
   */
  getJPEGDataURL(textureId: number): string | null {
    const texData = this.portalDb.getFileData(textureId);
    if (!texData) return null;

    const texture = Texture.read(new DatReader(texData));
    if (!texture.isJPEG) return null;
    return texture.getJPEGDataURL();
  }

  /**
   * Async version of getDirectRGBA that handles JPEG textures.
   * For non-JPEG textures, returns the same as getDirectRGBA synchronously.
   */
  async getDirectRGBAAsync(textureId: number, paletteId?: number): Promise<RgbaImage | null> {
    const key = `direct:${textureId}:${paletteId ?? 0}`;
    const cached = this.rgbaCache.get(key);
    if (cached) {
      this.touchRgba(key);
      return cached;
    }

    const epoch = datMissEpoch();
    const texData = this.readTextureFile(textureId);
    if (!texData) return null;

    const texture = Texture.read(new DatReader(texData));

    let rgba: RgbaImage;
    if (texture.isJPEG) {
      rgba = await texture.toRGBAAsync();
    } else if (paletteId && texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(paletteId);
      rgba = colors ? texture.toRGBAWithPalette(colors) : texture.toRGBA();
    } else if (texture.defaultPaletteId !== null) {
      const colors = this.getPaletteColors(texture.defaultPaletteId);
      rgba = colors ? texture.toRGBAWithPalette(colors) : texture.toRGBA();
    } else {
      rgba = texture.toRGBA();
    }

    // RELEASE.streaming-regression-gate - decoded without a streamed palette: not cached.
    if (!noDatMissSince(epoch)) return rgba;
    this.rgbaCache.set(key, rgba);
    this.touchRgba(key);
    this.evictRgba();
    return rgba;
  }

  /**
   * Async version of getIconRGBA that handles JPEG textures. (TextureManager has a twin that
   * dispatches through its own overridable methods; see getIconRGBA.)
   */
  async getIconRGBAAsync(iconId: number, paletteId?: number): Promise<RgbaImage | null> {
    const fileType = (iconId >> 24) & 0xFF;
    if (fileType === PortalFileType.Texture) {
      return this.getDirectRGBAAsync(iconId, paletteId);
    }
    // Non-Texture types don't have JPEG format, use sync path
    return this.getIconRGBA(iconId, paletteId);
  }

  /** Decoded images currently cached. */
  get rgbaEntryCount(): number {
    return this.rgbaCache.size;
  }

  /** Palettes currently cached. */
  get paletteEntryCount(): number {
    return this.paletteCache.size;
  }

  /** RGBA bytes cached. */
  get estimatedMemoryBytes(): number {
    let total = 0;
    for (const entry of this.rgbaCache.values()) {
      total += entry.data.byteLength;
    }
    return total;
  }

  /** Clear the decoder's caches (palettes, decoded images, level lists). */
  clear(): void {
    this.paletteCache.clear();
    this.rgbaCache.clear();
    this.surfaceLevelCache.clear();
  }
}
