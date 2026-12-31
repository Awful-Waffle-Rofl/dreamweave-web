/** Spike: terrain types and the flow field around a spot. Args: blockX blockY radius loadRadius */
import { join } from 'node:path'; import { homedir } from 'node:os';
import { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js'; import { FileDatBytes } from '../../packages/dat-parser/src/node/FileDatBytes.js';
import { WaterField } from '../../packages/acgl2/src/water/WaterField.ts';
import { fieldSize } from '../../packages/acgl2/src/water/contract.ts';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
const [cx, cy, R, L] = process.argv.slice(2).map(Number);
const cell = new DatDatabase(new FileDatBytes(join(process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats'), 'client_cell_1.dat'))), f = new WaterField(fieldSize(L));
const T = new Map<number, ArrayLike<number>>();
const id = (x: number, y: number): number => ((x << 24) | (y << 16) | 0xffff) >>> 0;
for (let x = cx - L; x <= cx + L; x++) for (let y = cy - L; y <= cy + L; y++) {
  const d = cell.getFileData(id(x, y)); if (!d) continue;
  const lb = CellLandblock.read(new DatReader(d)) as unknown as { terrain: ArrayLike<number> };
  T.set(id(x, y), lb.terrain); (f as unknown as { addBlock(i: number, t: ArrayLike<number>): void }).addBlock(id(x, y), lb.terrain);
}
let n = 0; while (!f.idle && n++ < 2e6) f.step();
const count: Record<number, number> = {};
const arrow = ['>', '/', '^', '\\', '<', ',', 'v', '`'];
console.log(`blocks ${T.size}, field ${f.n}, steps ${n}; rows north to south, one character a vertex: r = running (type 16) still, arrow = running with flow, 7 8 9 A = still types 17-20, . = land`);
for (let vz = (cy + R + 1) * 8; vz >= (cy - R) * 8; vz--) {
  let s = '';
  for (let vx = (cx - R) * 8; vx <= (cx + R + 1) * 8; vx++) {
    const bx = vx >> 3, by = vz >> 3, t = T.get(id(bx, by)); const ty = t ? (t[(vx & 7) * 9 + (vz & 7)] >> 2) & 31 : -1;
    if (ty >= 16 && ty <= 20) count[ty] = (count[ty] ?? 0) + 1;
    if ((vx & 7) === 0) s += '|';
    if (ty === 16) { const q = f.flowAt(vx, vz); s += q.speed === 0 ? 'r' : arrow[((Math.round(Math.atan2(q.z, q.x) / (Math.PI / 4)) % 8) + 8) % 8]; }
    else s += ty === -1 ? '?' : ty >= 17 && ty <= 20 ? '789A'[ty - 17] : '.';
  }
  console.log(`${(vz & 7) === 0 ? (vz >> 3).toString(16) : '  '} ${s}`);
}
console.log(JSON.stringify(count));
