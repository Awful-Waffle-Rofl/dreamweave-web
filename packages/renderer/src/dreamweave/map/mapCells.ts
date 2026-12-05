/**
 * Cell-space conversions the world map's two windows (the Map panel and the pop-out) share. Cell space is
 * mapViewModel's: x east, y SOUTH-down (the picture's rows), 2040 cells a side, one landscape cell = 24 m.
 */
import { TERRAIN_MAP_SIZE, type Cell } from './mapViewModel.ts';

/** Metres per landscape cell. */
export const CELL_METERS = 24;

/**
 * The world position (wx east, wz north, metres from the world's south-west corner) as a view cell, written into
 * `out` (nothing is allocated: main.ts calls it every frame). x = wx / 24, y = 2040 - wz / 24.
 */
export function worldToMapCell(wx: number, wz: number, out: Cell): Cell {
  out.x = wx / CELL_METERS;
  out.y = TERRAIN_MAP_SIZE - wz / CELL_METERS;
  return out;
}

/**
 * The centre of landscape cell (lx east, ly north, as lcoord) in view cells: {x: lx + 0.5, y: 2039.5 - ly}
 * (landscapeMapModel's coordsToPixel of the cell's retail coordinates).
 */
export function houseToMapHouse(lx: number, ly: number): Cell {
  return { x: lx + 0.5, y: TERRAIN_MAP_SIZE - 0.5 - ly };
}
