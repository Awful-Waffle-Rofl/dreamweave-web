/** Release check: the experience a level needs, read from portal.dat's XpTable (levels 1-275). */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../../../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../../../packages/dat-parser/src/DatReader.ts';
import { XpTable } from '../../../packages/dat-parser/src/file-types/XpTable.ts';
import { FileDatBytes } from '../../../packages/dat-parser/src/node/FileDatBytes.ts';

export async function xpForLevel(level: number): Promise<bigint> {
  const dir = [process.env.AC_DW_FILES_DIR, process.env.ACE_DAT_PATH, join(homedir(), 'ace-dats')].find((d): d is string => !!d && existsSync(join(d, 'client_portal.dat')));
  if (!dir) throw new Error('no client_portal.dat (AC_DW_FILES_DIR, ACE_DAT_PATH or ~/ace-dats) to read the level chart from');
  const bytes = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat'))).getFileData(0x0e000018);
  if (!bytes) throw new Error('portal.dat holds no XpTable');
  const xp = new XpTable(new DatReader(bytes)).characterLevelXpList[level];
  if (xp === undefined) throw new Error(`the level chart has no level ${level}`);
  return xp;
}
