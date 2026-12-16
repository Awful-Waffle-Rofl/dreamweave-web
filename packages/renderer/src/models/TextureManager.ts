import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { TextureDecoder, hashPaletteColors, type SurfaceTextureLevel } from '@ac/world-geom/TextureDecoder.js';

// The dat -> RGBA decode moved to @ac/world-geom (TextureDecoder, shared with the acgl2 renderer);
// these two stay importable from here.
export { hashPaletteColors };
export type { SurfaceTextureLevel };

/**
 * TextureManager - on-demand texture decode from portal.dat, as plain RGBA pixels (no three texture is built or uploaded: acgl2 uploads its own).
 * Loads SurfaceTexture -> Texture -> RGBA pixel data, with palette application for indexed formats.
 *
 * CORE.17.h.g.c.d - client_highres.dat (retail's HiFi DAT, DBCache id 0x69466948) can be mounted as a second database: a SurfaceTexture's level list is ordered
 * highest-detail first and its index 0 is the highres level (in client_highres.dat for ~2,500 of the 3,024 two-level lists, in portal.dat itself for the rest -
 * RenderTexture::ConstructTexture @ 0044ba70 sizes the D3D texture at the first retained level). A 0x06 id is resolved portal.dat first, then client_highres.dat
 * (ACViewer's TextureCache chain).
 *
 * The dat -> RGBA decode (palettes, level selection and the decoded-image LRU) is a TextureDecoder, shared with the acgl2 renderer; this class owns one and adds the
 * icon / direct-texture dispatch the UI reads through (a test overrides getRGBA / getDirectRGBA on an instance).
 */
export class TextureManager {
  /** The shared three.js-free decoder (also used by the acgl2 renderer). */
  private readonly decoder: TextureDecoder;

  constructor(portalDb: DatFileSource, maxRgbaEntries = 4096, highResDb: DatDatabase | null = null) {
    this.decoder = new TextureDecoder(portalDb, maxRgbaEntries, highResDb);
  }

  /** Mount (or unmount) client_highres.dat. Already-decoded level-0 images stay cached. */
  setHighResDb(db: DatDatabase | null): void {
    this.decoder.setHighResDb(db);
  }

  /** The mounted client_highres.dat, if any. */
  get highRes(): DatDatabase | null {
    return this.decoder.highRes;
  }

  /** A SurfaceTexture's level list (highest detail first), or null when the 0x05 file is absent. */
  getSurfaceTextureLevels(surfaceTextureId: number): number[] | null {
    return this.decoder.getSurfaceTextureLevels(surfaceTextureId);
  }

  /**
   * The 0x06 id a level resolves to: the last entry for the portal level
   * (what retail draws at High: DropUnwantedLevels keeps the tail), index 0
   * for the highres level — only when the list has more than one entry
   * (a single-level list has no highres level to keep) and the file exists
   * in portal.dat or client_highres.dat.
   */
  resolveLevelTextureId(surfaceTextureId: number, level: SurfaceTextureLevel): number | null {
    return this.decoder.resolveLevelTextureId(surfaceTextureId, level);
  }

  /** Whether a SurfaceTexture has a highres (level-0) entry that can be drawn now. */
  hasHighResLevel(surfaceTextureId: number): boolean {
    return this.decoder.hasHighResLevel(surfaceTextureId);
  }

  /**
   * Get RGBA pixel data using a composite palette.
   */
  getRGBAWithPalette(surfaceTextureId: number, paletteColors: number[], isClipMap = false, level: SurfaceTextureLevel = 'portal'): { width: number; height: number; data: Uint8Array } | null {
    return this.decoder.getRGBAWithPalette(surfaceTextureId, paletteColors, isClipMap, level);
  }

  /**
   * Get RGBA pixel data from a SurfaceTexture ID.
   * Resolves SurfaceTexture → picks the requested level (the portal level by
   * default — the last entry, retail's High; 'hires' = index 0, the
   * client_highres.dat level, null when the list has no such level) →
   * converts to RGBA.
   */
  getRGBA(surfaceTextureId: number, paletteId?: number, isClipMap = false, level: SurfaceTextureLevel = 'portal'): { width: number; height: number; data: Uint8Array } | null {
    return this.decoder.getRGBA(surfaceTextureId, paletteId, isClipMap, level);
  }

