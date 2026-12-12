/**
 * Which other env cells a cell's static objects reach into (DreamWeave perf/dungeon-cell-flood follow-up, "stairs blink").
 *
 * A dungeon cell's static objects (its stabs: stairs, pillars, furniture) are parented under that cell's group and so draw only when the group does.
 * Some of them are bigger than the cell that owns them: the Glenden Wood dungeon's grand staircase (Setup 0x02000623) is a stab of cell 0x8A0201C9 and its
 * geometry runs 5.8 m into the next room (0x8A0201C8), where the player walks down it. Retail draws an object per CELL it overlaps - a part is registered as a
 * shadow part in every cell of the object's cell array (CObjCell::add_shadow_part), and PView::DrawCells -> DrawObjCell @ 005a1a40 draws the shadow parts of each
 * cell on the draw list - so the staircase is drawn whenever EITHER room is reached. Our group-per-cell draw lost that: with the camera in 0x01C8 looking
 * away from 0x01C9 the portal flood never reaches 0x01C9, its group was hidden, and the stairs vanished while the room below their foot drew in their place.
 *
 * `cellStaticSpill` answers the missing half: the cells (low 16 bits, never the owner itself) that any of the owner's static parts overlap, found as retail's
 * cell array is found, outward through the portals from the owner and only through cells the part boxes actually overlap. The flood rule
 * (dreamweave/perf/dungeonCellFlood.ts) then treats the owner as wanted when one of those cells is reached or is the player's.
 *
 * Boxes are conservative (axis-aligned boxes of the rotated part bounds, against the cells' vertex bounds) and overlap needs more than OVERLAP_EPSILON of
 * penetration on every axis, so a pillar standing flush against a wall or a part touching a cell seam spills nowhere. A wrong "yes" draws one more cell
 * group (the old PVS draw would have drawn it too); it never hides anything.
 */

/** An axis-aligned box in AC landblock-local coordinates (x east, y north, z up). */
export interface Box { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }

type V3 = { x: number; y: number; z: number };
type Q4 = { w: number; x: number; y: number; z: number };
type FrameLike = { origin: V3; orientation: Q4 };

/** Penetration (m) a part box must have into a cell's box, on every axis, to count as reaching into that cell. */
export const OVERLAP_EPSILON = 0.05;
/** The most cells one owner's walk visits (a pathological portal web must not run a long frame). */
const MAX_WALK_CELLS = 64;

export interface SpillSources {
  /** The cell's static objects (id + exact frame) and portals; null while it is not loaded. */
  envCell(cellId: number): { staticObjects: readonly { id: number; frame: FrameLike }[]; cellPortals: readonly { otherCellId: number }[] } | null;
  /** The cell's box in landblock-local coordinates (its vertices through its frame); null while its data is not loaded. */
  cellBox(cellId: number): Box | null;
  /** A static's parts: each part's local bounding box and its placement frame inside the object (a lone GfxObj is one part at the identity); null while a file is not loaded. */
  staticParts(stabId: number): { box: Box; frame: FrameLike | null; scale: V3 | null }[] | null;
}

function rotate(q: Q4, p: V3): V3 {
  const { w, x, y, z } = q;
  const ix = w * p.x + y * p.z - z * p.y, iy = w * p.y + z * p.x - x * p.z, iz = w * p.z + x * p.y - y * p.x, iw = -x * p.x - y * p.y - z * p.z;
  return { x: ix * w - iw * x - iy * z + iz * y, y: iy * w - iw * y - iz * x + ix * z, z: iz * w - iw * z - ix * y + iy * x };
}

/** The AABB of `box` (local to a part) carried through the part's scale and placement frame, then the object's frame. */
export function worldBoxOfPart(box: Box, part: { frame: FrameLike | null; scale: V3 | null }, obj: FrameLike): Box {
  const out: Box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (let i = 0; i < 8; i++) {
    let p: V3 = { x: i & 1 ? box.maxX : box.minX, y: i & 2 ? box.maxY : box.minY, z: i & 4 ? box.maxZ : box.minZ };
    if (part.scale) p = { x: p.x * part.scale.x, y: p.y * part.scale.y, z: p.z * part.scale.z };
    if (part.frame) { const r = rotate(part.frame.orientation, p); p = { x: part.frame.origin.x + r.x, y: part.frame.origin.y + r.y, z: part.frame.origin.z + r.z }; }
    const r = rotate(obj.orientation, p);
    const x = obj.origin.x + r.x, y = obj.origin.y + r.y, z = obj.origin.z + r.z;
    if (x < out.minX) out.minX = x; if (x > out.maxX) out.maxX = x;
    if (y < out.minY) out.minY = y; if (y > out.maxY) out.maxY = y;
    if (z < out.minZ) out.minZ = z; if (z > out.maxZ) out.maxZ = z;
  }
  return out;
}

/** Whether `a` penetrates `b` by more than OVERLAP_EPSILON on every axis. */
export function boxesOverlap(a: Box, b: Box): boolean {
  return a.maxX - b.minX > OVERLAP_EPSILON && b.maxX - a.minX > OVERLAP_EPSILON
    && a.maxY - b.minY > OVERLAP_EPSILON && b.maxY - a.minY > OVERLAP_EPSILON
    && a.maxZ - b.minZ > OVERLAP_EPSILON && b.maxZ - a.minZ > OVERLAP_EPSILON;
}

/**
 * The cells (low 16 bits, ascending, never `cellId` itself) that the static parts of env cell `cellId` (full id) overlap, walked outward through the portals
 * of the owner and of every cell a part overlaps. Null when any input the answer needs is not loaded yet (the caller asks again later: nothing is cached on null).
 * Empty when no static reaches out of its own cell, which is nearly every cell.
 */
export function cellStaticSpill(cellId: number, src: SpillSources): number[] | null {
  const owner = src.envCell(cellId);
  if (!owner) return null;
  const prefix = (cellId & 0xffff0000) >>> 0;
  const ownerIdx = cellId & 0xffff;
  const boxes: Box[] = [];
  for (const stab of owner.staticObjects) {
    const parts = src.staticParts(stab.id);
    if (!parts) return null;
    for (const part of parts) boxes.push(worldBoxOfPart(part.box, part, stab.frame));
  }
  if (boxes.length === 0) return [];
  const spill: number[] = [];
  const seen = new Set<number>([ownerIdx]);
  const todo: number[] = [ownerIdx];
  for (let i = 0; i < todo.length && seen.size <= MAX_WALK_CELLS; i++) {
    const cell = src.envCell((prefix | todo[i]) >>> 0);
    if (!cell) return null;
    for (const p of cell.cellPortals) {
      const other = p.otherCellId & 0xffff;
      if (other === 0xffff || other < 0x100 || seen.has(other)) continue;
      seen.add(other);
      const box = src.cellBox((prefix | other) >>> 0);
      if (!box) return null;
      if (!boxes.some((b) => boxesOverlap(b, box))) continue;
      spill.push(other);
      todo.push(other);
    }
  }
  return spill.sort((a, b) => a - b);
}
