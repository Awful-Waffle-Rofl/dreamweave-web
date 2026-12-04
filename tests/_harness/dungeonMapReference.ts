/**
 * The ORIGINAL buildDungeonMap, copied verbatim from the code before it was made incremental (commit 20c74d1,
 * ui/maps/dungeonMapModel.ts). It is the golden for the incremental builder: a test that compared the builder with the
 * function now delegating to it would compare a function with itself. Do not "tidy" it to match the new code.
 */
import { buildDungeonCell, type DungeonCellGeometry, type DungeonMap, type DungeonMapCell, type DungeonMapSource } from '../../packages/renderer/src/ui/maps/dungeonMapModel.ts';

export function referenceBuildDungeonMap(landblock: number, src: DungeonMapSource): DungeonMap | null {
  const cells = new Map<number, DungeonMapCell>();
  const layers = new Map<number, DungeonMapCell[]>();
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
  for (const id of src.cellIds(landblock)) {
    let g: DungeonCellGeometry | null = null;
    try { g = src.cell(id); } catch { g = null; }
    if (!g) continue;
    const c = buildDungeonCell(id, g);
    if (!c.polys.length) continue;
    cells.set(id, c);
    const l = layers.get(c.layer);
    if (l) l.push(c); else layers.set(c.layer, [c]);
    for (const p of c.polys) {
      for (let i = 0; i < p.pts.length; i += 2) {
        minX = Math.min(minX, p.pts[i]!); maxX = Math.max(maxX, p.pts[i]!);
        minY = Math.min(minY, p.pts[i + 1]!); maxY = Math.max(maxY, p.pts[i + 1]!);
      }
    }
    minZ = Math.min(minZ, c.z); maxZ = Math.max(maxZ, c.z);
  }
  if (!cells.size) return null;
  const sorted = new Map([...layers].sort((a, b) => a[0] - b[0]));
  return { landblock: landblock & 0xffff0000, cells, layers: sorted, minX, maxX, minY, maxY, minZ, maxZ };
}
