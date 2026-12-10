/**
 * Read-only measurement behind CELL_BELOW_M / CELL_ABOVE_M (dreamweave/perf/particleCull.ts): the z range of every outdoor landblock in
 * the cell DAT. Retail's LScape::landcell_check @ 005050a0 clips each block's cell prism over the block's own [min_zval, max_zval];
 * the port uses a box of CELL_BELOW_M under / CELL_ABOVE_M over the parent, which is only conservative if no block's range exceeds them.
 *
 * Usage: npx tsx tools/probe-block-z-range.ts [dat dir, default ./dat]
 * Prints the largest (max z - min z) over all blocks (and which block), the highest and lowest vertex z, and the distribution tail.
 */
import { readFileSync } from 'node:fs';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';

function open(path: string): DatDatabase {
  const b = readFileSync(path);
  return new DatDatabase(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
}

const dir = process.argv[2] ?? './dat';
const portal = open(`${dir}/client_portal.dat`);
const cell = open(`${dir}/client_cell_1.dat`);
const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
const table = region.landDefs.landHeightTable;
let best = { range: 0, id: 0, min: 0, max: 0 };
let hiZ = -Infinity, loZ = Infinity, blocks = 0;
const ranges: number[] = [];
for (let bx = 0; bx < 256; bx++) {
  for (let by = 0; by < 256; by++) {
    const id = ((bx << 24) | (by << 16) | 0xFFFF) >>> 0;
    const data = cell.getFileData(id);
    if (!data) continue;
    const lb = CellLandblock.read(new DatReader(data));
    let mn = Infinity, mx = -Infinity;
    for (const h of lb.heights) { const z = table[h]; if (z < mn) mn = z; if (z > mx) mx = z; }
    blocks++; ranges.push(mx - mn);
    if (mx > hiZ) hiZ = mx; if (mn < loZ) loZ = mn;
    if (mx - mn > best.range) best = { range: mx - mn, id, min: mn, max: mx };
  }
}
ranges.sort((a, b) => a - b);
const q = (p: number) => ranges[Math.min(ranges.length - 1, Math.floor(p * ranges.length))];
console.log(`blocks ${blocks}; largest range ${best.range.toFixed(1)} m at 0x${best.id.toString(16)} (z ${best.min.toFixed(1)}..${best.max.toFixed(1)}); vertex z ${loZ.toFixed(1)}..${hiZ.toFixed(1)}`);
console.log(`range p50 ${q(0.5).toFixed(1)} p99 ${q(0.99).toFixed(1)} p99.9 ${q(0.999).toFixed(1)} max ${q(1).toFixed(1)}; blocks above 40 m: ${ranges.filter((r) => r > 40).length}, above 60 m: ${ranges.filter((r) => r > 60).length}, above 100 m: ${ranges.filter((r) => r > 100).length}`);
