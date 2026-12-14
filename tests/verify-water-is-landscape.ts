/**
 * BUG.watersurface-plane-shows-through-sea-level-land - retail has no water
 * plane; water is the landscape mesh itself.
 *
 * The EoL client textures every landscape cell through LandSurf::SelectTerrain
 * @ 00503070 -> TexMerge::MakeNewSurface @ 005049b0 (an opaque SH_TEXMERGE
 * custom surface built from the RegionDesc TMTerrainDesc textures), water
 * terrain types included. TERRAIN_SURF_CHAR (globals.tsv: 1 for indices
 * 16-20, the water types) is read only by physics - CLandBlockStruct::
 * CalcCellWater @ 00531550, calc_water_depth @ 005315f0, CLandCell::
 * find_terrain - never by the renderer; CRegionDesc::UnPack @ 004ff440 never
 * allocates its `water_info`. Our old WaterSurface (an invented 0x1a4a6a
 * MeshPhong sheet at y=0 with sine waves) poked through sea-level land at
 * Beach Fort and is gone.
 *
 * C3-tr: the three.js TerrainRenderer cases (materials per water type, one pool mesh per material) went with it; acgl2 draws the landscape.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'fs';
import type { TMTerrainDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import { isWaterTerrainType } from '@ac/shared';
import { openDat } from './_harness/dat.js';

/** The decomp's TERRAIN_SURF_CHAR (reference/client-eol/symbols/globals.tsv, 0x7c9250). */
const TERRAIN_SURF_CHAR = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

describe('water terrain is the landscape, not a sea-level plane', () => {
  it('water terrain types are exactly TERRAIN_SURF_CHAR\'s WATER entries (16-20)', () => {
    for (let t = 0; t < 32; t++) expect(isWaterTerrainType(t)).toBe(TERRAIN_SURF_CHAR[t] === 1);
  });

  it('the invented WaterSurface module no longer exists', async () => {
    const path = '../packages/renderer/src/effects/' + 'WaterSurface.js';
    await expect(import(/* @vite-ignore */ path)).rejects.toThrow();
  });
});

// -- DAT-backed: the real region gives every water type its own texture --
const PORTAL_DAT = 'dat/client_portal.dat';

describe.skipIf(!existsSync(PORTAL_DAT))('real RegionDesc 0x13000000 water terrain textures', () => {
  let terrainDesc: TMTerrainDesc[];
  let hasFile: (id: number) => boolean;

  beforeAll(async () => {
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const db = openDat(PORTAL_DAT);
    const rd = new RegionDesc(new DatReader(db.getFileData(0x13000000)!));
    terrainDesc = rd.terrainInfo.landSurfaces.texMerge!.terrainDesc;
    hasFile = (id) => db.getFileData(id) != null;
  });

  it('types 16-20 each have a TMTerrainDesc whose SurfaceTexture exists in the portal DAT', () => {
    for (let t = 0x10; t <= 0x14; t++) {
      const d = terrainDesc.find(x => x.terrainType === t);
      expect(d, `terrain type ${t}`).toBeDefined();
      expect(d!.terrainTex.texGID >>> 24).toBe(0x05);
      expect(hasFile(d!.terrainTex.texGID)).toBe(true);
    }
  });
});
