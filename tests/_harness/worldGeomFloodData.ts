/**
 * Real cell data for the @ac/world-geom portal-flood goldens (tests/verify-world-geom-flood-*.ts, tools/wg-flood-golden-gen.ts):
 * the interior cells of a landblock read through EnvCellRenderer.getCellCollisionData, as main.ts and the doorway flood read them.
 * Needs the end-of-retail dats (portal + cell), passed in as opened databases (the tests use tests/_harness/dat.ts openDat, the generator tool opens them itself: dat.ts reads __dirname, which tsx does not give an ES module).
 */
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import type { CellPortalData } from '@ac/world-geom/portalFlood.js';

export interface FloodData {
  /** Every interior cell id (full) of the landblock, ascending. */
  ids: number[];
  /** The cell's collision data (null when not in the dat). */
  data(cellId: number): CellPortalData | null;
}

/** The interior cells of one landblock (a high word like 0xA9B4), with their portal data. */
export async function openFloodData(dats: { portalDb: DatDatabase; cellDb: DatDatabase }, block: number): Promise<FloodData> {
  const { EnvCellRenderer } = await import('../../packages/renderer/src/world/EnvCellRenderer.js');
  const { SetupModelRenderer } = await import('../../packages/renderer/src/models/SetupModelRenderer.js');
  const { ModelRenderer } = await import('../../packages/renderer/src/models/ModelRenderer.js');
  const { MaterialFactory } = await import('../../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../../packages/renderer/src/models/TextureManager.js');
  const { SceneryInstancer } = await import('../../packages/renderer/src/terrain/SceneryInstancer.js');
  const { DungeonRenderer } = await import('../../packages/renderer/src/world/DungeonRenderer.js');
  const { portalDb, cellDb } = dats;
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  ecr.setInstancer(new SceneryInstancer(mr, sr));
  const dr = new DungeonRenderer(cellDb, ecr);
  const ids = dr.findInteriorCells((((block << 16) | 0xffff) >>> 0)).sort((a, b) => a - b);
  return { ids, data: (id) => ecr.getCellCollisionData(id) };
}

// ---------------------------------------------------------------------------------------------------------------------
// A synthetic landblock: no dats needed, so CI (which has none) still runs the goldens.

/**
 * The synthetic landblock's high word (landblock 0, 0: no landblock offset is added to the cell positions, so the rotated vertices keep every
 * bit instead of losing the low ones to a ~192 m offset, and the first room sits at the origin exactly).
 */
export const SYNTH_BLOCK = 0x0000;

/**
 * Two chains of rooms (no dats needed). Every coordinate is jittered by a fixed-seed LCG and every room is placed by a small rotation about an
 * irrational axis, so the rotation, plane and clip arithmetic runs on values with no short decimal form.
 *
 * Chain A, cells 0x100..0x107: eight rooms in a row along +x (cell positions 10 m apart) with a branch 0x103 <-> 0x107, an outside portal on 0x100,
 * 0x106 and 0x107 (0x107's faces away), the first room at the origin and the others offset (the offset path). Odd rooms wind their doors inward
 * with portal_side flag 2, even rooms outward with flag 0 (both sides of the open-side test).
 *
 * Chain B, cells 0x108..0x10f: the same shape, but every room sits at the origin exactly and its place along the row is baked into its local
 * vertices, so each rotated vertex keeps every bit (a landblock offset or a cell origin of any size rounds the low bits of a rotated coordinate
 * away, which hides a reordered term from the goldens). Its rotations are small (a few milliradians) so the doors stay in line.
 */
