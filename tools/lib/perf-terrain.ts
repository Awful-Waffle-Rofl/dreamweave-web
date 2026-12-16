/**
 * perf-terrain: the ground of the outdoor landblocks the baked perf realms (tools/lib/realm-scenes.ts) place objects on, so the generator can give every object a
 * ground height without a browser, a server or the dat files.
 *
 * WHERE THE NUMBERS CAME FROM [obs, 2026-12-10]: client_cell.dat record 0x<LLLL>FFFF (CellLandblock.Height) mapped through the portal dat's RegionDesc.LandDefs.LandHeightTable,
 * read with a throwaway console program that references ACE.DatLoader (the same calls as ACE.Content.Tools SurfaceTerrain.Load); nothing else is read from the dat. The same
 * program reproduced the committed 0x15B3 table of tools/lib/ml-fight-terrain.ts value for value, which is the check that the method is the one that table used.
 * The cell-split rule and the triangle interpolation are the ones ml-fight-terrain.ts ports from ACE.Content.Tools SurfaceTerrain.SplitsSWtoNE / GetZ.
 *
 * VERIFIED [obs, 2026-12-10]: `npx tsx tools/check-perf-terrain.ts` compares every table here with the dats through the repo's own dat-parser (packages/dat-parser, a reader independent of the
 * ACE.DatLoader program above): all five tables match vertex for vertex. The tables stay committed because the generator, its tests and `--check` run on machines without dats; re-run that tool after adding a landblock.
 *
 * INDEX: heights[vx * 9 + vy], vertices 24 m apart, vx across (east), vy up (north), landblock-local metres. A landblock the realm scenes need and this table lacks is a
 * thrown error (never a guessed height): add its 81 numbers the same way.
 */
import { TERRAIN_15B3_HEIGHTS, splitsSWtoNE } from './ml-fight-terrain.ts';

export const TERRAIN_CELL_M = 24;
export const TERRAIN_BLOCK_M = 192;

const FLAT_90 = Array.from({ length: 81 }, () => 90);

/** Landblock id -> its 81 vertex heights (m). */
export const TERRAIN_HEIGHTS: Readonly<Record<number, readonly number[]>> = {
  // Marae Lassel (the ml-fight capture's landblock): the committed table of ml-fight-terrain.ts.
  0x15b3: TERRAIN_15B3_HEIGHTS,
  // The Marae plateau of the crowd-ml scenarios: flat, 90 m on all 81 vertices.
  0x1fb5: FLAT_90,
  // The three alternative crowd spots (tools/lib/crowd-spots.ts) are on the same plateau: also flat, 90 m on all 81 vertices (check-perf-terrain.ts compares them with the dats).
  0x1fb9: FLAT_90,
  0x21b9: FLAT_90,
  0x20b5: FLAT_90,
  // The Holtburg-north field of crowd-npcs and autoplay-fight (0xA9B3), and the two neighbours their rings reach.
  0xa9b3: [86, 94, 94, 94, 94, 94, 94, 94, 90, 94, 94, 94, 94, 94, 94, 94, 94, 90, 94, 94, 94, 94, 94, 94, 94, 94, 90, 94, 94, 94, 98, 100, 100, 98, 96, 94, 94, 94, 100, 104, 106, 106, 104, 100, 94, 94, 98, 104, 110, 110, 110, 106, 102, 94, 96, 100, 106, 112, 114, 112, 108, 102, 94, 100, 104, 108, 116, 116, 112, 108, 102, 94, 102, 106, 110, 116, 116, 112, 108, 102, 96],
  0xa8b3: [32, 32, 32, 32, 32, 32, 32, 32, 32, 34, 34, 36, 36, 36, 36, 36, 36, 36, 38, 38, 40, 40, 42, 42, 42, 42, 42, 42, 44, 46, 46, 48, 50, 50, 50, 50, 48, 50, 54, 56, 58, 60, 60, 60, 60, 56, 58, 62, 64, 68, 70, 70, 70, 68, 64, 68, 70, 72, 76, 78, 78, 78, 76, 72, 76, 80, 82, 84, 86, 86, 84, 82, 86, 94, 94, 94, 94, 94, 94, 94, 90],
  0xa9b2: [54, 56, 60, 62, 66, 70, 74, 80, 86, 62, 64, 68, 70, 74, 78, 82, 88, 94, 70, 72, 74, 78, 80, 84, 90, 94, 94, 78, 80, 84, 94, 94, 94, 94, 94, 94, 80, 84, 94, 94, 94, 94, 94, 94, 94, 84, 84, 94, 94, 94, 94, 94, 94, 94, 84, 84, 94, 94, 94, 94, 94, 94, 96, 100, 100, 98, 96, 94, 94, 94, 96, 100, 106, 104, 102, 100, 98, 96, 96, 100, 102],
};

/** Whether this module holds the ground of `landblock`. */
export const hasTerrain = (landblock: number): boolean => TERRAIN_HEIGHTS[landblock] !== undefined;

/** Ground height (m) at a landblock-local point of `landblock`: the plane of the triangle of its 24 m cell that contains it. Throws for a landblock without a table. */
export function groundZAt(landblock: number, x: number, y: number): number {
  const h = TERRAIN_HEIGHTS[landblock];
  if (!h) throw new Error(`perf-terrain: no terrain table for landblock 0x${landblock.toString(16).toUpperCase().padStart(4, '0')} (add its 81 vertex heights to tools/lib/perf-terrain.ts)`);
  const at = (vx: number, vy: number): number => h[vx * 9 + vy]!;
  const L = TERRAIN_CELL_M;
  const cx = Math.min(Math.floor(Math.max(0, Math.min(x, TERRAIN_BLOCK_M)) / L), 7);
  const cy = Math.min(Math.floor(Math.max(0, Math.min(y, TERRAIN_BLOCK_M)) / L), 7);
  const u = Math.max(0, Math.min(x, TERRAIN_BLOCK_M)) - cx * L, v = Math.max(0, Math.min(y, TERRAIN_BLOCK_M)) - cy * L;
  const zSW = at(cx, cy), zSE = at(cx + 1, cy), zNW = at(cx, cy + 1), zNE = at(cx + 1, cy + 1);
  if (splitsSWtoNE((landblock >> 8) * 8 + cx, (landblock & 0xff) * 8 + cy)) {
    if (v <= u) return zSW + (zSE - zSW) * (u / L) + (zNE - zSE) * (v / L);
    return zSW + (zNE - zNW) * (u / L) + (zNW - zSW) * (v / L);
  }
  if (u + v <= L) return zSW + (zSE - zSW) * (u / L) + (zNW - zSW) * (v / L);
  return zNE + (zNW - zNE) * (1 - u / L) + (zSE - zNE) * (1 - v / L);
}
