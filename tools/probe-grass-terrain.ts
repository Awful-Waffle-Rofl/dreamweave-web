/**
 * probe-grass-terrain: print the terrain of landblocks from the client dats, so a grass scene (perf-lab/scenarios/grass-*.json) is placed on cells the dat says are grass.
 *
 *   npx tsx tools/probe-grass-terrain.ts [--dir <directory holding client_portal.dat and client_cell_1.dat>] 0xA9B4 0xA9B3 ...
 *     (the dir defaults to $PERF_DAT_DIR, else ~/ace-dats; one argument per landblock, hex)
 *
 * Reads the dats only (CellLandblock terrain and heights, LandblockInfo buildings, RegionDesc terrain type names). Per landblock it prints the 8 x 8 cell map, north at the top, west at
 * the left (each cell 24 m, landblock-local x east, y north), one character per cell:
 *   a letter   the four corners of the cell are the same terrain type and none is a road (the legend below names the letter; grass types print in CAPITALS)
 *   +          the corners are different terrain types, all of them grass types (a grass-to-grass blend cell)
 *   ~          the corners are different terrain types and at least one is not grass (a blend cell)
 *   #          at least one corner carries road bits (CellLandblock bits 0-1): the road cell
 *   B          a building's origin lies in the cell (LandblockInfo.buildings; the building's own landcell is the outdoor cell under it)
 * then the 9 x 9 ground heights (m; the dat height byte through RegionDesc.landDefs.landHeightTable) and the legend with the cell counts per type.
 *
 *   npx tsx tools/probe-grass-terrain.ts --scan 0xA7B2 0xABB6      one summary line per landblock of the rectangle (corners as hex ids): pure grass cells (a flat-ness figure: the
 *     largest height range over the landblock's 9 x 9 vertices), road cells and buildings, to find a flat wide grass landblock.
 * Exit 0 printed, 2 the dats are missing.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

const GRASS = /grass|lush/i;

function main(): number {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--dir');
  const dir = i >= 0 ? argv[i + 1]! : process.env.PERF_DAT_DIR ?? join(homedir(), 'ace-dats');
  const scan = argv.indexOf('--scan');
  const blocks = argv.filter((a, k) => !a.startsWith('--') && !(i >= 0 && k === i + 1) && !(scan >= 0 && (k === scan + 1 || k === scan + 2))).map((a) => parseInt(a, 16));
  const portalPath = join(dir, 'client_portal.dat'), cellPath = join(dir, 'client_cell_1.dat');
  if (!existsSync(portalPath) || !existsSync(cellPath)) { console.error('probe-grass-terrain: no client_portal.dat / client_cell_1.dat in the dat directory'); return 2; }
  const portal = new DatDatabase(new FileDatBytes(portalPath)), cell = new DatDatabase(new FileDatBytes(cellPath));
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const heightTable = region.landDefs.landHeightTable;
  const names = region.terrainInfo.terrainTypes.map((t) => t.terrainName);
  if (scan >= 0) {
    const a = parseInt(argv[scan + 1]!, 16), b = parseInt(argv[scan + 2]!, 16);
    for (let bx = Math.min(a >> 8, b >> 8); bx <= Math.max(a >> 8, b >> 8); bx++) {
      for (let by = Math.min(a & 255, b & 255); by <= Math.max(a & 255, b & 255); by++) {
        const id = ((bx << 8) | by) >>> 0;
        const raw = cell.getFileData(((id << 16) | 0xffff) >>> 0);
        if (!raw) continue;
        const land = CellLandblock.read(cell.getReader(((id << 16) | 0xffff) >>> 0));
        const g = (vx: number, vy: number): boolean => GRASS.test(names[CellLandblock.getType(land.terrain[vx * 9 + vy]!)] ?? '');
        const road = (vx: number, vy: number): boolean => CellLandblock.getRoad(land.terrain[vx * 9 + vy]!) !== 0;
        let pure = 0, roads = 0;
        for (let cx = 0; cx < 8; cx++) for (let cy = 0; cy < 8; cy++) {
          const c = [[cx, cy], [cx + 1, cy], [cx, cy + 1], [cx + 1, cy + 1]] as const;
          if (c.some(([x, y]) => road(x, y))) roads++; else if (c.every(([x, y]) => g(x, y))) pure++;
        }
        const hs = land.heights.map((h) => heightTable[h]!);
        const infoRaw = cell.getFileData(((id << 16) | 0xfffe) >>> 0);
        const nb = infoRaw ? new LandblockInfo(cell.getReader(((id << 16) | 0xfffe) >>> 0)).buildings.length : 0;
        console.log(`0x${id.toString(16).toUpperCase().padStart(4, '0')} grassCells=${pure} roadCells=${roads} buildings=${nb} heightRange=${Math.min(...hs)}..${Math.max(...hs)}`);
      }
    }
    return 0;
  }
  for (const lb of blocks) {
    const land = CellLandblock.read(cell.getReader(((lb << 16) | 0xffff) >>> 0));
    const bld = cell.getFileData(((lb << 16) | 0xfffe) >>> 0) ? new LandblockInfo(cell.getReader(((lb << 16) | 0xfffe) >>> 0)).buildings.map((b) => b.frame.origin) : [];
    const typeAt = (vx: number, vy: number): number => CellLandblock.getType(land.terrain[vx * 9 + vy]!);
    const roadAt = (vx: number, vy: number): boolean => CellLandblock.getRoad(land.terrain[vx * 9 + vy]!) !== 0;
    const used = new Map<number, { ch: string; n: number }>();
    const letterFor = (t: number): string => {
      let u = used.get(t);
      if (!u) {
        const base = 'abcdefghijklmnopqrstuvwxyz'[used.size % 26]!;
        u = { ch: GRASS.test(names[t] ?? '') ? base.toUpperCase() : base, n: 0 };
        used.set(t, u);
      }
      return u.ch;
    };
    const rows: string[] = [];
    for (let cy = 7; cy >= 0; cy--) {
      let row = '';
      for (let cx = 0; cx < 8; cx++) {
        const corners = [[cx, cy], [cx + 1, cy], [cx, cy + 1], [cx + 1, cy + 1]] as const;
        const hasB = bld.some((o) => Math.floor(o.x / 24) === cx && Math.floor(o.y / 24) === cy);
        if (hasB) { row += 'B'; continue; }
        if (corners.some(([x, y]) => roadAt(x, y))) { row += '#'; continue; }
        const ts = corners.map(([x, y]) => typeAt(x, y));
        if (ts.every((t) => t === ts[0])) { row += letterFor(ts[0]!); used.get(ts[0]!)!.n++; } else row += ts.every((t) => GRASS.test(names[t] ?? '')) ? '+' : '~';
      }
      rows.push(`  y${String(cy * 24).padStart(3)}  ${row}`);
    }
    console.log(`landblock 0x${lb.toString(16).toUpperCase().padStart(4, '0')}  (x 0..192 east, y 0..192 north, cell 24 m)`);
    console.log(rows.join('\n'));
    console.log('        x0 = west edge, each character 24 m');
    console.log('  heights (m), rows north to south, columns west to east:');
    for (let vy = 8; vy >= 0; vy--) console.log('    ' + Array.from({ length: 9 }, (_, vx) => String(heightTable[land.heights[vx * 9 + vy]!]).padStart(4)).join(''));
    console.log('  legend: ' + [...used.entries()].map(([t, u]) => `${u.ch}=${names[t] ?? `type${t}`} (${u.n} cells)`).join(', '));
    console.log('  buildings (landblock-local x y z): ' + (bld.length ? bld.map((o) => `${o.x.toFixed(1)} ${o.y.toFixed(1)} ${o.z.toFixed(1)}`).join(' | ') : 'none'));
  }
  return 0;
}

process.exit(main());
