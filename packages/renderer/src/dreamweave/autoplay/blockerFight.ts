/**
 * DreamWeave fork, agent TEST build only: a walk that creatures hold (its answer names them in `hemmedBy`) fights the nearest one and walks again.
 * One implementation for both walkers: the route follower (travelHost.ts) and the playtest runner's own walks (tools/playtest/session.ts, which calls
 * the fight on the page as `__acAgent.dwClearBlocker`). Types only are imported here, so the runner's Node side can use the loop.
 *
 *  - Only monsters the walk named (AgentApi.clearableMonster: the Attackable flag on the object itself, no pet, no player, no vendor; never the
 *    FreePK-derived `monster` kind) and only those the macro's own engage rule accepts (the routine's targetFilter, when one is installed).
 *  - With Auto Fight running (a filter installed and the routine on) the macro owns the fight: no order is sent here, only the monster's going is
 *    waited for, so the two never both order an attack. Without it, the order is `api.attack`, the one the macro sends.
 * Waits at most HEMMED_FIGHT_MS per monster, and fights at most HEMMED_FIGHTS_MAX in one walk.
 */
import type { AgentApi } from '../../agent/AgentApi.js';

/** Creatures within this of the body when a walk stalls are what holds it (AgentApi's stall trace lists the same radius). */
export const BODY_NEAR_M = 2.5;
/** How many hemming monsters one walk fights before it hands back stuck. */
export const HEMMED_FIGHTS_MAX = 4;
/** The longest one fight with a hemming monster is waited for (ms). */
export const HEMMED_FIGHT_MS = 60_000;

export interface Blocker { guid: number; name: string; dist: number; /** The class id, read from the body's own list when the fight picks it. */ wcid?: number }
/** How one fight ended. Only `died` and `gone` (no longer beside the body) are worth walking again for. */
export type FightEnd = 'died' | 'gone' | 'still-there' | 'character-died' | 'stopped' | 'refused';
export interface BlockerFight { foe: Blocker; end: FightEnd; /** The corpse it left, when one was seen to appear (`died` only). */ corpse?: number }
/** A monster a walk's fight killed, as the runner's fight step reads it. */
export interface BlockerKill { name: string; guid: number; wcid?: number; corpse?: number }
export const killOf = (f: BlockerFight): BlockerKill | null => (f.end === 'died' ? { name: f.foe.name, guid: f.foe.guid, ...(f.foe.wcid !== undefined ? { wcid: f.foe.wcid } : {}), ...(f.corpse !== undefined ? { corpse: f.corpse } : {}) } : null);
/** The longest a killed monster's corpse is waited for (ms), and how far round the body it is looked for (m). */
export const CORPSE_WAIT_MS = 5_000;
const CORPSE_NEAR_M = 10;

export interface FightDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  alive(): boolean;
  /** The monster picked, before the fight with it starts. */
  onFoe?(foe: Blocker): void;
}

/**
 * Whether `name` is what a killed `creature` leaves behind: "Corpse of <name>", or "Treasure of <name>" for one whose remains are a treasure pile (ACE
 * Creature_Death, PropertyBool TreasureCorpse).
 */
export function isRemainsOf(name: string, creature: string): boolean {
  const n = name.trim().toLowerCase();
  const c = creature.trim().toLowerCase();
  return n === `corpse of ${c}` || n === `treasure of ${c}`;
}

