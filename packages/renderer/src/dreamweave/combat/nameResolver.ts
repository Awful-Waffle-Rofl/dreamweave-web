/** Resolves the creature name in a combat chat line to an object: the selection, else the nearest same-named creature. */
import { NAME_RESOLVE_RANGE_M } from './constants.js';
import type { NamedObject, Vec3Like } from './types.js';

/** ItemType.Creature, as game-types.ts defines it. */
const ITEM_TYPE_CREATURE = 0x10;

export function resolveCombatTarget(
  name: string, selectionGuid: number, selfGuid: number, me: Vec3Like, objects: Iterable<NamedObject>,
  maxRangeM: number = NAME_RESOLVE_RANGE_M,
): number | null {
  const maxSq = maxRangeM * maxRangeM;
  selectionGuid >>>= 0;
  selfGuid >>>= 0;
  let best: number | null = null;
  let bestSq = Infinity;
  for (const o of objects) {
    if ((o.guid >>> 0) === selfGuid || (o.itemType & ITEM_TYPE_CREATURE) === 0 || o.name !== name) continue;
    if ((o.guid >>> 0) === selectionGuid) return o.guid >>> 0;
    const dx = o.x - me.x, dy = o.y - me.y, dz = o.z - me.z;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq <= maxSq && dSq < bestSq) { bestSq = dSq; best = o.guid >>> 0; }
  }
  return best;
}
