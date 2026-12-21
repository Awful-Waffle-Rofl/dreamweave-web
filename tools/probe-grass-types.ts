/**
 * probe-grass-types: the terrain type table the grass uses, from the client dats, and the blend cells where grass is drawn over a non-grass texture.
 *
 *   npx tsx tools/probe-grass-types.ts [--dir <directory holding client_portal.dat and client_cell_1.dat>] [--scan 0xA8B3 0xAAB5]
 *     (the dir defaults to $PERF_DAT_DIR, else ~/ace-dats)
 *
 * Prints, per terrain type id of the region's TerrainDesc: the name, the terrain texture id, and the grass density GRASS_DENSITY_BY_TYPE gives it. With --scan it walks the landblocks of
 * the rectangle and lists every landcell that is a BLEND cell (its four corners are not one terrain type), by corner types (SW, SE, NE, NW), the cell's base type and overlays
 * (the planner's own output: `planCellLayers`, the layers the `land` shader draws) and the share of the cell's area the OLD placement would have drawn grass over where the land shader
 * draws a non-grass texture (`mix` of the corner densities versus the blended weight).
 *   --cell 0xA9B4 <cellX> <cellY>   one landcell: corner types, the layers the land shader composites (planCellLayers: base, overlays with the alpha map and rotation), the corner heights and the
 *                                   old placement's density at the cell centre (bilinear of the corners). Exit 0, 2 the dats are missing.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { GRASS_DENSITY_BY_TYPE } from '../packages/acgl2/src/grass/contract.js';
import { LandblockMesh, planCellLayers } from '../packages/world-geom/src/index.js';

function main(): number {
  const argv = process.argv.slice(2);
  const di = argv.indexOf('--dir');
  const dir = di >= 0 ? argv[di + 1]! : process.env.PERF_DAT_DIR ?? join(homedir(), 'ace-dats');
  const si = argv.indexOf('--scan');
  const portalPath = join(dir, 'client_portal.dat'), cellPath = join(dir, 'client_cell_1.dat');
  if (!existsSync(portalPath) || !existsSync(cellPath)) { console.error('probe-grass-types: no client_portal.dat / client_cell_1.dat in the dat directory'); return 2; }
  const portal = new DatDatabase(new FileDatBytes(portalPath)), cell = new DatDatabase(new FileDatBytes(cellPath));
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const names = region.terrainInfo.terrainTypes.map((t) => t.terrainName);
  const tm = region.terrainInfo.landSurfaces.texMerge!;
  const texOf = new Map<number, number>();
  for (const d of tm.terrainDesc) if (!texOf.has(d.terrainType)) texOf.set(d.terrainType, d.terrainTex.texGID);
  console.log('id  name                      texture      grassDensity');
  names.forEach((n, i) => console.log(`${String(i).padStart(2)}  ${n.padEnd(24)}  ${texOf.has(i) ? '0x' + texOf.get(i)!.toString(16).padStart(8, '0') : '(none)   '}  ${GRASS_DENSITY_BY_TYPE[i] ?? 0}`));
  console.log('terrainDesc entries: ' + tm.terrainDesc.map((d) => `${d.terrainType}->0x${d.terrainTex.texGID.toString(16)}`).join(' '));
  console.log(`cornerTerrainMaps ${tm.cornerTerrainMaps.length}: ${tm.cornerTerrainMaps.map((m) => `tcode${m.tCode}->0x${m.texGID.toString(16)}`).join(' ')}`);
  console.log(`sideTerrainMaps ${tm.sideTerrainMaps.length}: ${tm.sideTerrainMaps.map((m) => `tcode${m.tCode}->0x${m.texGID.toString(16)}`).join(' ')}`);
  const ci = argv.indexOf('--cell');
  if (ci >= 0) {
    const id = parseInt(argv[ci + 1]!, 16), cx = Number(argv[ci + 2]), cy = Number(argv[ci + 3]);
    const land = CellLandblock.read(cell.getReader((((id << 16) | 0xffff) >>> 0)));
    const table = region.landDefs.landHeightTable;
    const mesh = LandblockMesh.create({ heights: land.heights, terrain: land.terrain, landHeightTable: table, landblockId: ((id << 16) | 0xffff) >>> 0 });
    const plan = planCellLayers({ side: 8, positions: mesh.geometry.positions, cellTerrainTypes: mesh.cellTerrainTypes, cellRoadMasks: mesh.cellRoadMasks, cellCornerTerrainTypes: mesh.cellCornerTerrainTypes, cellCornerRoadBits: mesh.cellCornerRoadBits }, tm);
    const k = cx * 8 + cy;
    const corner = (n: string, vx: number, vy: number): string => { const t = CellLandblock.getType(land.terrain[vx * 9 + vy]!); return `${n}=${names[t]}(${t}, dens ${GRASS_DENSITY_BY_TYPE[t] ?? 0}, h ${table[land.heights[vx * 9 + vy]!]})`; };
    console.log(`cell (${cx},${cy}) of 0x${id.toString(16)}: ` + [corner('SW', cx, cy), corner('SE', cx + 1, cy), corner('NE', cx + 1, cy + 1), corner('NW', cx, cy + 1)].join('  '));
    console.log(`land shader: base ${names[plan.baseType[k]!]}(${plan.baseType[k]}) blendMask ${plan.blendMask[k]} roadFull ${plan.roadFull[k]} roadMask ${plan.roadMask[k]}`);
    for (let i = 0; i < 3; i++) if (plan.blendMask[k]! & (1 << i)) console.log(`  overlay ${i}: ${names[plan.blendType[k * 3 + i]!]}(${plan.blendType[k * 3 + i]}) alphaMap 0x${plan.blendAlpha[k * 3 + i]!.toString(16)} rot ${plan.blendRot[k * 3 + i]}`);
    const hx = (n: number | undefined): string => (n === undefined ? '(none)' : '0x' + n.toString(16));
    console.log(`  drawn textures: base ${hx(texOf.get(plan.baseType[k]!))}` + [0, 1, 2].filter((i) => plan.blendMask[k]! & (1 << i)).map((i) => `, overlay ${i} ${hx(texOf.get(plan.blendType[k * 3 + i]!))}`).join(''));
    const roadSlots = [0, 1].filter((i) => plan.roadMask[k]! & (1 << i));
    console.log(`  road layer: roadFull ${plan.roadFull[k]}, road texture ${hx(plan.roadTex)}, slots ${roadSlots.length ? roadSlots.map((i) => `${i}: alphaMap ${hx(plan.roadAlpha[k * 2 + i])} rot ${plan.roadRot[k * 2 + i]}`).join('; ') : 'none'}; corner road bits SW ${CellLandblock.getRoad(land.terrain[cx * 9 + cy]!)} SE ${CellLandblock.getRoad(land.terrain[(cx + 1) * 9 + cy]!)} NE ${CellLandblock.getRoad(land.terrain[(cx + 1) * 9 + cy + 1]!)} NW ${CellLandblock.getRoad(land.terrain[cx * 9 + cy + 1]!)}`);
    const dens = [cx, cx + 1].flatMap((x) => [cy, cy + 1].map((y) => GRASS_DENSITY_BY_TYPE[CellLandblock.getType(land.terrain[x * 9 + y]!)] ?? 0));
    console.log(`old placement density at the cell centre (bilinear of the corners): ${(dens[0]! + dens[1]! + dens[2]! + dens[3]!) / 4}`);
    return 0;
  }
  if (si < 0) return 0;
  const a = parseInt(argv[si + 1]!, 16), b = parseInt(argv[si + 2]!, 16);
  let blends = 0, grassOverNon = 0;
  for (let bx = Math.min(a >> 8, b >> 8); bx <= Math.max(a >> 8, b >> 8); bx++) {
    for (let by = Math.min(a & 255, b & 255); by <= Math.max(a & 255, b & 255); by++) {
      const id = ((bx << 8) | by) >>> 0;
      if (!cell.getFileData(((id << 16) | 0xffff) >>> 0)) continue;
      const land = CellLandblock.read(cell.getReader(((id << 16) | 0xffff) >>> 0));
      const ty = (vx: number, vy: number): number => CellLandblock.getType(land.terrain[vx * 9 + vy]!);
      for (let cx = 0; cx < 8; cx++) for (let cy = 0; cy < 8; cy++) {
        const sw = ty(cx, cy), se = ty(cx + 1, cy), ne = ty(cx + 1, cy + 1), nw = ty(cx, cy + 1);
        if (sw === se && sw === ne && sw === nw) continue;
        blends++;
        const dens = [sw, se, ne, nw].map((t) => GRASS_DENSITY_BY_TYPE[t] ?? 0);
        const anyGrass = dens.some((d) => d > 0), anyBare = dens.some((d) => d === 0);
        if (anyGrass && anyBare) {
          grassOverNon++;
          if (grassOverNon <= 40) console.log(`0x${id.toString(16).toUpperCase().padStart(4, '0')} cell(${cx},${cy}) SW=${names[sw]} SE=${names[se]} NE=${names[ne]} NW=${names[nw]}`);
        }
      }
    }
  }
  console.log(`blend cells ${blends}, of them grass+non-grass mixes ${grassOverNon}`);
  return 0;
}
process.exit(main());
