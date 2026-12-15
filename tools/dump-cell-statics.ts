/**
 * dump-cell-statics: one interior cell's collision inputs from the dats: the cell's own physics polygons (world z range) and every static's Setup parts (physics BSP present,
 * physics polygon count, world bounding box of those polygons), so a missing collision feed or a mis-framed platform shows up as numbers.
 *
 *   ACJS_DAT_DIR=<folder with client_cell_1.dat and client_portal.dat> npx tsx tools/dump-cell-statics.ts 0x00070133
 *
 * Read only. Prints one line per static and a DUMP_CELL_STATICS summary line.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { Environment } from '../packages/dat-parser/src/file-types/Environment.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';

type V = { x: number; y: number; z: number };
type Q = { w: number; x: number; y: number; z: number };
const rot = (q: Q, v: V): V => {
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z), tz = 2 * (q.x * v.y - q.y * v.x);
  return { x: v.x + q.w * tx + (q.y * tz - q.z * ty), y: v.y + q.w * ty + (q.z * tx - q.x * tz), z: v.z + q.w * tz + (q.x * ty - q.y * tx) };
};
const mulQ = (a: Q, b: Q): Q => ({ w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z, x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x, z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w });
const add = (a: V, b: V): V => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const f = (n: number): string => n.toFixed(2);
const hex = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(8, '0');

const args = process.argv.slice(2);
const arg = args[0];
const dir = process.env.ACJS_DAT_DIR;
if (!arg || !dir) { console.error('usage: ACJS_DAT_DIR=<dir> dump-cell-statics.ts <full cell id, e.g. 0x00070133 | near:0x0007:x,y,radius>...'); process.exit(2); }
const cell = new DatDatabase(readFileSync(join(dir, 'client_cell_1.dat')).buffer as ArrayBuffer);
const portal = new DatDatabase(readFileSync(join(dir, 'client_portal.dat')).buffer as ArrayBuffer);
const read = <T>(db: DatDatabase, id: number, make: (r: DatReader) => T): T | null => { const d = db.getFileData(id); return d ? make(new DatReader(d)) : null; };

const ids: number[] = [];
for (const a of args) {
  const m = /^near:(0x[0-9a-f]+):(-?[\d.]+),(-?[\d.]+),([\d.]+)$/i.exec(a);
  if (!m) { ids.push(Number(a) >>> 0); continue; }
  const lb = Number(m[1]), px = Number(m[2]), py = Number(m[3]), rad = Number(m[4]);
  for (let i = 0x100; i < 0xfffe; i++) {
    const id = ((lb << 16) | i) >>> 0;
    if (!cell.hasFile(id)) continue;
    const e = read(cell, id, (r) => new EnvCell(r));
    if (e && Math.hypot(e.position.origin.x - px, e.position.origin.y - py) <= rad) ids.push(id);
  }
}
for (const cellId of ids) {
const ec = read(cell, cellId, (r) => new EnvCell(r));
if (!ec) { console.error(`no env cell ${hex(cellId)}`); process.exit(1); }
const o = ec.position.origin, q = ec.position.orientation;
console.log(`cell ${hex(cellId)} flags=0x${ec.flags.toString(16)} env=${hex(ec.environmentId)} struct=${ec.cellStructure} origin=(${f(o.x)},${f(o.y)},${f(o.z)}) quat=(${q.w.toFixed(3)},${q.x.toFixed(3)},${q.y.toFixed(3)},${q.z.toFixed(3)}) stabs=${ec.staticObjects.length} portals=${ec.cellPortals.length} portalsTo=${ec.cellPortals.map((c) => '0x' + c.otherCellId.toString(16)).join(',')} visible=${ec.visibleCells.length}`);
const env = read(portal, ec.environmentId, (r) => new Environment(r));
const cs = env?.cells.get(ec.cellStructure);
if (cs) {
  let z0 = Infinity, z1 = -Infinity;
  const pts: number[] = [];
  for (const p of cs.physicsPolygons.values()) for (const vi of p.vertexIndices) { const v = cs.vertexArray.vertices.get(vi); if (!v) continue; const w = add(rot(q, v.origin), o); z0 = Math.min(z0, w.z); z1 = Math.max(z1, w.z); pts.push(w.z); }
  const hist = new Map<string, number>();
  for (const z of pts) hist.set(f(z), (hist.get(f(z)) ?? 0) + 1);
  for (const [pk, p] of cs.physicsPolygons) console.log(`  physPoly ${pk} sides=${p.sidesType} verts=${p.vertexIndices.map((vi) => { const v = cs.vertexArray.vertices.get(vi); if (!v) return '?'; const w = add(rot(q, v.origin), o); return `(${f(w.x)},${f(w.y)},${f(w.z)})`; }).join(' ')}`);
  console.log(`cellStruct physicsPolygons=${cs.physicsPolygons.size} polygons=${cs.polygons.size} physicsBSP=${!!cs.physicsBSP} world z range [${f(z0)}, ${f(z1)}] distinct z levels: ${[...hist.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([z, n]) => `${z}x${n}`).slice(0, 24).join(' ')}`);
} else console.log('cellStruct missing');

let withBsp = 0;
ec.staticObjects.forEach((s, i) => {
  const so = s.frame.origin;
  const hb = (s.id >>> 24) & 0xff;
  const parts: number[] = [];
  let setup: SetupModel | null = null;
  if (hb === 0x02) { setup = read(portal, s.id, (r) => new SetupModel(r)); if (setup) parts.push(...setup.parts); } else if (hb === 0x01) parts.push(s.id);
  const placement = setup ? (setup.placementFrames.get(0x65) ?? setup.placementFrames.get(0)) : undefined;
  const bits: string[] = [];
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, any = false;
  parts.forEach((pid, gi) => {
    const g = read(portal, pid, (r) => new GfxObj(r));
    if (!g) { bits.push(`${hex(pid)}:MISSING`); return; }
    const ok = !!g.physicsBSP && g.physicsPolygons.size > 0;
    bits.push(`${hex(pid)}:bsp=${!!g.physicsBSP}/poly=${g.physicsPolygons.size}`);
    if (!ok) return;
    any = true;
    const fr = placement?.frames[gi];
    for (const p of g.physicsPolygons.values()) for (const vi of p.vertexIndices) {
      const v = g.vertexArray?.vertices.get(vi); if (!v) continue;
      let w = v.origin;
      if (fr) w = add(rot(fr.orientation as Q, w), fr.origin);
      w = add(rot(s.frame.orientation as Q, w), so);
      x0 = Math.min(x0, w.x); x1 = Math.max(x1, w.x); y0 = Math.min(y0, w.y); y1 = Math.max(y1, w.y); z0 = Math.min(z0, w.z); z1 = Math.max(z1, w.z);
    }
  });
  if (any) withBsp++;
  const cyls = (setup?.cylSpheres ?? []).map((c) => `cyl(o=${f(c.origin.x)},${f(c.origin.y)},${f(c.origin.z)} r=${f(c.radius)} h=${f(c.height)})`).join(' ');
  console.log(`static[${i}] ${hex(s.id)} at landblock-local (${f(so.x)},${f(so.y)},${f(so.z)}) parts=${parts.length} cyl=${setup?.cylSpheres.length ?? '-'} ${any ? `world bbox x[${f(x0)},${f(x1)}] y[${f(y0)},${f(y1)}] z[${f(z0)},${f(z1)}]` : 'NO physics BSP part'} ${cyls} ${bits.slice(0, 4).join(' ')}`);
});
console.log(`DUMP_CELL_STATICS cell=${hex(cellId)} statics=${ec.staticObjects.length} withPhysicsBsp=${withBsp}`);

}
