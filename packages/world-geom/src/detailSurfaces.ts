/**
 * `LScape::SetDetailTexturing`'s reads of the region, three-free: which terrain_desc list index holds the landscape,
 * building, environment and object detail surface, and the detail texture id + tiling at each. The three.js renderer's
 * detail pass (renderer models/DetailTexturing.ts) and the dat-root loaders read it from here.
 */

/** `LScape::SetDetailTexturing` terrain_desc list indices. */
export const RETAIL_DETAIL_TERRAIN_INDEX = { landscape: 0, building: 1, environment: 2, object: 3 } as const;

export interface DetailSurface {
  texGID: number;
  tiling: number;
}

export interface RegionDetailSurfaces {
  landscape: DetailSurface | null;
  building: DetailSurface | null;
  environment: DetailSurface | null;
  object: DetailSurface | null;
}

export interface TerrainDescLike {
  terrainTex: { detailTexGID: number; detailTexTiling: number };
}

const INVALID_DETAIL_DID = 0xffffffff;

function detailSurfaceAt(list: readonly TerrainDescLike[], index: number): DetailSurface | null {
  const desc = list[index];
  if (!desc) return null;
  const gid = desc.terrainTex.detailTexGID >>> 0;
  if (gid === 0 || gid === INVALID_DETAIL_DID) return null;
  return { texGID: gid, tiling: desc.terrainTex.detailTexTiling >>> 0 };
}

/**
 * `LScape::SetDetailTexturing`'s reads of the region: the detail surface +
 * tiling for each of the four terrain_desc list indices. The DID is
 * INVALID (`GenerateDetailSurface` returns null) when absent.
 */
export function regionDetailSurfaces(texMerge: { terrainDesc: readonly TerrainDescLike[] }): RegionDetailSurfaces {
  const list = texMerge.terrainDesc;
  return {
    landscape: detailSurfaceAt(list, RETAIL_DETAIL_TERRAIN_INDEX.landscape),
    building: detailSurfaceAt(list, RETAIL_DETAIL_TERRAIN_INDEX.building),
    environment: detailSurfaceAt(list, RETAIL_DETAIL_TERRAIN_INDEX.environment),
    object: detailSurfaceAt(list, RETAIL_DETAIL_TERRAIN_INDEX.object),
  };
}
