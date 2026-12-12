/**
 * Per-cell terrain texture-layer planning, shared by the three.js TerrainRenderer and any other renderer that draws
 * the landscape (the acgl2 path), so both pick the same textures from one copy of the retail rules.
 *
 * `planCellLayers` is pure: it takes the per-cell inputs of a landblock at any retail LOD (a CellView) and the region's
 * TexMerge tables and returns, for every cell, what retail's TexMerge would merge for it (TexMergeCodes.ts has the
 * decomp references): the base terrain type, up to three terrain-blend overlay layers and up to two road layers, each
 * as (terrain texture id, alpha-map id, rotation), in the exact order the three.js path draws them. It reads no
 * textures and builds no geometry: a renderer that has not loaded a layer's textures skips that slot itself, which is
 * why a slot's index (not its position among the usable ones) is its draw layer.
 *
 * Maxima, from the code (TexMergeCodes.terrainBlend / roadCodes):
 * - blend overlays: 3 (all four corners differ: SW is the base and the other three overlay their corner; a shared pair
 *   gives at most 2);
 * - road layers: 2 (roadCodes returns up to two corner codes), or the whole cell is road (`roadFull`, an opaque road
 *   texture with no alpha map and no road layers).
 *
 * The packed form (`packCellLayers`) is 2 x RGBA32UI texels (8 u32 words) per cell for a GPU path.
 */
import type { TexMerge } from '@ac/dat-parser/file-types/RegionDesc.js';
import { cellPalCode, terrainBlend, roadCodes, roadCornersFromMask, findTerrainAlpha, findRoadAlpha } from './TexMergeCodes.js';

/**
 * DECOMP.terrain-lod - the per-cell inputs the layer planner reads, for a block at any retail LOD: a full-resolution
 * LandblockMesh (side 8) or a reduced LandblockLodMesh (side 4 / 2 / 1). Cells are indexed col * side + row.
 */
export interface CellView {
  /** Cells per side (8 = full resolution). */
  side: number;
  /** Vertex positions, x-major (side+1)^2, height in [1]. */
  positions: Float32Array;
  cellTerrainTypes: number[];
  cellRoadMasks: number[];
  /** 4 corner terrain types per cell, SW, SE, NE, NW. */
  cellCornerTerrainTypes: number[];
  /** 4 corner road bits per cell, SW, SE, NE, NW. */
  cellCornerRoadBits: number[];
}

/** The most terrain-blend overlay layers one cell can carry. */
export const MAX_BLEND_LAYERS = 3;
/** The most alpha-mapped road layers one cell can carry. */
export const MAX_ROAD_LAYERS = 2;
/** The terrain type whose texture is the road texture (TexMerge terrainDesc type 0x20). */
export const ROAD_TERRAIN_TYPE = 0x20;

/** The TexMerge tables the planner reads (a full TexMerge satisfies it). */
export type LayerTexMerge = Pick<TexMerge, 'terrainDesc' | 'cornerTerrainMaps' | 'sideTerrainMaps' | 'roadMaps'>;

/** Which halves to plan. A renderer whose blend and road tables came from different builders plans each half on its own. */
export interface PlanParts {
  /** Plan the terrain-blend overlays (default true). */
  blend?: boolean;
  /** Plan the road layers (default true). */
  roads?: boolean;
}

/**
 * The layers of every cell of one block, as parallel typed arrays (struct of arrays, no allocation per cell).
 * Cell index c = col * side + row. Blend arrays are indexed c * MAX_BLEND_LAYERS + slot, road arrays c * MAX_ROAD_LAYERS + slot.
 * A slot is USED when its bit is set in `blendMask[c]` / `roadMask[c]`; an unused slot's other entries are 0.
 * Slot order is the draw order: blend slot 0 draws first; a road layer draws over every blend layer.
 */
export interface CellLayers {
  /** Cells per side. */
  side: number;
  /** The block is drawn at a reduced LOD (side < 8): retail's palcode carries size code 4 and the alpha maps are subsampled. */
  reduced: boolean;
  /** side * side. */
  cells: number;
  /** Base terrain type of the cell, as the base mesh draws it (CellView.cellTerrainTypes). */
  baseType: Uint8Array;
  /** Texture id of the base terrain type (0 when the region has no terrainDesc for it). */
  baseTex: Uint32Array;
  /** Bit i set: blend slot i is used (the overlay exists and its alpha map was found). */
  blendMask: Uint8Array;
  /** Overlay terrain type per blend slot. */
  blendType: Uint8Array;
  /** Texture id of the overlay's terrain type (0 when the region has no terrainDesc for it). */
  blendTex: Uint32Array;
  /** Alpha-map texture id (TexMerge corner or side map texGID) per blend slot. */
  blendAlpha: Uint32Array;
  /** Alpha-map rotation 0..3 per blend slot. */
  blendRot: Uint8Array;
  /** Bit i set: road slot i is used. Never set on a roadFull cell. */
  roadMask: Uint8Array;
  /** 1: every corner is road, the cell is the opaque road texture alone (no alpha map). */
  roadFull: Uint8Array;
  /** Road alpha-map texture id (roadTexGID) per road slot. */
  roadAlpha: Uint32Array;
  /** Road alpha-map rotation 0..3 per road slot. */
  roadRot: Uint8Array;
  /** Texture id of the road terrain (type 0x20), shared by every road layer and full-road cell; 0 when the region has none. */
  roadTex: number;
}

