/**
 * Golden harness for the terrain overlay layer plan (the blend and road quads the world draws over the base terrain).
 *
 * It opens the real portal.dat region description and cell.dat landblocks and builds the per-cell view of one block at one retail LOD, the input of
 * `planCellLayers` (@ac/world-geom). The literal table in tests/verify-terrain-overlay-golden.ts holds the QUAD COUNTS the original three.js
 * TerrainRenderer pooled for those blocks (before planCellLayers moved the layer planning into @ac/world-geom); C3-tr deleted that renderer, so
 * the bucket hashes went with it and the counts remain the pin on the plan. The data is real (portal.dat region description, cell.dat landblocks).
 */
import { retailBlockLod, buildLandblockLod, type BlockLod } from '@ac/renderer/terrain/LandblockMesh.js';
import { TerrainManager } from '@ac/renderer/terrain/TerrainManager.js';
import type { CellView } from '@ac/world-geom/terrainLayers.js';
import { RegionDesc, type TexMerge } from '@ac/dat-parser/file-types/RegionDesc.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { CellLandblock } from '@ac/dat-parser/file-types/CellLandblock.js';
import { openDat, DAT_PATHS } from './dat.js';

/** The 12 golden landblocks and why each is in the set (counts from a whole-world scan of cell.dat, 2026-12-11). */
export const GOLDEN_BLOCKS: ReadonlyArray<{ id: number; why: string }> = [
  { id: 0xa9b4ffff, why: 'Holtburg: roads crossing blends' },
  { id: 0xc88cffff, why: 'full-road cell, two-code road cells, roads over blends' },
  { id: 0x5ce7ffff, why: 'two-code road cells' },
  { id: 0x1eb1ffff, why: '11 full-road cells beside water corners' },
  { id: 0xecf8ffff, why: '22 three-overlay cells, 43 water-corner cells' },
  { id: 0x472cffff, why: 'three-overlay cells, no water' },
  { id: 0x1fb1ffff, why: 'road + three-overlay + water together' },
  { id: 0xcdc1ffff, why: 'water edge, many two-overlay cells' },
  { id: 0xf518ffff, why: 'water edge, mixed overlay counts' },
  { id: 0xb96fffff, why: 'roads under 31 blended cells' },
  { id: 0xc1c9ffff, why: 'two- and three-overlay blends, no road' },
  { id: 0x33d9ffff, why: 'full-road cells, two-code road cells' },
];

/** The retail LOD offsets (dx, dy in blocks from the viewer) that give side 8, 4, 2 and 1. */
export const GOLDEN_LODS: ReadonlyArray<{ side: 8 | 4 | 2 | 1; dx: number; dy: number }> = [
  { side: 8, dx: 0, dy: 0 },
  { side: 4, dx: 2, dy: 2 },
  { side: 2, dx: 4, dy: -4 },
  { side: 1, dx: 6, dy: 0 },
];

export interface GoldenWorld {
  texMerge: TexMerge;
  region: RegionDesc;
  /** The per-cell view of block `id` at `lod` (retail, no stitch): what the world's terrain plan reads. */
  view(id: number, lod: BlockLod): CellView;
}

export function openGoldenWorld(): GoldenWorld {
  const portal = openDat(DAT_PATHS.portal);
  const cell = openDat(DAT_PATHS.cell);
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const texMerge = region.terrainInfo.landSurfaces.texMerge!;
  const manager = (id: number): TerrainManager => {
    const tm = new TerrainManager({ loadRadius: 0, landHeightTable: region.landDefs.landHeightTable });
    tm.init(cell, { read: (reader: DatReader) => CellLandblock.read(reader) });
    const { blockX, blockY } = TerrainManager.fileIdToBlock(id);
    tm.update(blockX * 192 + 96, blockY * 192 + 96);
    return tm;
  };
  return {
    texMerge,
    region,
    view(id: number, lod: BlockLod): CellView {
      const mesh = manager(id).getMesh(id)!;
      if (lod.sideCells === 8) {
        return {
          side: 8, positions: mesh.geometry.positions, cellTerrainTypes: mesh.cellTerrainTypes, cellRoadMasks: mesh.cellRoadMasks,
          cellCornerTerrainTypes: mesh.cellCornerTerrainTypes, cellCornerRoadBits: mesh.cellCornerRoadBits,
        };
      }
      const r = buildLandblockLod(mesh.source, lod, { fullResNormals: false });
      return {
        side: lod.sideCells, positions: r.geometry.positions, cellTerrainTypes: r.cellTerrainTypes, cellRoadMasks: r.cellRoadMasks,
        cellCornerTerrainTypes: r.cellCornerTerrainTypes, cellCornerRoadBits: r.cellCornerRoadBits,
      };
    },
  };
}

/** The LOD at an offset from the viewer (retail scheme, the only one this golden pins). */
export function lodAt(dx: number, dy: number): BlockLod {
  return retailBlockLod(dx, dy);
}
