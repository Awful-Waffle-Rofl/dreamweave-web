/**
 * Golden harness for the terrain overlay buckets (the blend and road quads TerrainRenderer hands the OverlayMergePool).
 *
 * It drives the real TerrainRenderer.buildBlockVisuals path for one real landblock at one retail LOD and hashes
 * what the renderer pools: every bucket's key, layer, rank, name, quad count, array-merge hook, material class and its
 * vertex / uv / index data, in insertion order. The literal table in tests/verify-terrain-overlay-golden.ts holds hashes
 * captured from the ORIGINAL TerrainRenderer (before planCellLayers moved the layer planning into @ac/world-geom).
 *
 * Textures are stubs (1x1 pixels, every lookup succeeds), so the hash covers the full plan: no layer is dropped for a
 * missing texture. The data is real (portal.dat region description, cell.dat landblocks).
 */
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { TerrainRenderer } from '@ac/renderer/terrain/TerrainRenderer.js';
import { TerrainManager } from '@ac/renderer/terrain/TerrainManager.js';
import { retailBlockLod, buildLandblockLod, type BlockLod } from '@ac/renderer/terrain/LandblockMesh.js';
import type { CellView } from '@ac/world-geom/terrainLayers.js';
import type { TextureManager } from '@ac/renderer/models/TextureManager.js';
import type { PooledOverlayBucket } from '@ac/renderer/terrain/OverlayMergePool.js';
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
  /** A fresh renderer with the overlay textures built from stubs and `id` loaded as its only block. */
  renderer(id: number): TerrainRenderer;
  /** The per-cell view of block `id` at `lod`, built the way TerrainRenderer.buildBlockVisuals builds it (retail, no stitch). */
  view(id: number, lod: BlockLod): CellView;
}

/** A TextureManager whose every lookup succeeds with a 1x1 texture (the overlay builders only need that to exist). */
export function stubTextureManager(): TextureManager {
  const px = (): THREE.DataTexture => {
    const t = new THREE.DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1, THREE.RGBAFormat);
    t.needsUpdate = true;
    return t;
  };
  return {
    getTexture: () => px(),
    getRGBA: () => ({ data: new Uint8Array([0, 0, 0, 0]), width: 1, height: 1 }),
  } as unknown as TextureManager;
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
    renderer(id: number): TerrainRenderer {
      const tm = manager(id);
      const tr = new TerrainRenderer(new THREE.Scene(), tm);
      const textures = stubTextureManager();
      tr.buildTerrainBlendOverlays(texMerge, textures);
      tr.buildRoadOverlays(texMerge, textures);
      return tr;
    },
  };
}

export interface BucketSummary {
  hash: string;
  buckets: number;
  quads: number;
}

/** Build one block at `lod` through the renderer's real path and summarise the buckets it pooled. */
export function bucketSummary(tr: TerrainRenderer, id: number, lod: BlockLod): BucketSummary {
  let captured: Map<string, PooledOverlayBucket> | null = null;
  const pool = tr.overlayMergePool;
  const add = pool.addBlock.bind(pool);
  pool.addBlock = (blockId: number, b: Map<string, PooledOverlayBucket>) => { captured = b; add(blockId, b); };
  const built = (tr as unknown as { buildBlockVisuals(id: number, lod: BlockLod): boolean }).buildBlockVisuals(id, lod);
  pool.addBlock = add;
  if (!built) throw new Error(`block 0x${id.toString(16)} did not build`);
  return summarise(captured ?? new Map());
}

export function summarise(buckets: Map<string, PooledOverlayBucket>): BucketSummary {
  const h = createHash('sha256');
  let quads = 0;
  for (const [key, b] of buckets) {
    const m = b.material as THREE.MeshLambertMaterial;
    h.update(JSON.stringify({
      key, layer: b.layer, rank: b.rank, name: b.name, quadCount: b.quadCount,
      hook: b.array ? b.array.hook : 'none',
      material: { transparent: m.transparent, alpha: !!m.alphaMap, map: !!m.map, offset: m.polygonOffsetFactor },
    }));
    for (const arr of [new Float64Array(b.verts), new Float64Array(b.uvs), new Uint32Array(b.indices)]) {
      h.update(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    }
    quads += b.quadCount;
  }
  return { hash: h.digest('hex').slice(0, 16), buckets: buckets.size, quads };
}

/** The LOD at an offset from the viewer (retail scheme, the only one this golden pins). */
export function lodAt(dx: number, dy: number): BlockLod {
  return retailBlockLod(dx, dy);
}
