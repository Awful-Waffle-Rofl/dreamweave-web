import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import type { Surface } from '@ac/dat-parser/file-types/Surface.js';
import { buildGfxObjGeometry, type GfxObjGeometry } from './GfxObjMesh.js';
import type { MaterialFactory } from './MaterialFactory.js';
import { LruMap } from '../utils/LruMap.js';
import { surfaceIsTextured } from '@ac/world-geom/surfaceState.js';

// Three-free (@ac/world-geom, shared with the acgl2 renderer); stays importable from here.
export { surfaceIsTextured };

/**
 * ModelRenderer - a GfxObj's plain data from portal.dat: the parsed file, its geometry arrays and the sky readers' views of it. No three object is built
 * (acgl2 draws every GfxObj from the DAT itself).
 */
export class ModelRenderer {
  private portalDb: DatDatabase;
  private materialFactory: MaterialFactory;
  // ASSESS: bounded leak backstop (fresh-eyes audit 2026-06-10). GfxObjGeometry
  // is plain typed arrays that live meshes also reference through their
  // BufferAttributes, so eviction must NOT dispose anything — we just drop the
  // cache reference and GC reclaims orphans. 4096 entries (typically tens of
  // KB each) far exceeds the distinct GfxObjs a session touches.
  private geometryCache = new LruMap<number, GfxObjGeometry>(4096);

  constructor(portalDb: DatDatabase, materialFactory: MaterialFactory) {
    this.portalDb = portalDb;
    this.materialFactory = materialFactory;
  }

  /**
   * Load and parse a GfxObj from portal.dat.
   */
  loadGfxObj(gfxObjId: number): GfxObj | null {
    const data = this.portalDb.getFileData(gfxObjId);
    if (!data) return null;
    return new GfxObj(new DatReader(data));
  }

  /**
   * Get or compute the geometry arrays for a GfxObj.
   */
  getGeometry(gfxObjId: number): GfxObjGeometry | null {
    const cached = this.geometryCache.get(gfxObjId);
    if (cached) return cached;

    const gfxObj = this.loadGfxObj(gfxObjId);
    if (!gfxObj) return null;

    const geom = buildGfxObjGeometry(gfxObj);
    this.geometryCache.set(gfxObjId, geom);
    return geom;
  }

  /**
   * A sky disc's GfxObj as plain data, no three object built (C4-sk): the box centre of every vertex (the bounding-sphere centre of each of the old mesh builder's sub-meshes, which all shared the one position buffer), in the geometry's axes, and the source image of the disc's textured surface: the first surface, in sub-mesh order, that decodes a texture
   * (a moon's must not be a DAT additive one: Moon B's halo is). `surfaceId` is that surface; `image` is null when none decodes. Null when the GfxObj has no geometry.
   */
  skyDisc(gfxObjId: number, kind: 'sun' | 'moon'): { centre: [number, number, number]; surfaceId: number; image: { width: number; height: number; data: Uint8Array } | null } | null {
    const gfxObj = this.loadGfxObj(gfxObjId);
    const geom = this.getGeometry(gfxObjId);
    if (!gfxObj || !geom || geom.indices.length === 0 || geom.positions.length < 3) return null;
    const p = geom.positions;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i + 2 < p.length; i += 3) {
      if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1];
      if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2];
    }
    const centre: [number, number, number] = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
    const seen = new Set<number>();
    for (let tri = 0; tri < geom.surfaceIndices.length; tri++) {
      const surfaceId = gfxObj.surfaces[geom.surfaceIndices[tri]] ?? 0;
      if (seen.has(surfaceId)) continue;
      seen.add(surfaceId);
      const s = this.materialFactory.surfaceImage(surfaceId);
      if (!s || !s.image || (kind === 'moon' && s.additive)) continue;
      return { centre, surfaceId, image: s.image };
    }
    return { centre, surfaceId: 0, image: null };
  }

  /**
   * A sky layer's GfxObj as plain data, no three object built (C4-sk layer 2): the DAT surfaces it draws with in order of first use, each with whether it asks for a texture and whether
   * it blends additively (what the retail material of its sub-mesh has: a map, and `srcAdditive`). A surface that does not read is `mapped: false, additive: false` (a plain material).
   * Null when the GfxObj has no geometry.
   */
  skyLayer(gfxObjId: number): { surfaceId: number; mapped: boolean; additive: boolean }[] | null {
    const gfxObj = this.loadGfxObj(gfxObjId);
    const geom = this.getGeometry(gfxObjId);
    if (!gfxObj || !geom || geom.indices.length === 0) return null;
    const out: { surfaceId: number; mapped: boolean; additive: boolean }[] = [];
    const seen = new Set<number>();
    for (let tri = 0; tri < geom.surfaceIndices.length; tri++) {
      const surfaceId = gfxObj.surfaces[geom.surfaceIndices[tri]] ?? 0;
      if (seen.has(surfaceId)) continue;
      seen.add(surfaceId);
      const p = this.materialFactory.surfaceLayerPart(surfaceId);
      out.push({ surfaceId, mapped: p?.mapped ?? false, additive: p?.additive ?? false });
    }
    return out;
  }

  /** The parsed DAT Surface (0x08) for an id, or null. */
  getSurface(surfaceId: number): Surface | null {
    return this.materialFactory.getSurface(surfaceId);
  }

  /**
   * Get the number of cached geometries.
   */
  get cacheSize(): number {
    return this.geometryCache.size;
  }

  /**
   * Clear all cached geometry data.
   */
  clear(): void {
    this.geometryCache.clear();
  }
}
