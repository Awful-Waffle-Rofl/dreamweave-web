/**
 * check-perf-terrain: compare every landblock table of tools/lib/perf-terrain.ts with the client dats, vertex by vertex.
 *
 *   npx tsx tools/check-perf-terrain.ts [--dir <directory holding client_portal.dat and client_cell_1.dat>]     (default: $PERF_DAT_DIR, else ~/ace-dats)
 *
 * The generator (tools/gen-realm-scenes.ts), its tests and `--check` run on machines without the dats, so the heights stay committed; this is the check that they are the retail ones.
 * It reads the dats only (CellLandblock.heights mapped through RegionDesc.landDefs.landHeightTable, the same two tables the client uses). Run it after adding a landblock to perf-terrain.ts.
 * Exit 0 every table matches, 1 a mismatch (the vertex is printed), 2 the dats are missing.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { TERRAIN_HEIGHTS } from './lib/perf-terrain.ts';

export interface TerrainMismatch { landblock: number; vertex: number; table: number; dat: number }

/** Every vertex of `tables` whose height differs from `datHeights(landblock)` by more than `tol` metres. */
export function terrainMismatches(tables: Readonly<Record<number, readonly number[]>>, datHeights: (landblock: number) => readonly number[], tol = 1e-6): TerrainMismatch[] {
  const out: TerrainMismatch[] = [];
  for (const [key, table] of Object.entries(tables)) {
    const landblock = Number(key);
    const dat = datHeights(landblock);
    for (let vertex = 0; vertex < 81; vertex++) if (!(Math.abs((dat[vertex] ?? NaN) - table[vertex]!) <= tol)) out.push({ landblock, vertex, table: table[vertex]!, dat: dat[vertex] ?? NaN });
  }
  return out;
}

function main(): number {
  const i = process.argv.indexOf('--dir');
  const dir = i >= 0 ? process.argv[i + 1]! : process.env.PERF_DAT_DIR ?? join(homedir(), 'ace-dats');
  const portalPath = join(dir, 'client_portal.dat'), cellPath = join(dir, 'client_cell_1.dat');
  if (!existsSync(portalPath) || !existsSync(cellPath)) { console.error(`check-perf-terrain: no client_portal.dat / client_cell_1.dat in ${dir}`); return 2; }
  const portal = new DatDatabase(new FileDatBytes(portalPath)), cell = new DatDatabase(new FileDatBytes(cellPath));
  const heightTable = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)).landDefs.landHeightTable;
  const bad = terrainMismatches(TERRAIN_HEIGHTS, (lb) => CellLandblock.read(cell.getReader(((lb << 16) | 0xffff) >>> 0)).heights.map((b) => heightTable[b]!));
  for (const m of bad.slice(0, 20)) console.error(`[check-perf-terrain] 0x${m.landblock.toString(16).toUpperCase()} vertex ${m.vertex}: table ${m.table}, dat ${m.dat}`);
  console.log(bad.length ? `[check-perf-terrain] ${bad.length} vertex mismatch(es)` : `[check-perf-terrain] ${Object.keys(TERRAIN_HEIGHTS).length} landblock table(s) match the dats vertex for vertex`);
  return bad.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
