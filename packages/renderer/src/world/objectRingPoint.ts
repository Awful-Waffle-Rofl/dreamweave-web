/**
 * BUG.walkin-dungeon-past-block - the point the landblock-object ring follows.
 *
 * The streamer owns a block's interior cells with the rest of the block: hidden past the ring, unloaded with their
 * floors past the unload radius. A walk-in dungeon's rooms can lie blocks away from the block that owns them (the mine
 * entered on foot at 0x200F runs 927 m, 4.8 blocks, south), so a ring around the block under the body hid the mine and
 * then unloaded it under the player.
 *
 * In a SEALED room the point is the body's, held inside the block that owns the room. Retail has no ring to match
 * there (CellManager::ChangePosition @ 004559b0 releases the landscape and keeps only env cells, world/ObjectMaint.ts).
 * Outdoors, and in a room that sees outside, it is the body's own (retail: Position::get_outside_cell_id).
 */
const BLOCK_M = 192;
/** Keeps a point held at a block's far edge inside that block (floor division puts x = 192 in the next one). */
const INSIDE_M = 0.01;

export interface RingPoint { x: number; z: number; blockX: number; blockY: number }

/**
 * `surfaceCellId`: the surface building cell the body is in (full id), 0 outdoors. `seesOutside` reads a cell's
 * SeenOutside flag; it is asked only for an interior cell. Writes and returns `out`.
 */
export function objectRingPoint(
  surfaceCellId: number, seesOutside: (cellId: number) => boolean, worldX: number, worldZ: number, out: RingPoint,
): RingPoint {
  out.x = worldX;
  out.z = worldZ;
  if ((surfaceCellId & 0xffff) >= 0x100 && !seesOutside(surfaceCellId)) {
    const x0 = ((surfaceCellId >>> 24) & 0xff) * BLOCK_M, z0 = ((surfaceCellId >>> 16) & 0xff) * BLOCK_M;
    out.x = Math.min(Math.max(worldX, x0), x0 + BLOCK_M - INSIDE_M);
    out.z = Math.min(Math.max(worldZ, z0), z0 + BLOCK_M - INSIDE_M);
  }
  out.blockX = Math.floor(out.x / BLOCK_M);
  out.blockY = Math.floor(out.z / BLOCK_M);
  return out;
}
