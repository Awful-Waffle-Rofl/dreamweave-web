/**
 * dump-setup-steps: a Setup's collision numbers from portal.dat (radius, height, step up / step down, body spheres).
 *   ACJS_DAT_DIR=<dir> npx tsx tools/dump-setup-steps.ts 0x02000001 [...]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';

const dir = process.env.ACJS_DAT_DIR;
if (!dir) { console.error('ACJS_DAT_DIR is not set'); process.exit(2); }
const portal = new DatDatabase(readFileSync(join(dir, 'client_portal.dat')).buffer as ArrayBuffer);
for (const a of process.argv.slice(2)) {
  const id = Number(a) >>> 0;
  const d = portal.getFileData(id);
  if (!d) { console.log(`setup 0x${id.toString(16)} missing`); continue; }
  const s = new SetupModel(new DatReader(d));
  console.log(`SETUP 0x${id.toString(16)} radius=${s.radius} height=${s.height} stepUp=${s.stepUpHeight} stepDown=${s.stepDownHeight} spheres=${JSON.stringify(s.spheres.map((x) => ({ z: x.origin.z, r: x.radius })))}`);
}
