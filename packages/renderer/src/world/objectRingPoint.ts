/**
 * BUG.walkin-dungeon-past-block - the point the landblock-object ring follows.
 *
 * Retail centres the ring on the block of the position's CELL ID (LScape::update_loadpoint @ 00506cd0), and a body in
 * an interior cell keeps that cell's block however far the room lies from it: the mine entered on foot at 0x200F runs
 * 927 m (4.8 blocks) south of its block. Following the block under the body instead hid the mine's rooms past the ring
 * and then unloaded them, floors included, under the player.
 *
 * Outdoors the point is the body's. In an interior cell it is the body's, held inside the cell's own block.
 */
const BLOCK_M = 192;
/** Keeps a point held at a block's far edge inside that block (floor division puts x = 192 in the next one). */
const INSIDE_M = 0.01;

export interface RingPoint { x: number; z: number; blockX: number; blockY: number }

/** `surfaceCellId`: the surface building cell the body is in (full id), 0 outdoors. Writes and returns `out`. */
export function objectRingPoint(surfaceCellId: number, worldX: number, worldZ: number, out: RingPoint): RingPoint {
  out.x = worldX;
  out.z = worldZ;
  if ((surfaceCellId & 0xffff) >= 0x100) {
    const x0 = ((surfaceCellId >>> 24) & 0xff) * BLOCK_M, z0 = ((surfaceCellId >>> 16) & 0xff) * BLOCK_M;
    out.x = Math.min(Math.max(worldX, x0), x0 + BLOCK_M - INSIDE_M);
    out.z = Math.min(Math.max(worldZ, z0), z0 + BLOCK_M - INSIDE_M);
  }
  out.blockX = Math.floor(out.x / BLOCK_M);
  out.blockY = Math.floor(out.z / BLOCK_M);
  return out;
}