export function syntheticFloodData(): FloodData {
  let seed = 123456789;
  const jit = (amp: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return ((seed / 4294967296) - 0.5) * 2 * amp; };
  const ROOMS = 8;
  const cells = new Map<number, CellPortalData>();
  const door = (x: number, inward: boolean): [number, number, number][] => {
    const q: [number, number, number][] = [[x, -1, 0], [x, 1, 0], [x, 1, 2.2], [x, -1, 2.2]];
    // +x door: this winding has normal +x; reversed has -x. The -x door is the mirror image.
    const outward = x > 0 ? q : [...q].reverse();
    return inward ? [...outward].reverse() : outward;
  };
  const links: { from: number; to: number; wall: 1 | -1 }[] = [];
  for (let i = 0; i < ROOMS - 2; i++) { links.push({ from: i, to: i + 1, wall: 1 }); links.push({ from: i + 1, to: i, wall: -1 }); }
  links.push({ from: 3, to: 7, wall: 1 }, { from: 7, to: 3, wall: -1 });
  for (const baked of [false, true]) {
    const first = baked ? 0x108 : 0x100;
    for (let i = 0; i < ROOMS; i++) {
      const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
      const polygons = new Map<number, { vertexIndices: readonly number[] }>();
      const cellPortals: { flags: number; polygonId: number; otherCellId: number; otherPortalId?: number }[] = [];
      const outsidePolys: number[] = [];
      let nv = 0, np = 0;
      const inward = i % 2 === 1;
      // Chain B bakes the room's place into its vertices: 10 m along x, 0.5 m up per room, 40 m north.
      const shift: [number, number, number] = baked ? [10 * i, 40, 0.5 * i] : [0, 0, 0];
      const addPoly = (pts: [number, number, number][]): number => {
        const ids = pts.map((p) => { vertices.set(nv, { origin: { x: p[0] + shift[0] + jit(0.01), y: p[1] + shift[1] + jit(0.01), z: p[2] + shift[2] + jit(0.01) } }); return nv++; });
        polygons.set(np, { vertexIndices: ids });
        return np++;
      };
      // A floor and a ceiling, so the cell has bounds.
      addPoly([[-4, -3, 0], [4, -3, 0], [4, 3, 0], [-4, 3, 0]]);
      addPoly([[-4, -3, 3], [4, -3, 3], [4, 3, 3], [-4, 3, 3]]);
      for (const l of links.filter((k) => k.from === i)) {
        // A doorway on the +x wall for a forward link, on the -x wall for a back link; the branch uses the +y / -y wall instead.
        const branch = (l.from === 3 && l.to === 7) || (l.from === 7 && l.to === 3);
        const pts = branch ? door(l.wall * 4, inward).map(([x, y, z]) => [y, x, z] as [number, number, number]) : door(l.wall * 4, inward);
        const polygonId = addPoly(pts);
        cellPortals.push({ flags: inward ? 2 : 0, polygonId, otherCellId: first + l.to, otherPortalId: cellPortals.length });
      }
      if (i === 0 || i === 6 || i === 7) {
        // An outside portal: i === 7 faces away from the chain (+y wall, outward winding), the others on the free -x / +x wall.
        const pts = i === 7 ? door(4, inward).map(([x, y, z]) => [y + 1, x * 0.5, z] as [number, number, number]) : door(i === 0 ? -4 : 4, inward);
        const polygonId = addPoly(pts);
        cellPortals.push({ flags: (inward ? 2 : 0) | 4, polygonId, otherCellId: 0xffff });
        outsidePolys.push(polygonId);
      }
      // A rotation about an irrational axis, as a unit quaternion: tenths of a radian for chain A, milliradians for chain B.
      const ang = baked ? 0.004 + 0.0025 * i + jit(0.001) : 0.05 + 0.04 * i + jit(0.01);
      const ax = [Math.SQRT2 * 0.3, Math.PI / 7, 1 + jit(0.2)];
      const al = Math.hypot(ax[0], ax[1], ax[2]);
      const s = Math.sin(ang / 2) / al;
      const origin = baked || i === 0
        ? (jit(0.3), jit(0.3), jit(0.1), { x: 0, y: 0, z: 0 })
        : { x: 10 * i + jit(0.3), y: 40 + jit(0.3), z: 0.5 * i + jit(0.1) };
      cells.set(((SYNTH_BLOCK << 16) | (first + i)) >>> 0, {
        cellStruct: { vertexArray: { vertices }, polygons },
        position: { origin, orientation: { w: Math.cos(ang / 2), x: ax[0] * s, y: ax[1] * s, z: ax[2] * s } },
        outsidePortalPolygonIds: outsidePolys,
        cellPortals,
      });
    }
  }
  const ids = [...cells.keys()].sort((a, b) => a - b);
  return { ids, data: (id) => cells.get(id >>> 0) ?? null };
}
