import { join } from 'node:path'; import { homedir } from 'node:os';
import { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js'; import { FileDatBytes } from '../../packages/dat-parser/src/node/FileDatBytes.js'; import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js'; import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js'; import { makeTerrainSampler } from '../../packages/world-geom/src/index.js';
const p = new DatDatabase(new FileDatBytes(join(homedir(), 'ace-dats/client_portal.dat'))), c = new DatDatabase(new FileDatBytes(join(homedir(), 'ace-dats/client_cell_1.dat')));
const reg = new RegionDesc(new DatReader(p.getFileData(0x13000000)!));
for (const a of process.argv.slice(2)) { const [ns, ew] = a.split(',').map(Number); const x = (ew + 102) * 240, y = (ns + 102) * 240, bx = Math.floor(x / 192), by = Math.floor(y / 192), lx = x - bx * 192, ly = y - by * 192, id = ((bx << 24) | (by << 16) | 0xffff) >>> 0;
  const z = makeTerrainSampler(id, CellLandblock.read(new DatReader(c.getFileData(id)!)), reg).sample(lx, ly)!.z, cell = Math.floor(lx / 24) * 8 + Math.floor(ly / 24) + 1;
  console.log(a, `@teleloc 0x${(((bx << 24) | (by << 16) | cell) >>> 0).toString(16).toUpperCase()} [${lx.toFixed(1)} ${ly.toFixed(1)} ${(z + 1).toFixed(2)}] 1 0 0 0`); }