/** The first terrainDesc texture id per terrain type (a type listed twice keeps its first, as the renderer's per-type cache does). */
function textureIdsByType(texMerge: LayerTexMerge): Map<number, number> {
  const ids = new Map<number, number>();
  for (const d of texMerge.terrainDesc) if (!ids.has(d.terrainType)) ids.set(d.terrainType, d.terrainTex.texGID);
  return ids;
}

/**
 * Plan the texture layers of every cell of `view` (TexMerge::GetTerrain, GetRoadCode, FindTerrainAlpha and FindRoadAlpha
 * over the cell's palcode, see TexMergeCodes.ts). Behaviour-neutral port of TerrainRenderer's collectTerrainBlendBuckets /
 * collectRoadOverlayBuckets decisions: which cells blend, which overlays and road codes each has, which alpha map and
 * rotation each picks. Pure and deterministic.
 */
export function planCellLayers(view: CellView, texMerge: LayerTexMerge, parts: PlanParts = {}): CellLayers {
  const side = view.side;
  const cells = side * side;
  const coarse = side < 8;
  const wantBlend = parts.blend !== false;
  const wantRoads = parts.roads !== false;
  const texOf = textureIdsByType(texMerge);

  const plan: CellLayers = {
    side, reduced: coarse, cells,
    baseType: new Uint8Array(cells),
    baseTex: new Uint32Array(cells),
    blendMask: new Uint8Array(cells),
    blendType: new Uint8Array(cells * MAX_BLEND_LAYERS),
    blendTex: new Uint32Array(cells * MAX_BLEND_LAYERS),
    blendAlpha: new Uint32Array(cells * MAX_BLEND_LAYERS),
    blendRot: new Uint8Array(cells * MAX_BLEND_LAYERS),
    roadMask: new Uint8Array(cells),
    roadFull: new Uint8Array(cells),
    roadAlpha: new Uint32Array(cells * MAX_ROAD_LAYERS),
    roadRot: new Uint8Array(cells * MAX_ROAD_LAYERS),
    roadTex: texOf.get(ROAD_TERRAIN_TYPE) ?? 0,
  };

  const ct = view.cellCornerTerrainTypes;
  const cr = view.cellCornerRoadBits;
  for (let col = 0; col < side; col++) {
    for (let row = 0; row < side; row++) {
      const cell = col * side + row;
      const cb = cell * 4;
      // A view that never fills cellTerrainTypes (a hand-built test view) plans with base type 0, as the old collectors never read it.
      const baseType = view.cellTerrainTypes?.[cell] ?? 0;
      plan.baseType[cell] = baseType;
      plan.baseTex[cell] = texOf.get(baseType) ?? 0;

      const t1 = ct[cb] ?? 0, t2 = ct[cb + 1] ?? 0, t3 = ct[cb + 2] ?? 0, t4 = ct[cb + 3] ?? 0;
      // The cell's palcode (GetCellRotation; size code 4 on a reduced block).
      const palcode = cellPalCode(cr[cb] ?? 0, cr[cb + 1] ?? 0, cr[cb + 2] ?? 0, cr[cb + 3] ?? 0, t1, t2, t3, t4, coarse);

      // Terrain blends: skipped when every corner has the same type, else the cell's overlays (TexMerge::GetTerrain).
      if (wantBlend && !(t1 === t2 && t1 === t3 && t1 === t4)) {
        const overlays = terrainBlend(palcode).overlays;
        for (let li = 0; li < overlays.length; li++) {
          const overlay = overlays[li];
          const pick = findTerrainAlpha(texMerge.cornerTerrainMaps, texMerge.sideTerrainMaps, overlay.tcode, palcode);
          if (!pick) continue;
          const slot = cell * MAX_BLEND_LAYERS + li;
          plan.blendMask[cell] |= 1 << li;
          plan.blendType[slot] = overlay.terrainType;
          plan.blendTex[slot] = texOf.get(overlay.terrainType) ?? 0;
          plan.blendAlpha[slot] = pick.alphaMap.texGID;
          plan.blendRot[slot] = pick.rotation;
        }
      }

      // Roads: a cell with no road corner has none; every corner road is the opaque road texture; else up to two alpha-mapped codes.
      const mask = wantRoads ? view.cellRoadMasks[cell] : 0;
      if (mask !== 0 && mask !== undefined) {
        const { rCodes, allRoad } = roadCodes(roadCornersFromMask(mask));
        if (allRoad) {
          plan.roadFull[cell] = 1;
        } else {
          for (let ri = 0; ri < MAX_ROAD_LAYERS; ri++) {
            if (rCodes[ri] === 0) break;
            const match = findRoadAlpha(texMerge.roadMaps, rCodes[ri], palcode);
            if (!match) continue;
            const slot = cell * MAX_ROAD_LAYERS + ri;
            plan.roadMask[cell] |= 1 << ri;
            plan.roadAlpha[slot] = match.roadMap.roadTexGID;
            plan.roadRot[slot] = match.rotation;
          }
        }
      }
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Packing for a GPU path: 2 x RGBA32UI texels (8 u32 words) per cell.
//
// Texture ids are dat file ids 0x0500xxxx (SurfaceTexture); only the low 16 bits are stored and the 0x0500 high half is
// restored on unpack, so packing throws RangeError on an id outside 0x0500xxxx (0 means "none"). Texel 0 is words 0-3
// (R, G, B, A), texel 1 is words 4-7. Bit n is bit n of the word (0 = least significant).
//
//   w0 (texel 0 R) header
//        bits  0-4   base terrain type
//        bit   5     roadFull
//        bits  6-8   blendMask (bit 6 = slot 0)
//        bits  9-10  roadMask (bit 9 = slot 0)
//        bit   11    reduced LOD block
//        bits 12-17  blend rotations, 2 bits per slot (slot 0 at bits 12-13)
//        bits 18-21  road rotations, 2 bits per slot (slot 0 at bits 18-19)
//        bits 22-31  0
//   w1 (texel 0 G)  blend slot 0 terrain texture (low 16) | blend slot 1 terrain texture << 16
//   w2 (texel 0 B)  blend slot 2 terrain texture (low 16) | road terrain texture << 16
//   w3 (texel 0 A)  base terrain texture (low 16) | (blend types, 5 bits per slot, slot 0 lowest) << 16
//   w4 (texel 1 R)  blend slot 0 alpha map (low 16) | blend slot 1 alpha map << 16
//   w5 (texel 1 G)  blend slot 2 alpha map (low 16) | road slot 0 alpha map << 16
//   w6 (texel 1 B)  road slot 1 alpha map (low 16)  | 0 << 16
//   w7 (texel 1 A)  0 (reserved)
//
// An unused slot packs as 0 in every field. The road terrain texture is stored even for a cell with no road, so a texel
// is self-contained; it is 0 only when the region has no road terrain.
// ---------------------------------------------------------------------------------------------------------------------

/** u32 words per packed cell (two RGBA32UI texels). */
export const PACKED_WORDS_PER_CELL = 8;

/** The high half every packed texture id must carry (dat type 0x05, SurfaceTexture). */
export const PACKED_TEXTURE_HIGH = 0x0500;

function low16(id: number): number {
  if (id === 0) return 0;
  if ((id >>> 16) !== PACKED_TEXTURE_HIGH) throw new RangeError(`texture id 0x${(id >>> 0).toString(16)} is not 0x0500xxxx`);
  return id & 0xffff;
}

function restore16(low: number, used: boolean): number {
  return used ? ((PACKED_TEXTURE_HIGH << 16) | low) >>> 0 : 0;
}

/** Pack every cell of a plan into `out` (8 words per cell; allocated when omitted). */
export function packCellLayers(plan: CellLayers, out: Uint32Array = new Uint32Array(plan.cells * PACKED_WORDS_PER_CELL)): Uint32Array {
  if (out.length < plan.cells * PACKED_WORDS_PER_CELL) throw new RangeError('packCellLayers: output buffer too small');
  const roadTex = low16(plan.roadTex);
  for (let c = 0; c < plan.cells; c++) {
    const o = c * PACKED_WORDS_PER_CELL;
    const bm = plan.blendMask[c], rm = plan.roadMask[c];
    if (plan.baseType[c] > 31) throw new RangeError(`base terrain type ${plan.baseType[c]} does not fit 5 bits`);
    let blendRot = 0, roadRot = 0, blendTypes = 0;
    const bTex: number[] = [0, 0, 0], bAlpha: number[] = [0, 0, 0], rAlpha: number[] = [0, 0];
    for (let i = 0; i < MAX_BLEND_LAYERS; i++) {
      if (!(bm & (1 << i))) continue;
      const s = c * MAX_BLEND_LAYERS + i;
      if (plan.blendType[s] > 31) throw new RangeError(`blend terrain type ${plan.blendType[s]} does not fit 5 bits`);
      blendRot |= (plan.blendRot[s] & 3) << (2 * i);
      blendTypes |= plan.blendType[s] << (5 * i);
      bTex[i] = low16(plan.blendTex[s]);
      bAlpha[i] = low16(plan.blendAlpha[s]);
    }
    for (let i = 0; i < MAX_ROAD_LAYERS; i++) {
      if (!(rm & (1 << i))) continue;
      const s = c * MAX_ROAD_LAYERS + i;
      roadRot |= (plan.roadRot[s] & 3) << (2 * i);
      rAlpha[i] = low16(plan.roadAlpha[s]);
    }
    out[o] = (plan.baseType[c] | (plan.roadFull[c] << 5) | (bm << 6) | (rm << 9) | ((plan.reduced ? 1 : 0) << 11)
      | (blendRot << 12) | (roadRot << 18)) >>> 0;
    out[o + 1] = (bTex[0] | (bTex[1] << 16)) >>> 0;
    out[o + 2] = (bTex[2] | (roadTex << 16)) >>> 0;
    out[o + 3] = (low16(plan.baseTex[c]) | (blendTypes << 16)) >>> 0;
    out[o + 4] = (bAlpha[0] | (bAlpha[1] << 16)) >>> 0;
    out[o + 5] = (bAlpha[2] | (rAlpha[0] << 16)) >>> 0;
    out[o + 6] = rAlpha[1] >>> 0;
    out[o + 7] = 0;
  }
  return out;
}

/** One used layer of an unpacked cell. */
export interface UnpackedLayer {
  /** Terrain type (the road type 0x20 for a road layer). */
  terrainType: number;
  /** Terrain texture id (0 when the region had none). */
  terrainTex: number;
  /** Alpha-map texture id. */
  alpha: number;
  rotation: number;
}

/** One cell read back from the packed form. `blend` / `road` hold null for an unused slot. */
export interface UnpackedCell {
  baseType: number;
  baseTex: number;
  roadFull: boolean;
  reduced: boolean;
  blend: (UnpackedLayer | null)[];
  road: (UnpackedLayer | null)[];
}

/** Read cell `cell` back from packed words (the CPU mirror of the shader's texel fetches). */
export function unpackCellLayers(words: Uint32Array, cell: number): UnpackedCell {
  const o = cell * PACKED_WORDS_PER_CELL;
  const h = words[o];
  const bm = (h >>> 6) & 7, rm = (h >>> 9) & 3;
  const roadTex = words[o + 2] >>> 16;
  const blendTexLow = [words[o + 1] & 0xffff, words[o + 1] >>> 16, words[o + 2] & 0xffff];
  const blendAlphaLow = [words[o + 4] & 0xffff, words[o + 4] >>> 16, words[o + 5] & 0xffff];
  const roadAlphaLow = [words[o + 5] >>> 16, words[o + 6] & 0xffff];
  const blendTypes = words[o + 3] >>> 16;
  const blend: (UnpackedLayer | null)[] = [];
  for (let i = 0; i < MAX_BLEND_LAYERS; i++) {
    blend.push((bm & (1 << i)) === 0 ? null : {
      terrainType: (blendTypes >>> (5 * i)) & 31,
      terrainTex: blendTexLow[i] === 0 ? 0 : restore16(blendTexLow[i], true),
      alpha: restore16(blendAlphaLow[i], true),
      rotation: (h >>> (12 + 2 * i)) & 3,
    });
  }
  const road: (UnpackedLayer | null)[] = [];
  for (let i = 0; i < MAX_ROAD_LAYERS; i++) {
    road.push((rm & (1 << i)) === 0 ? null : {
      terrainType: ROAD_TERRAIN_TYPE,
      terrainTex: roadTex === 0 ? 0 : restore16(roadTex, true),
      alpha: restore16(roadAlphaLow[i], true),
      rotation: (h >>> (18 + 2 * i)) & 3,
    });
  }
  const baseTexLow = words[o + 3] & 0xffff;
  return {
    baseType: h & 31,
    baseTex: baseTexLow === 0 ? 0 : restore16(baseTexLow, true),
    roadFull: ((h >>> 5) & 1) === 1,
    reduced: ((h >>> 11) & 1) === 1,
    blend,
    road,
  };
}
