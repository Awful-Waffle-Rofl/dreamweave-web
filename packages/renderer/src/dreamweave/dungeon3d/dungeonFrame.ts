/**
 * Dungeon 3D View scene frame. The dungeon map is landblock-local x east, y north,
 * z up; the scene is y-up with north at -Z. Every task maps through toScene.
 */
import { layerOf } from '../../ui/maps/dungeonMapModel';

export type V3 = { x: number; y: number; z: number };

/** Map (x east, y north, z up) to scene (x, z, -y). */
export function toScene(x: number, y: number, z: number, out: V3): V3 {
  out.x = x;
  out.y = z;
  out.z = -y;
  return out;
}

/**
 * Which floor `z` is on. `layers` is lowest-first (sorted DungeonMap.layers keys);
 * index 1 is the TOP floor, so "Floor 1 of M" matches what players expect. `out` (optional) is filled and
 * returned so a per-frame caller allocates nothing.
 */
export function floorOf(
  layers: readonly number[], z: number, out: { index: number; count: number } = { index: 0, count: 0 },
): { index: number; count: number } {
  const count = layers.length;
  const layer = layerOf(z);
  let pos = layers.indexOf(layer);
  if (pos < 0) {
    // Not a known bucket: nearest one.
    let best = Infinity;
    pos = 0;
    for (let i = 0; i < count; i++) {
      const d = Math.abs(layers[i] - layer);
      if (d < best) { best = d; pos = i; }
    }
  }
  out.index = count - pos;
  out.count = count;
  return out;
}

export function floorRelation(pinZ: number, playerZ: number): 'same' | 'above' | 'below' {
  const a = layerOf(pinZ);
  const b = layerOf(playerZ);
  return a === b ? 'same' : a > b ? 'above' : 'below';
}
