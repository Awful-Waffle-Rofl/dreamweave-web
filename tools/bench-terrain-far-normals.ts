/**
 * Block build time with and without far shading (`buildTerrainGeometry`'s `fullResNormals`, docs/acgl2-dropped-enhanced.md section 10): the cost of lighting a reduced terrain block from
 * the full-resolution normals. Synthetic rolling heights (a deterministic sum of sines, 400 distinct blocks), every reduced level (side 4, 2, 1) and the full-resolution block as a
 * control, off and on INTERLEAVED per block so a drifting machine hits both alike. Prints the median and p95 per build in microseconds.
 *
 *   npx tsx tools/bench-terrain-far-normals.ts
 */
import { buildTerrainGeometry } from '../packages/acgl2/src/world/Terrain.js';
import { farLodBlock, type BlockLod, type LayerTexMerge } from '../packages/world-geom/src/index.js';

const MERGE: LayerTexMerge = {
  terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05001401, texTiling: 1 } }] as LayerTexMerge['terrainDesc'],
  cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [],
};
const BLOCKS = 400;
const blocks = Array.from({ length: BLOCKS }, (_, b) => {
  const heights = new Array<number>(81);
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) heights[x * 9 + y] = Math.round(40 + 30 * Math.sin((x + b) * 0.9) * Math.cos((y + b * 0.37) * 0.7) + 10 * Math.sin((x * y + b) * 0.3));
  return { landblockId: ((0xa9 + (b % 20)) << 24 | (0xb4 + Math.floor(b / 20)) << 16 | 0xffff) >>> 0, heights, terrain: new Array<number>(81).fill(1) };
});
// The retail far-LOD bands by viewer offset: take the first offset that gives each reduced side count (4, 2, 1).
const bySide = (side: number): BlockLod => { for (let d = 0; d < 20; d++) { const l = farLodBlock('retail', d, d); if (l.sideCells === side) return l; } throw new Error(`no retail offset gives side ${side}`); };
const levels: Array<[string, BlockLod]> = [['side 4', bySide(4)], ['side 2', bySide(2)], ['side 1', bySide(1)], ['side 8 (control)', { sideCells: 8, dir: 0 as BlockLod['dir'] }]];
const pct = (a: number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

for (let w = 0; w < 3; w++) for (const b of blocks) for (const [, lod] of levels) { buildTerrainGeometry(b, lod, MERGE, false); buildTerrainGeometry(b, lod, MERGE, true); } // warm up the JIT
for (const [name, lod] of levels) {
  const off: number[] = [], on: number[] = [];
  for (const b of blocks) {
    let t = performance.now(); buildTerrainGeometry(b, lod, MERGE, false); off.push((performance.now() - t) * 1000);
    t = performance.now(); buildTerrainGeometry(b, lod, MERGE, true); on.push((performance.now() - t) * 1000);
  }
  console.log(`${name.padEnd(17)} (side ${lod.sideCells}) off median ${pct(off, 0.5).toFixed(1)} us p95 ${pct(off, 0.95).toFixed(1)} | on median ${pct(on, 0.5).toFixed(1)} us p95 ${pct(on, 0.95).toFixed(1)}`);
}
