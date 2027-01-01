/**
 * DreamWeave fork: the buff assist and the loot assist, the macro's buffing and looting as auto-play runs them
 * (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md). Each is one setting; with it absent every routine
 * buffs and loots as before. Nothing here knows about the auto-play controller, so another caller can turn them on.
 *
 * This file is the contract between the engine (vtMacro.ts, RoutineEngine.ts) and whoever starts a run: the settings, how
 * far the loot assist goes for a corpse, and what each assist reports for a status line.
 */
export type AssistSettings = Record<string, string | number | boolean>;

/**
 * The buff assist: any carried caster, one round per lull, the weapon put back. A fight holds the round, unless a buff has
 * under REBUFF_S left (owner, 2027-01-01).
 */
export const BUFF_ASSIST = 'DreamWeaveBuffAssist';
/** The caster (object id) the buff assist prefers when none is in hand; 0: none. */
export const BUFF_ASSIST_WAND = 'DreamWeaveBuffWandId';
/** The loot assist: own kills within a LootReach, the pack and burden limits, no mana draining, no Salvage without an Ust. */
export const LOOT_ASSIST = 'DreamWeaveLootAssist';

/** FightBeforeBuffs: a rebuff with REBUFF_S or more left waits for the whole fight, and in a run that does not fight too. */
export const FIGHT_HOLD_NO_LIMIT = -1;
/** Rebuff under this many seconds left whatever is going on, and when idle under this many (owner, 2026-12-26 and 2027-01-01). */
export const REBUFF_S = 300;
export const IDLE_REBUFF_S = 600;

/** An assist setting, read straight from the settings (any case): VTank's opt() throws for names it does not know. */
function read(settings: AssistSettings, name: string): string | number | boolean | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(settings)) if (k.toLowerCase() === want) return v;
  return undefined;
}
export function assistOn(settings: AssistSettings, name: typeof BUFF_ASSIST | typeof LOOT_ASSIST): boolean {
  return read(settings, name) === true;
}
/** The preferred caster's object id, or null. */
export function assistWand(settings: AssistSettings): number | null {
  const v = Number(read(settings, BUFF_ASSIST_WAND));
  return Number.isFinite(v) && v > 0 ? v >>> 0 : null;
}

/** The settings of a run with the buff assist on (`wandId`: the run's own wand) or off. */
export function buffAssistSettings(on: boolean, wandId?: number): AssistSettings {
  if (!on) return { [BUFF_ASSIST]: false, EnableBuffing: false };
  return {
    [BUFF_ASSIST]: true, [BUFF_ASSIST_WAND]: (wandId ?? 0) >>> 0, EnableBuffing: true,
    RebuffTimeRemainingSeconds: REBUFF_S, IdleBuffTopoff: true, IdleBuffTopoffTimeSeconds: IDLE_REBUFF_S,
    // A round covers everything under IDLE_REBUFF_S and nothing past it: VTank's raised thresholds after a cast are off.
    BuffCastRecast_Seconds: 0, BuffCastRecastReset_Seconds: 0,
    FightBeforeBuffs: FIGHT_HOLD_NO_LIMIT,
  };
}

/** The settings of a run with the loot assist on or off. How far it goes is RoutineEngine.lootReach. */
export function lootAssistSettings(on: boolean): AssistSettings {
  if (!on) return { [LOOT_ASSIST]: false, EnableLooting: false };
  return {
    [LOOT_ASSIST]: true, EnableLooting: true, LootAllCorpses: false, LootFellowCorpses: false, LootOnlyRareCorpses: false,
    LootPriorityBoost: false, ReadUnknownScrolls: true, CombineSalvage: false, CorpseOpenTimeoutSeconds: 4, CorpseLootItemMaxAttempts: 3,
  };
}

/** Which corpses of the character's own kills the loot assist goes for. */
export type LootReach =
  /** Within `meters` of the character, in a straight line. */
  | { kind: 'range'; meters: number }
  /** Within `meters` of a point (agent global metres, as RoutineEngine.setHold's anchor), wherever the character is. */
  | { kind: 'area'; x: number; y: number; meters: number }
  /** By a walk of at most `meters`, taking no drop and no leap. */
  | { kind: 'walk'; meters: number };

/** What the buff assist is doing, for a status line. */
export interface BuffAssistStatus {
  /** casting: a round is under way. held: a buff is due and waits (heldFor). idle: the rest, a wait for a corpse included. */
  phase: 'idle' | 'casting' | 'held';
  /** What a held round waits for; null unless phase is 'held'. 'retry': casts that did not land, tried again later. */
  heldFor: 'fight' | 'mana' | 'retry' | null;
  /** Planned buffs that are up, and the seconds until the first of them reaches IDLE_REBUFF_S (null: none timed). */
  up: number;
  nextInS: number | null;
  /** Buffs the last planning look found due, less those that have landed since: still to cast, whatever they wait for. */
  toCast: number;
  /** Buffs left out because no level of them can be paid for with the components carried. */
  skippedForComponents: number;
  /** Why no buff is cast at all: no caster the character can use, or Creature, Life and Item magic all untrained. */
  problem: 'no-wand' | 'no-skill' | null;
}

/** What the loot assist is doing, for a status line. */
export interface LootAssistStatus {
  /** Items taken this run. */
  taken: number;
  freeSlots: number | null;
  /** Why no new corpse is started: LOOT_RESERVE_SLOTS or fewer pack slots free, or at 100% burden or more. */
  stopped: 'pack' | 'burden' | null;
}
/** No new corpse is started with this many free pack slots or fewer. */
export const LOOT_RESERVE_SLOTS = 2;

/** What was in hand before a buff round took it off: still to be put back. `caster`: the wand the round wields. */
export interface DisplacedGear { weapon: number | null; offhand: number | null; caster: number }
