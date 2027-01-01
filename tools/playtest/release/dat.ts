/** Release check: the few things read from the client's dats in Node (the level chart, and which landblocks are dungeons). */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../../../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../../../packages/dat-parser/src/DatReader.ts';
import { CellLandblock } from '../../../packages/dat-parser/src/file-types/CellLandblock.ts';
import { LandblockInfo } from '../../../packages/dat-parser/src/file-types/LandblockInfo.ts';
import { XpTable } from '../../../packages/dat-parser/src/file-types/XpTable.ts';
import { FileDatBytes } from '../../../packages/dat-parser/src/node/FileDatBytes.ts';

const open = new Map<string, DatDatabase>();

function dat(file: string): DatDatabase {
  let db = open.get(file);
  if (!db) {
    const dir = [process.env.AC_DW_FILES_DIR, process.env.ACE_DAT_PATH, join(homedir(), 'ace-dats')].find((d): d is string => !!d && existsSync(join(d, file)));
    if (!dir) throw new Error(`no ${file} (AC_DW_FILES_DIR, ACE_DAT_PATH or ~/ace-dats)`);
    open.set(file, (db = new DatDatabase(new FileDatBytes(join(dir, file)))));
  }
  return db;
}

/** Total experience of levels 1-275, from portal.dat's XpTable. */
export async function xpForLevel(level: number): Promise<bigint> {
  const bytes = dat('client_portal.dat').getFileData(0x0e000018);
  if (!bytes) throw new Error('portal.dat holds no XpTable');
  const xp = new XpTable(new DatReader(bytes)).characterLevelXpList[level];
  if (xp === undefined) throw new Error(`the level chart has no level ${level}`);
  return xp;
}

/** ACE Pins/PinPlaceRule.HasDungeonShape: every terrain height 0, at least one EnvCell and no building. A property of the landblock, not of a cell. */
export function isDungeonLandblock(landblock: number): boolean {
  const cell = dat('client_cell_1.dat');
  const id = (landblock << 16) >>> 0;
  const ground = cell.getFileData((id | 0xffff) >>> 0);
  const info = cell.getFileData((id | 0xfffe) >>> 0);
  if (!ground || !info) return false;
  if (CellLandblock.read(new DatReader(ground)).heights.some((h) => h !== 0)) return false;
  const facts = new LandblockInfo(new DatReader(info));
  return facts.numCells > 0 && facts.buildings.length === 0;
}
