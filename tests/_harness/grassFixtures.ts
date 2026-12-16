/** Synthetic terrain for the grass field tests: a block built from per-vertex functions, and a fake GrassTerrainSource. */
import type { GrassBlockTerrain, GrassTerrainSource } from '../../packages/acgl2/src/grass/contract.js';

/** A block whose vertex (col, row) has height index `h(col, row)` and terrain byte `t(col, row)` (index col * 9 + row). */
export function block(h: (c: number, r: number) => number, t: (c: number, r: number) => number, table?: Float32Array): GrassBlockTerrain {
  const heights: number[] = [], terrain: number[] = [];
  for (let c = 0; c < 9; c++) for (let r = 0; r < 9; r++) { heights[c * 9 + r] = h(c, r); terrain[c * 9 + r] = t(c, r); }
  return { heights, terrain, landHeightTable: table };
}

export class FakeSrc implements GrassTerrainSource {
  blocks = new Map<number, GrassBlockTerrain>();
  buildings = new Set<number>();
  gen = 1;
  grassTerrain(bx: number, by: number): GrassBlockTerrain | null { return this.blocks.get(bx << 8 | by) ?? null; }
  grassBuildingCell(bx: number, by: number, cx: number, cy: number): boolean { return this.buildings.has((bx << 16) | (by << 8) | (cx * 8 + cy)); }
  grassGeneration(): number { return this.gen; }
  put(bx: number, by: number, b: GrassBlockTerrain): void { this.blocks.set(bx << 8 | by, b); this.gen++; }
  drop(bx: number, by: number): void { this.blocks.delete(bx << 8 | by); this.gen++; }
}

