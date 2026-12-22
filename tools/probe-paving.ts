/**
 * probe-paving: which static objects of a landblock lay a near-horizontal surface on the ground (paving, plazas, street slabs, platforms), and what terrain lies under them. Reads the client dats only.
 *
 *   npx tsx tools/probe-paving.ts [--dir <directory holding client_portal.dat and client_cell_1.dat>] [--min-area 2] 0xA9B4 0xA8B4 ...
 *     (the dir defaults to $PERF_DAT_DIR, else ~/ace-dats; one argument per landblock, hex)
 *
 * For each LandblockInfo static (`objects`) and building (`buildings`) it resolves the model (a Setup 0x02xxxxxx: every part GfxObj at the setup's default placement frame and scale; or a GfxObj 0x01xxxxxx),
 * moves every drawn polygon (fan-triangulated) into landblock-local metres, and keeps the polygons that face UP (normal z > 0.9 after the transforms) and lie close to the terrain under them
 * (-0.25 m .. +0.6 m above the terrain height at the polygon's centroid, the bilinear of the block's 9 x 9 heights). Per object it prints the near-ground horizontal area, its bounding box, the number of such
 * polygons and the terrain cells (4 corners: terrain type names, road bits) under that surface with the share of the area over each. An object under --min-area (default 2 m2) is left out.
 * The question it answers: is there a drawn flat surface standing on cells whose terrain is grass (the passive grass places blades by TERRAIN, which a static object's surface does not change)?
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';

type V3 = [number, number, number];
interface Fr { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } }

const rot = (q: Fr['orientation'], v: V3): V3 => { // v rotated by the unit quaternion q
  const { w, x, y, z } = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
};
const put = (f: Fr, v: V3): V3 => { const r = rot(f.orientation, v); return [r[0] + f.origin.x, r[1] + f.origin.y, r[2] + f.origin.z]; };

function main(): number {
  const argv = process.argv.slice(2);
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1]! : d; };
  const dir = flag('dir', process.env.PERF_DAT_DIR ?? join(homedir(), 'ace-dats'));
  const minArea = Number(flag('min-area', '2'));
  const portalPath = join(dir, 'client_portal.dat'), cellPath = join(dir, 'client_cell_1.dat');
  if (!existsSync(portalPath) || !existsSync(cellPath)) { console.error('probe-paving: no client_portal.dat / client_cell_1.dat in the dat directory'); return 2; }
  const portal = new DatDatabase(new FileDatBytes(portalPath)), cell = new DatDatabase(new FileDatBytes(cellPath));
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const hT = region.landDefs.landHeightTable;
  const names = region.terrainInfo.terrainTypes.map((t) => t.terrainName);
  const blocks = argv.filter((a, i) => /^0x[0-9a-f]+$/i.test(a) && argv[i - 1] !== '--dir' && argv[i - 1] !== '--min-area').map((a) => parseInt(a, 16));
  const gfxCache = new Map<number, GfxObj | null>();
  const gfx = (id: number): GfxObj | null => {
    if (!gfxCache.has(id)) { const r = portal.getFileData(id) ? portal.getReader(id) : null; gfxCache.set(id, r ? new GfxObj(r) : null); }
    return gfxCache.get(id)!;
  };
  for (const lb of blocks) {
    const land = CellLandblock.read(cell.getReader(((lb << 16) | 0xffff) >>> 0));
    const hAt = (vx: number, vy: number): number => hT[land.heights[Math.min(8, Math.max(0, vx)) * 9 + Math.min(8, Math.max(0, vy))]!]!;
    const ground = (x: number, y: number): number => {
      const fx = Math.min(7.999, Math.max(0, x / 24)), fy = Math.min(7.999, Math.max(0, y / 24)), cx = Math.floor(fx), cy = Math.floor(fy), ax = fx - cx, ay = fy - cy;
      return (hAt(cx, cy) * (1 - ax) + hAt(cx + 1, cy) * ax) * (1 - ay) + (hAt(cx, cy + 1) * (1 - ax) + hAt(cx + 1, cy + 1) * ax) * ay;
    };
    const typeAt = (vx: number, vy: number): string => `${names[CellLandblock.getType(land.terrain[vx * 9 + vy]!)] ?? '?'}`;
    const roadAt = (vx: number, vy: number): number => CellLandblock.getRoad(land.terrain[vx * 9 + vy]!);
    const infoId = ((lb << 16) | 0xfffe) >>> 0;
    if (!cell.getFileData(infoId)) { console.log(`0x${lb.toString(16).toUpperCase()}: no LandblockInfo`); continue; }
    const info = new LandblockInfo(cell.getReader(infoId));
    const things: Array<{ kind: string; id: number; frame: Fr }> = [...info.objects.map((o) => ({ kind: 'static', id: o.id, frame: o.frame as Fr })), ...info.buildings.map((b) => ({ kind: 'building', id: b.modelId, frame: b.frame as Fr }))];
    console.log(`landblock 0x${lb.toString(16).toUpperCase().padStart(4, '0')}: ${info.objects.length} statics, ${info.buildings.length} buildings (min area ${minArea} m2)`);
    const rows: string[] = [];
    for (const t of things) {
      const parts: Array<{ g: GfxObj; f: Fr; s: V3 }> = [];
      if ((t.id >>> 24) === 0x01) { const g = gfx(t.id); if (g) parts.push({ g, f: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, s: [1, 1, 1] }); }
      else if ((t.id >>> 24) === 0x02 && portal.getFileData(t.id)) {
        const su = new SetupModel(portal.getReader(t.id));
        const place = su.placementFrames.get(0x65) ?? [...su.placementFrames.values()][0];
        su.parts.forEach((pid, i) => {
          const g = gfx(pid), pf = (place as unknown as { frames?: Fr[] } | undefined)?.frames?.[i];
          if (g) parts.push({ g, f: pf ?? { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, s: [su.defaultScale[i]?.x ?? 1, su.defaultScale[i]?.y ?? 1, su.defaultScale[i]?.z ?? 1] });
        });
      }
      let area = 0, n = 0, dzSum = 0;
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      const overCell = new Map<string, number>();
      for (const p of parts) {
        const va = p.g.vertexArray?.vertices;
        if (!va) continue;
        for (const poly of p.g.polygons) {
          if (poly.numPts < 3) continue;
          const w: V3[] = poly.vertexIndices.map((vi) => { const v = va.get(vi); if (!v) return [NaN, NaN, NaN] as V3; return put(t.frame, put(p.f, [v.origin.x * p.s[0], v.origin.y * p.s[1], v.origin.z * p.s[2]])); });
          if (w.some((q) => Number.isNaN(q[0]))) continue;
          for (let k = 1; k + 1 < w.length; k++) {
            const a = w[0]!, b = w[k]!, c = w[k + 1]!;
            const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, len = Math.hypot(nx, ny, nz);
            if (len < 1e-9 || Math.abs(nz) / len < 0.9) continue; // not horizontal (either facing: a double-sided slab's top is the one that counts, an upward polygon or a downward one at ground height both cover it)
            const cxm = (a[0] + b[0] + c[0]) / 3, cym = (a[1] + b[1] + c[1]) / 3, czm = (a[2] + b[2] + c[2]) / 3;
            if (cxm < 0 || cxm >= 192 || cym < 0 || cym >= 192) continue;
            const dz = czm - ground(cxm, cym);
            if (dz < -0.25 || dz > 0.6) continue;
            const ar = len / 2;
            area += ar; n++; dzSum += dz * ar;
            x0 = Math.min(x0, a[0], b[0], c[0]); x1 = Math.max(x1, a[0], b[0], c[0]); y0 = Math.min(y0, a[1], b[1], c[1]); y1 = Math.max(y1, a[1], b[1], c[1]);
            const cx = Math.floor(cxm / 24), cy = Math.floor(cym / 24);
            const key = `cell(${cx},${cy}) ${[[cx, cy], [cx + 1, cy], [cx, cy + 1], [cx + 1, cy + 1]].map(([px, py]) => typeAt(px!, py!)).join('/')} road${[[cx, cy], [cx + 1, cy], [cx, cy + 1], [cx + 1, cy + 1]].map(([px, py]) => roadAt(px!, py!)).join('')}`;
            overCell.set(key, (overCell.get(key) ?? 0) + ar);
          }
        }
      }
      if (area < minArea) continue;
      const cells = [...overCell.entries()].sort((p, q) => q[1] - p[1]).slice(0, 6).map(([k, v]) => `${k} ${v.toFixed(0)}m2`).join(' | ');
      rows.push(`  ${t.kind} 0x${t.id.toString(16)} at (${t.frame.origin.x.toFixed(1)}, ${t.frame.origin.y.toFixed(1)}, ${t.frame.origin.z.toFixed(1)}): ${area.toFixed(0)} m2 in ${n} tris, bbox x ${x0.toFixed(0)}..${x1.toFixed(0)} y ${y0.toFixed(0)}..${y1.toFixed(0)}, mean dz ${(dzSum / area).toFixed(2)} m; ${cells}`);
    }
    rows.sort((p, q) => Number(/: (\d+) m2/.exec(q)![1]) - Number(/: (\d+) m2/.exec(p)![1]));
    console.log(rows.length ? rows.join('\n') : '  (none)');
  }
  return 0;
}

process.exit(main());
