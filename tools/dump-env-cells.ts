/**
 * dump-env-cells: the env cells of one landblock with their origins, flags and static-object counts, and each origin's distance to a point.
 *
 *   ACJS_DAT_DIR=<folder with client_cell_1.dat> npx tsx tools/dump-env-cells.ts 0x0007 [x y]
 *
 * Prints one row per cell (id, flags, SeenOutside, origin x y z, planar distance to (x, y) when given, stab count), sorted by that distance, and the count of cells inside the dungeon
 * stream's load radius (DungeonRenderer.LOAD_RADIUS). Read only: it opens the cell dat and nothing else.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { parseDumpEnvCellsArgs } from './lib/dump-env-cells-args.ts';

const LOAD_RADIUS = 80;

const parsed = parseDumpEnvCellsArgs(process.argv.slice(2));
if (typeof parsed === 'string') { console.error(`${parsed}\nusage: dump-env-cells.ts <landblock, e.g. 0x0007> [x y]`); process.exit(2); }
const { lb, px, py } = parsed;
const dir = process.env.ACJS_DAT_DIR;
if (!dir) { console.error('ACJS_DAT_DIR is not set'); process.exit(2); }

const db = new DatDatabase(readFileSync(join(dir, 'client_cell_1.dat')).buffer as ArrayBuffer);
const portal = existsSync(join(dir, 'client_portal.dat')) ? new DatDatabase(readFileSync(join(dir, 'client_portal.dat')).buffer as ArrayBuffer) : null;
const rows: Array<{ env: number; envInDat: boolean | null; id: number; flags: number; x: number; y: number; z: number; d: number | null; stabs: number }> = [];
for (let i = 0x0100; i < 0xfffe; i++) {
  const id = ((lb << 16) | i) >>> 0;
  if (!db.hasFile(id)) continue;
  const data = db.getFileData(id);
  if (!data) continue;
  const c = new EnvCell(new DatReader(data));
  const o = c.position.origin;
  rows.push({ env: c.environmentId, envInDat: portal ? portal.hasFile(c.environmentId) : null, id, flags: c.flags, x: o.x, y: o.y, z: o.z, d: px === null || py === null ? null : Math.hypot(o.x - px, o.y - py), stabs: c.staticObjects.length });
}
if (rows.length === 0) { console.error(`landblock 0x${lb.toString(16)} holds no env cells in client_cell_1.dat`); process.exit(1); }
rows.sort((a, b) => (a.d ?? a.id) - (b.d ?? b.id));
for (const r of rows) {
  console.log(`0x${r.id.toString(16).padStart(8, '0')} flags=0x${r.flags.toString(16)} env=0x${r.env.toString(16)} envInDat=${String(r.envInDat)} seenOutside=${(r.flags & 1) !== 0} origin=(${r.x.toFixed(1)}, ${r.y.toFixed(1)}, ${r.z.toFixed(1)}) ${r.d === null ? '' : `dist=${r.d.toFixed(1)} `}stabs=${r.stabs}`);
}
const near = rows.filter((r) => r.d !== null && r.d <= LOAD_RADIUS).length;
console.log(`DUMP_ENV_CELLS lb=0x${lb.toString(16)} cells=${rows.length}${px === null ? '' : ` withinLoadRadius(${LOAD_RADIUS})=${near}`}`);
