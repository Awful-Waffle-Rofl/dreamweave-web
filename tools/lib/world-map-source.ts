/**
 * Reads the world map bake's input (packages/renderer/src/dreamweave/map/bake/worldMapBake.ts
 * WorldMapSource) from the cell.dat and portal.dat. Shared by tools/build-world-map.ts and
 * the DAT-gated bake test. Decoding follows the owner-approved prototype exactly.
 */
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../../packages/dat-parser/src/DatReader.ts';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.ts';
import { LandblockInfo } from '../../packages/dat-parser/src/file-types/LandblockInfo.ts';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.ts';
import { SurfaceTexture } from '../../packages/dat-parser/src/file-types/SurfaceTexture.ts';
import { Texture } from '../../packages/dat-parser/src/file-types/Texture.ts';
import { Palette } from '../../packages/dat-parser/src/file-types/Palette.ts';
import { GRAIN_TILE, ROAD_COLOR, buildGrainTile, type WorldMapSource } from '../../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';

const REGION_ID = 0x13000000;

export interface SourceOptions {
  /** Restrict to this inclusive landblock range; everything else reads as missing. */
  range?: { lbx0: number; lbx1: number; lby0: number; lby1: number };
}

export function openWorldMapSource(cell: DatDatabase, portal: DatDatabase, opts: SourceOptions = {}): WorldMapSource {
  const region = new RegionDesc(new DatReader(portal.getFileData(REGION_ID)!));
  const decode = (stId: number): { width: number; height: number; data: ArrayLike<number> } => {
    const lv = SurfaceTexture.read(new DatReader(portal.getFileData(stId)!)).textures;
    const tex = Texture.read(new DatReader(portal.getFileData(lv[lv.length - 1])!));
    if (tex.defaultPaletteId !== null) {
      const pal = Palette.read(new DatReader(portal.getFileData(tex.defaultPaletteId)!));
      return tex.toRGBAWithPalette(pal.colors, false);
    }
    return tex.toRGBA();
  };
  const terrainColors = region.terrainInfo.terrainTypes.map((t: { terrainColor: number }): [number, number, number] => {
    const c = t.terrainColor >>> 0;
    return [(c >>> 16) & 255, (c >>> 8) & 255, c & 255];
  });
  const descs = region.terrainInfo.landSurfaces.texMerge!.terrainDesc as Array<{ terrainType: number; terrainTex: { texGID: number } }>;
  const grain: Float32Array[] = terrainColors.map((_: unknown, t: number) => {
    const d = descs.find((x) => x.terrainType === t);
    if (!d) return new Float32Array(GRAIN_TILE * GRAIN_TILE);
    const im = decode(d.terrainTex.texGID);
    return buildGrainTile(im.data, im.width, im.height);
  });
  const inRange = (x: number, y: number): boolean => {
    const r = opts.range;
    return !r || (x >= r.lbx0 && x <= r.lbx1 && y >= r.lby0 && y <= r.lby1);
  };
  const id = (x: number, y: number, low: number): number => ((x << 24) | (y << 16) | low) >>> 0;
  return {
    heightTable: region.landDefs.landHeightTable as ArrayLike<number>,
    terrainColors,
    grain,
    roadColor: ROAD_COLOR,
    readLandblock(x, y) {
      if (!inRange(x, y)) return null;
      const d = cell.getFileData(id(x, y, 0xffff));
      if (!d) return null;
      const lb = CellLandblock.read(new DatReader(d));
      return { terrain: lb.terrain, heights: lb.heights };
    },
    readBuildings(x, y) {
      if (!inRange(x, y)) return [];
      const li = cell.getFileData(id(x, y, 0xfffe));
      if (!li) return [];
      try {
        const info = new LandblockInfo(new DatReader(li));
        return info.buildings.map((bd: { frame: { origin: { x: number; y: number } } }) => ({ x: bd.frame.origin.x, y: bd.frame.origin.y }));
      } catch {
        return []; // the prototype skipped an unreadable LandblockInfo
      }
    },
  };
}
