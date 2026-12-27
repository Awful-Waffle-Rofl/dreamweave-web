/**
 * DreamWeave fork: how far the loot assist goes for a corpse, and its timings
 * (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md, "Looting"). Pure: the engine gives the places and the walk.
 */
import { holdAllows } from '../beyondVtank.ts';
import type { LootReach } from './assist.ts';

/** A kill's name has corpses out of reach examined for this long: about as long as a monster's corpse lasts. */
export const LOOT_KILL_OWED_MS = 300_000;
/** A kill's corpse that has not appeared is waited for this long after the death. */
export const LOOT_CORPSE_APPEAR_MS = 5_000;
/** A corpse waiting behind a container the player has open is stood for this long, then the run goes on. */
export const LOOT_BLOCKED_STAND_MS = 10_000;
/** A corpse that has waited this long is looted with monsters in range, if none is near and nothing is on you (RynthAi's starvation rule). */
export const LOOT_STARVE_MS = 8_000;
export const LOOT_STARVE_CLEAR_M = 4.6;
/** A corpse that never opens, or that refused an item for want of room, is left this long. */
export const LOOT_ASIDE_MS = 30_000;
/** Tries at a corpse that never opens before it is given up. */
export const LOOT_OPEN_TRIES = 3;

/** Corpses are looked for this far at least, past the reach, so a kill's corpse out of reach is seen and not waited for. */
export const LOOT_SIGHT_M = 80;

/** A planned walk to a corpse is kept until the character has moved this far, or this long has passed. */
export const LOOT_WALK_MOVED_M = 2;
export const LOOT_WALK_KEEP_MS = 5_000;

/** The walk to a corpse (AgentApi.corpseWalk): 'none' there is none; null not known (one room, or the landscape). */
export type CorpseWalk = { len: number; drops: number; leaps: number } | 'none' | null;

/** Whether a corpse at `o` (distance and bearing from `me`) is within the reach. `walk` is asked only for a walking reach. */
export function inLootReach(reach: LootReach, me: { x: number; y: number }, o: { dist: number; bearing: number }, walk: () => CorpseWalk): boolean {
  if (reach.kind === 'range') return o.dist <= reach.meters;
  if (reach.kind === 'area') return holdAllows(reach, me, o);
  // A walk is never shorter than the straight line: a corpse past that needs no route planned.
  if (o.dist > reach.meters) return false;
  const w = walk();
  if (w === null) return true;
  return w !== 'none' && !w.drops && !w.leaps && w.len <= reach.meters;
}

/** How far from the character corpses are looked for: the reach itself, or right across a patrol area. */
export function lootLookM(reach: LootReach): number {
  return reach.kind === 'area' ? 2 * reach.meters : reach.meters;
}
