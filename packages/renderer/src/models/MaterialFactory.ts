import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Surface } from '@ac/dat-parser/file-types/Surface.js';
import type { TextureManager } from './TextureManager.js';
import { surfaceBlendsAdditive, surfaceTextureSource } from '@ac/world-geom/surfaceState.js';

/**
 * MaterialFactory - a DAT Surface as plain data (the parsed Surface, the decoded image of the texture it asks for, whether it blends additively). No material is built:
 * acgl2 draws every surface from the DAT itself (@ac/world-geom's surfaceState holds the retail blend, alpha-test and delay-list decisions it shares with this reader).
 */
export class MaterialFactory {
  private portalDb: DatDatabase;
  private textureManager: TextureManager;

  constructor(portalDb: DatDatabase, textureManager: TextureManager) {
    this.portalDb = portalDb;
    this.textureManager = textureManager;
  }

  /** The parsed DAT Surface for an id, or null (VISUAL.night-sky-vs-retail). */
  getSurface(surfaceId: number): Surface | null {
    try { return this.loadSurface(surfaceId); } catch { return null; }
  }

  /**
   * A Surface's texture and blend as plain data (three-free, nothing is cached or uploaded): the decoded RGBA8 of the texture it asks for (`surfaceTextureSource`'s choice; the portal level), or null for a Surface with no texture or one that does not decode, and
   * whether it blends additively (`surfaceBlendsAdditive`, what marks a DAT additive surface). Null for an unreadable Surface. The sky disc record reads it (ModelRenderer.skyDisc).
   */
  surfaceImage(surfaceId: number): { image: { width: number; height: number; data: Uint8Array } | null; additive: boolean } | null {
    const surface = this.getSurface(surfaceId);
    if (!surface) return null;
    const source = surfaceTextureSource(surface, undefined, undefined, undefined);
    let image: { width: number; height: number; data: Uint8Array } | null = null;
    if (source) {
      try { image = this.textureManager.getRGBA(source.textureId, source.paletteId, source.isClip); } catch { image = null; }
    }
    return { image, additive: surfaceBlendsAdditive(surface.type) };
  }

  /**
   * What a sky layer reader asks of a Surface (three-free, nothing is cached or uploaded): whether the surface asks for a texture (`surfaceTextureSource` finds one: the retail
   * material has a map) and whether it blends additively (`surfaceBlendsAdditive`). Null for an unreadable Surface. The sky layer record reads it (ModelRenderer.skyLayer).
   */
  surfaceLayerPart(surfaceId: number): { mapped: boolean; additive: boolean } | null {
    const surface = this.getSurface(surfaceId);
    if (!surface) return null;
    return { mapped: surfaceTextureSource(surface, undefined, undefined, undefined) !== null, additive: surfaceBlendsAdditive(surface.type) };
  }

  /**
   * Load and parse a Surface from portal.dat.
   */
  private loadSurface(surfaceId: number): Surface | null {
    const data = this.portalDb.getFileData(surfaceId);
    if (!data) return null;
    return Surface.read(new DatReader(data));
  }
}
