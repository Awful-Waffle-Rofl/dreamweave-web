import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { LandblockInfo } from '../../packages/dat-parser/src/file-types/LandblockInfo.js';
import { Scene } from '../../packages/dat-parser/src/file-types/Scene.js';
import { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import { GfxObj } from '../../packages/dat-parser/src/file-types/GfxObj.js';
import { generateScenery, makeTerrainSampler, buildingCellMask, getPartPlacements } from '../../packages/world-geom/src/index.js';
const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
const portal = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
const cell = new DatDatabase(new FileDatBytes(join(dir, 'client_cell_1.dat')));
const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
const scenes = new Map<number, Scene | null>();
const loadScene = (id: number) => { let s = scenes.get(id); if (s === undefined) { const d = portal.getFileData(id); s = d ? Scene.read(new DatReader(d)) : null; scenes.set(id, s); } return s; };
const bounds = new Map<number, { h: number; r: number; tris: number; parts: number }>();
const boundOf = (id: number) => {
  let b = bounds.get(id); if (b) return b;
  let lo = Infinity, hi = -Infinity, r = 0, tris = 0, parts = 0;
  const gfxBound = (g: GfxObj, ox: number, oy: number, oz: number) => { parts++; for (const v of g.vertexArray!.vertices.values()) { const z = v.origin.z + oz; lo = Math.min(lo, z); hi = Math.max(hi, z); r = Math.max(r, Math.hypot(v.origin.x + ox, v.origin.y + oy)); } for (const p of g.polygonMap.values()) tris += p.vertexIndices.length - 2; };
  if ((id >>> 24) === 1) { const d = portal.getFileData(id); if (d) gfxBound(new GfxObj(new DatReader(d)), 0, 0, 0); }
  else { const d = portal.getFileData(id); if (d) for (const p of getPartPlacements(new SetupModel(new DatReader(d)))) { const gd = portal.getFileData(p.gfxObjId); const o = (p as any).frame?.origin ?? (p as any).origin ?? { x: 0, y: 0, z: 0 }; if (gd) try { gfxBound(new GfxObj(new DatReader(gd)), o.x, o.y, o.z); } catch {} } }
  b = { h: hi - lo, r, tris, parts }; bounds.set(id, b); return b;
};
for (const [name, bx, by] of [['Holtburg', 0xa9, 0xb4], ['Shoushi', 0xda, 0x55], ['Yaraq', 0x7d, 0x64], ['Glenden', 0xa0, 0xa4], ['Eastham', 0xce, 0x95]] as const) {
  const R = Number(process.argv[2] ?? 15);
  let n = 0, blocks = 0, t = 0; const by2 = new Map<number, number>(); let statics = 0, buildings = 0;
  const hist = [0, 0, 0, 0, 0, 0]; let maxB = 0;
  const t0 = performance.now(); let tri = 0;
  for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) {
    const id = (((bx + dx) << 24) | ((by + dy) << 16) | 0xffff) >>> 0; const d = cell.getFileData(id); if (!d) continue; blocks++;
    const lb = CellLandblock.read(new DatReader(d)); let ex = new Set<number>();
    if (lb.hasObjects) { const ld = cell.getFileData(((id & 0xffff0000) | 0xfffe) >>> 0); if (ld) { const li = new LandblockInfo(new DatReader(ld)); ex = buildingCellMask(li.buildings); statics += li.objects.length; buildings += li.buildings.length; } }
    const s = performance.now();
    const pl = generateScenery(id, lb, region, loadScene, makeTerrainSampler(id, lb, region), { excludeCells: ex });
    t += performance.now() - s;
    let nb = 0;
    for (const p of pl) { const b = boundOf(p.objId); const h = b.h * p.scale; hist[h < 1 ? 0 : h < 2 ? 1 : h < 4 ? 2 : h < 8 ? 3 : h < 16 ? 4 : 5]++; if (h >= 4) { n++; nb++; tri += b.tris; by2.set(p.objId, (by2.get(p.objId) ?? 0) + 1); } }
    maxB = Math.max(maxB, nb);
  }
  console.log(`${name}: blocks ${blocks}, gen ${t.toFixed(0)} ms (${(t / blocks).toFixed(3)} ms/block), heights <1,<2,<4,<8,<16,16+: ${hist.join(' ')}; >=4m: ${n} (max/block ${maxB}), models ${by2.size}, full tris ${(tri / 1e6).toFixed(2)}M, statics ${statics}, buildings ${buildings}`);
  console.log('   ' + [...by2].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, c]) => { const b = bounds.get(id)!; return `${id.toString(16)}x${c} h${b.h.toFixed(1)} r${b.r.toFixed(1)} t${b.tris}`; }).join(' | '));
}