/** One fight with the first of `hemmedBy` that is still beside the body and may be engaged; null when there is none. */
export async function fightBlocker(api: AgentApi, hemmedBy: readonly Blocker[], deps: FightDeps, maxMs = HEMMED_FIGHT_MS): Promise<BlockerFight | null> {
  const filter = api.routine.targetFilter;
  const macroOwnsFight = !!filter && api.routine.status().running;
  let wcid: number | undefined;
  const picked = hemmedBy.find((h) => {
    const o = api.nearby(BODY_NEAR_M + 1).find((x) => x.guid === h.guid);
    if (!o || (filter && !filter({ guid: o.guid, dist: o.dist, bearing: o.bearing }))) return false;
    wcid = o.wcid;
    return true;
  });
  const foe = picked && wcid !== undefined ? { ...picked, wcid } : picked;
  if (!foe || !deps.alive()) return null;
  deps.onFoe?.(foe);
  const corpses = (): number[] => api.nearby(CORPSE_NEAR_M).filter((o) => o.kind === 'corpse' && isRemainsOf(o.name, foe.name)).map((o) => o.guid);
  const lying = new Set(corpses());
  const mark = api.currentSeq();
  if (!macroOwnsFight && !api.attack(foe.guid, { far: true }).ok) return { foe, end: 'refused' };
  const characterDied = (): boolean => api.eventsSince(mark).some((e) => e.type === 'death');
  const foeDied = (): boolean => api.eventsSince(mark).some((e) => e.type === 'target-died' && e.guid === foe.guid);
  const over = (): boolean => characterDied() || foeDied() || api.eventsSince(mark).some((e) => e.type === 'target-lost' && e.guid === foe.guid) || !api.nearby(BODY_NEAR_M + 1).some((x) => x.guid === foe.guid && !x.dying);
  const end = deps.now() + Math.min(maxMs, HEMMED_FIGHT_MS);
  while (!over() && deps.alive() && deps.now() < end) await deps.sleep(250);
  // Read before the attack is called off: a body already falling (`dying`) is dead though its line has not come yet.
  const dead = foeDied() || api.nearby(BODY_NEAR_M + 1).some((x) => x.guid === foe.guid && x.dying === true);
  if (!macroOwnsFight) api.stopAttacking();
  if (characterDied()) return { foe, end: 'character-died' };
  if (dead) {
    const until = deps.now() + CORPSE_WAIT_MS;
    let corpse = corpses().find((g) => !lying.has(g));
    while (corpse === undefined && deps.alive() && deps.now() < until) { await deps.sleep(250); corpse = corpses().find((g) => !lying.has(g)); }
    return { foe, end: 'died', ...(corpse !== undefined ? { corpse } : {}) };
  }
  if (over()) return { foe, end: 'gone' };
  return { foe, end: deps.alive() ? 'still-there' : 'stopped' };
}

const END_TEXT: Record<FightEnd, string> = {
  died: 'it died', gone: 'it is no longer beside you', 'still-there': 'it is still there, given up', 'character-died': 'the character died',
  stopped: 'the walk was stopped', refused: 'the attack was refused',
};

/** The run record's line for one fight. */
export const fightLine = (f: BlockerFight, toward: string): string => `clearing blocker ${f.foe.name} ${f.foe.dist.toFixed(1)} m, on the way to ${toward}: ${END_TEXT[f.end]}`;

export interface ClearingHooks<T> {
  /** One fight (on the page: fightBlocker); null when nothing may be fought. */
  fight(hemmedBy: Blocker[]): Promise<BlockerFight | null>;
  /** The same walk again. */
  walkAgain(): Promise<T>;
  /** False once no further fight or walk may start (the step is over, the run's deadline passed). */
  alive(): boolean;
  note?(line: string, fight: BlockerFight): void;
  toward: string;
}

/** While the walk's answer names who holds the body: fight one, walk again. The answer is the last walk's. */
export async function walkClearingBlockers<T extends { ok: boolean; hemmedBy?: Blocker[] }>(first: T, hooks: ClearingHooks<T>): Promise<T> {
  let r = first;
  for (let fights = 0; fights < HEMMED_FIGHTS_MAX && !r.ok && r.hemmedBy?.length && hooks.alive(); fights++) {
    const f = await hooks.fight(r.hemmedBy);
    if (!f) break;
    hooks.note?.(fightLine(f, hooks.toward), f);
    if ((f.end !== 'died' && f.end !== 'gone') || !hooks.alive()) break;
    r = await hooks.walkAgain();
  }
  return r;
}

/** The page's `__acAgent.dwClearBlocker(hemmedBy, { maxMs })` (agent TEST build): one fight, for the runner's own walks. */
export function makeAgentBlockerFight(api: AgentApi): (hemmedBy?: Blocker[], o?: { maxMs?: number }) => Promise<BlockerFight | null> {
  const now = (): number => performance.now();
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
  return (hemmedBy, o) => fightBlocker(api, Array.isArray(hemmedBy) ? hemmedBy : [], { now, sleep, alive: () => true }, o?.maxMs);
}
