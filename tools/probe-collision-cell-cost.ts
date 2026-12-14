/**
 * probe-collision-cell-cost - what the collision parts of a streamed interior cell cost next to the three cell mesh the streamer builds first
 * (acgl2 C8a review F4: the cell geometry is built twice). Times, per cell, EnvCellRenderer.createCellMesh and then createCellCollisionParts, over
 * every interior cell of Holtburg A9B4 and of the Facility Hub dungeon (8A02), from the client dats.
 *
 *   ACJS_DAT_DIR=<dir with client_portal.dat> npx tsx tools/probe-collision-cell-cost.ts
 */
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.ts';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.ts';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.ts';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.ts';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.ts';
import { LandblockInfo, DatReader } from '@ac/dat-parser';

const dir = process.env.ACJS_DAT_DIR ?? '';
const portalDb = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat'))), cellDb = new DatDatabase(new FileDatBytes(join(dir, 'client_cell_1.dat')));

function run(name: string, prefix: number, statics: boolean): void {
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const d = cellDb.getFileData((prefix | 0xfffe) >>> 0);
  const info = d ? new LandblockInfo(new DatReader(d)) : null;
  const n = info ? info.numCells : 0;
  let meshMs = 0, partsMs = 0, cells = 0, partCount = 0, same = 0;
  const per: Array<[number, number]> = [];
  for (let i = 0x100; i < 0x100 + n; i++) {
    const id = (prefix | i) >>> 0;
    const t0 = performance.now();
    const m = env.createCellMesh(id);
    const t1 = performance.now();
    const c = env.createCellCollisionParts(id, statics);
    const t2 = performance.now();
    if (!m) continue;
    // The part built from the mesh's own geometry data must be the part a fresh build gives (createCellCollisionParts took the data above, so this one is fresh).
    const fresh = env.createCellCollisionParts(id, statics);
    const g = c?.geometry, h = fresh?.geometry;
    if ((!g && !h) || (g && h && g.indices!.length === h.indices!.length && g.positions.length === h.positions.length && Array.from(g.indices!).every((v: number, k: number) => v === h.indices![k]) && Array.from(g.positions).every((v, k) => v === h.positions[k]))) same++;
    cells++; meshMs += t1 - t0; partsMs += t2 - t1; partCount += (c?.statics.length ?? 0) + (c?.geometry ? 1 : 0);
    per.push([t1 - t0, t2 - t1]);
  }
  per.sort((a, b) => a[1] - b[1]);
  const p = (q: number): number => per.length ? per[Math.min(per.length - 1, Math.floor(per.length * q))][1] : 0;
  console.log(`${name}: ${cells} cells, createCellMesh ${(meshMs / cells).toFixed(3)} ms/cell, createCellCollisionParts ${(partsMs / cells).toFixed(3)} ms/cell (p50 ${p(0.5).toFixed(3)}, p95 ${p(0.95).toFixed(3)}, max ${p(1).toFixed(3)}), ${partCount} parts; geometry from the mesh's data equals a fresh build on ${same}/${cells} cells`);
}

run('holtburg-a9b4 (statics on)', ((0xa9 << 24) | (0xb4 << 16)) >>> 0, true);
run('facility-hub-8a02 (geometry only)', 0x8a020000, false);
