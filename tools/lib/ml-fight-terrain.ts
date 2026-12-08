/**
 * ml-fight-terrain: the ground of landblock 0x15B3 (Marae Lassel, the ml-fight capture's landblock), for the replay generator's stand and spot heights.
 *
 * WHY A TABLE. The explicit `stands` form of population.spawn (tools/lib/perf-scenario.ts SpawnStand) carries its own height: the spawn step does not read the
 * terrain for it. The crowd-ml ring is flat (Z 90 on all 81 vertices), so one number serves there; 0x15B3 is rolling moss (ground 12 to 30 m), so each stand and spot
 * needs its own height. The generator cannot call the live client's terrain, so the 81 vertex heights are committed here.
 *
 * WHERE THEY CAME FROM [obs, 2026-12-07]: client_cell.dat record 0x15B3FFFF (CellLandblock.Height) mapped through the portal dat's RegionDesc.LandDefs.LandHeightTable,
 * read with a throwaway console program that references ACE.DatLoader (the same calls as ACE.Content.Tools SurfaceTerrain.Load); nothing else is read from the dat.
 * The cell-split rule and the triangle interpolation below are a port of SurfaceTerrain.SplitsSWtoNE / SurfaceTerrain.GetZ (ACE.Content.Tools/Commands/SurfaceTerrain.cs),
 * and were checked against the tool itself: `surfacecatalog --landblock=0x15B3 --at=131.68,140.6` answers ground Z 20.283 (this module: 20.2833), `--at=60.3,77.7` 18 (18),
 * `--at=170,150` 20.167 (20.1667). The capture's own height at its position is 20.28.
 *
 * INDEX: heights[vx * 9 + vy], vertices 24 m apart, vx across (east), vy up (north), landblock-local metres.
 */

export const ML_LANDBLOCK = 0x15b3;
export const TERRAIN_CELL_M = 24;
export const TERRAIN_BLOCK_M = 192;

export const TERRAIN_15B3_HEIGHTS: readonly number[] = [
  14, 14, 12, 14, 14, 16, 16, 16, 16,  // vx=0
  16, 16, 18, 16, 16, 18, 20, 18, 18,  // vx=1
  18, 16, 18, 18, 16, 18, 20, 20, 18,  // vx=2
  16, 18, 14, 18, 18, 18, 20, 18, 18,  // vx=3
  18, 20, 20, 18, 18, 20, 18, 20, 18,  // vx=4
  20, 20, 20, 20, 20, 18, 20, 20, 20,  // vx=5
  22, 24, 22, 22, 22, 22, 20, 20, 20,  // vx=6
  26, 26, 26, 24, 24, 22, 20, 20, 18,  // vx=7
  30, 30, 28, 26, 22, 22, 22, 20, 20,  // vx=8
];

/**
 * Whether terrain cell (gx, gy), in GLOBAL cell coordinates (landblockX * 8 + cellX), is cut into triangles along its SW-NE diagonal. The client's own hash
 * (LandblockStruct.ConstructPolygons): the arithmetic is 32-bit unsigned for the two magic terms and 64-bit signed for the product, then truncated, so it is done in BigInt here.
 */
export function splitsSWtoNE(gx: number, gy: number): boolean {
  const M = 0xffffffffn;
  const magicA = (BigInt(gx) * 214614067n + 1813693831n) & M;
  const magicB = (BigInt(gx) * 1109124029n) & M;
  const splitDir = (BigInt(gy) * magicA - magicB - 1369149221n) & M;
  return Number(splitDir) * 2.3283064e-10 >= 0.5;
}

const heightAt = (vx: number, vy: number): number => TERRAIN_15B3_HEIGHTS[vx * 9 + vy];

/** Ground height (m) at a landblock-local point of 0x15B3: the plane of the triangle of its 24 m cell that contains it. */
export function groundZ(x: number, y: number): number {
  const cx = Math.min(Math.floor(Math.max(0, Math.min(x, TERRAIN_BLOCK_M)) / TERRAIN_CELL_M), 7);
  const cy = Math.min(Math.floor(Math.max(0, Math.min(y, TERRAIN_BLOCK_M)) / TERRAIN_CELL_M), 7);
  const u = Math.max(0, Math.min(x, TERRAIN_BLOCK_M)) - cx * TERRAIN_CELL_M, v = Math.max(0, Math.min(y, TERRAIN_BLOCK_M)) - cy * TERRAIN_CELL_M;
  const zSW = heightAt(cx, cy), zSE = heightAt(cx + 1, cy), zNW = heightAt(cx, cy + 1), zNE = heightAt(cx + 1, cy + 1);
  const L = TERRAIN_CELL_M;
  if (splitsSWtoNE((ML_LANDBLOCK >> 8) * 8 + cx, (ML_LANDBLOCK & 0xff) * 8 + cy)) {
    if (v <= u) return zSW + (zSE - zSW) * (u / L) + (zNE - zSE) * (v / L);
    return zSW + (zNE - zNW) * (u / L) + (zNW - zSW) * (v / L);
  }
  if (u + v <= L) return zSW + (zSE - zSW) * (u / L) + (zNW - zSW) * (v / L);
  return zNE + (zNW - zNE) * (1 - u / L) + (zSE - zNE) * (1 - v / L);
}

/** The outdoor cell id (0x15B3CCCC) of a landblock-local point: index = floor(x / 24) * 8 + floor(y / 24) + 1, the same rule as crowd-spawn's worldToCell. */
export function outdoorCell(x: number, y: number): number {
  const idx = Math.min(7, Math.floor(x / TERRAIN_CELL_M)) * 8 + Math.min(7, Math.floor(y / TERRAIN_CELL_M)) + 1;
  return ((ML_LANDBLOCK << 16) | idx) >>> 0;
}