  /**
   * Load and cache palette colors from a palette ID (0x04xxxxxx).
   */
  getPaletteColors(paletteId: number): number[] | null {
    return this.decoder.getPaletteColors(paletteId);
  }

  /** The highres (level-0) RGBA of a SurfaceTexture, or null when it has none (see getRGBA). */
  getHighResRGBA(surfaceTextureId: number, paletteId?: number, isClipMap = false): { width: number; height: number; data: Uint8Array } | null {
    return this.getRGBA(surfaceTextureId, paletteId, isClipMap, 'hires');
  }

  /**
   * Get RGBA pixel data from a raw Texture ID (0x06xxxxxx).
   * Unlike getRGBA() which expects a SurfaceTexture (0x05), this loads
   * the texture directly.
   */
  getDirectRGBA(textureId: number, paletteId?: number): { width: number; height: number; data: Uint8Array } | null {
    return this.decoder.getDirectRGBA(textureId, paletteId);
  }

  /**
   * Get RGBA pixel data from any icon/texture ID, auto-detecting whether
   * it's a SurfaceTexture, direct Texture, or other type. (Dispatches through
   * this.getRGBA / this.getDirectRGBA, which callers and tests may override.)
   * TextureDecoder has its own copy of this dispatch (for renderers with no TextureManager); this one
   * stays because verify-phase38 overrides getRGBA / getDirectRGBA on a TextureManager instance.
   */
  getIconRGBA(iconId: number, paletteId?: number): { width: number; height: number; data: Uint8Array } | null {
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
   * Convert an icon/texture ID to a data URL suitable for DOM <img> elements.
   * Handles SurfaceTexture and direct Texture IDs.
   */
  getIconDataURL(iconId: number, paletteId?: number): string | null {
    const rgba = this.getIconRGBA(iconId, paletteId);
    if (!rgba) return null;
    return TextureManager.rgbaToDataURL(rgba.width, rgba.height, rgba.data);
  }

  /**
   * Get a data URL for a JPEG texture (format 0x1f4) directly from its raw bytes.
   * Returns null if the texture is not JPEG format or not found.
   * This avoids async decoding — the JPEG bytes become a data:image/jpeg URL.
   */
  getJPEGDataURL(textureId: number): string | null {
    return this.decoder.getJPEGDataURL(textureId);
  }

  /**
   * Async version of getDirectRGBA that handles JPEG textures.
   * For non-JPEG textures, returns the same as getDirectRGBA synchronously.
   */
  async getDirectRGBAAsync(textureId: number, paletteId?: number): Promise<{ width: number; height: number; data: Uint8Array } | null> {
    return this.decoder.getDirectRGBAAsync(textureId, paletteId);
  }

  /**
   * Async version of getIconRGBA that handles JPEG textures. (TextureDecoder has a twin; this one
   * stays so the getDirectRGBAAsync / getIconRGBA overrides on a TextureManager instance are honoured.)
   */
  async getIconRGBAAsync(iconId: number, paletteId?: number): Promise<{ width: number; height: number; data: Uint8Array } | null> {
    const fileType = (iconId >> 24) & 0xFF;
    if (fileType === PortalFileType.Texture) {
      return this.getDirectRGBAAsync(iconId, paletteId);
    }
    // Non-Texture types don't have JPEG format, use sync path
    return this.getIconRGBA(iconId, paletteId);
  }

  /**
   * Convert RGBA pixel data to a data URL string.
   */
  static rgbaToDataURL(width: number, height: number, data: Uint8Array): string {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    const imageData = ctx.createImageData(width, height);
    imageData.data.set(data);
    ctx.putImageData(imageData, 0, 0);
    return canvas.toDataURL('image/png');
  }

  /** Clear all caches. */
  clear(): void {
    this.decoder.clear();
  }

  /** Get total memory usage estimate (RGBA bytes cached). */
  get estimatedMemoryBytes(): number {
    return this.decoder.estimatedMemoryBytes;
  }

  /** Get cache statistics for debugging. */
  get stats(): { rgbaEntries: number; palettes: number; estimatedMB: number; highResMounted: boolean } {
    return {
      rgbaEntries: this.decoder.rgbaEntryCount,
      palettes: this.decoder.paletteEntryCount,
      estimatedMB: Math.round(this.estimatedMemoryBytes / (1024 * 1024) * 10) / 10,
      highResMounted: this.decoder.highRes !== null,
    };
  }
}
