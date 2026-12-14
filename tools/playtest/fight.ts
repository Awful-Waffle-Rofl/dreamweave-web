import type { Action } from './planner.ts';

/**
 * Strict playtest, fight-and-loot (docs: the strict playtest design, step 6): the pure pieces the executor's `fight` / `fightLoot` loop and the
 * runner's kit choice are built from. No I/O here; tools/playtest/executor.ts drives the loop with these, tools/playtest/run-guides.ts picks the kit.
 */

// ------------------------------------------------------------------------------------------------------------------------------------ loop constants

/** How often the loop looks at the scene (corpses, target, death). */
export const FIGHT_POLL_MS = 2000;
/** How often a running Auto Fight is re-asked with the same options to read its stop reason and kill count (a start while a run goes keeps the count). */
export const FIGHT_STATUS_MS = 10_000;
/** Attack-only Auto Fight: nothing engaged for this long escalates to Attack plus Nav. */
export const FIGHT_ENGAGE_MS = 20_000;
/** After the escalation: nothing engaged for this long ends the fight with `nodropper`. */
export const FIGHT_ESCALATED_ENGAGE_MS = 60_000;
/** At the kill cap, how long the last kill's corpse gets to show up in the scene (Auto Fight's own count can lead it by a poll) before the item counts as not dropped. */
export const CORPSE_GRACE_MS = 6000;
/** Looting one corpse: attempts (the corpse may still be settling or out of reach for one call). */
export const LOOT_ATTEMPTS = 2;

// ------------------------------------------------------------------------------------------------------------------------------------ scene

/** What the loop reads of the world each poll (the page's observe: nearby corpses, the selected target, whether the character died). */
export interface FightScene {
  dead: boolean;
  /** The selected target's name (Auto Fight selects what it engages), or null. */
  targetName: string | null;
  corpses: Array<{ guid: number; name: string }>;
}

/** The corpse a creature leaves, as the client names it. */
export const corpseName = (creature: string): string => `Corpse of ${creature}`;

/** A case-insensitive, whitespace-trimmed name match. */
export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** `text` as a literal inside a regex. */
export const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ac_loot `match` that takes exactly the item called `name`. */
export const itemMatch = (name: string): string => `^${escapeRegex(name.trim())}$`;

// ------------------------------------------------------------------------------------------------------------------------------------ kill tally

/**
 * Kills of the fought creature. Two sources, the larger wins: new corpses of that name (each guid counted once), and Auto Fight's own `targetDied`, which
 * restarts from zero every time Auto Fight is paused and started again, so it is accumulated here across pauses.
 */
export class KillTally {
  private readonly seen = new Set<number>();
  private corpseKills = 0;
  private diedBase = 0;
  private diedNow = 0;

  /** Corpses already on the ground when the fight starts are not this fight's kills. */
  ignore(guids: Iterable<number>): void { for (const g of guids) this.seen.add(g); }

  /** The guids in `guids` not seen before, in order; each counts as a kill from now on. */
  newCorpses(guids: Iterable<number>): number[] {
    const out: number[] = [];
    for (const g of guids) if (!this.seen.has(g)) { this.seen.add(g); out.push(g); this.corpseKills++; }
    return out;
  }

  /** A reading from a call made while Auto Fight keeps running (or just started): the count since it was last started from off. */
  reading(targetDied: number | undefined): void { if (typeof targetDied === 'number') this.diedNow = targetDied; }

  /** Auto Fight was paused (both modules off): its final count joins the base and the next run starts again from zero. */
  paused(targetDied: number | undefined): void {
    this.diedBase += typeof targetDied === 'number' ? Math.max(targetDied, this.diedNow) : this.diedNow;
    this.diedNow = 0;
  }

  get kills(): number { return Math.max(this.corpseKills, this.diedBase + this.diedNow); }
  get died(): number { return this.diedBase + this.diedNow; }
  get corpses(): number { return this.corpseKills; }
}

// ------------------------------------------------------------------------------------------------------------------------------------ kit

/** One item of a kit: given by `give <wcid> [count]` in setup, and equipped by name (and slot) once the character is in the world. */
export interface KitItem {
  wcid: number;
  /** The retail name, used to equip when the server did not report one for the give. */
  name: string;
  count?: number;
  /** ac_equip `slot=`; absent: the client picks the place, as a double-click does. */
  slot?: string;
}

export interface Kit {
  /** The trained skill the weapon is for (as the character sheet names it). */
  skill: string;
  items: KitItem[];
}

/**
 * Low-level retail weapons by the skill they are used with, in the order a character is given one when several are trained (melee, then missile, then magic).
 * Every wcid was read from `ace_world_prod` (weenie class, WeaponSkill int 48, no wield requirement): 331 Mace (Heavy Weapons), 314 Dagger (Light Weapons),
 * 352 Short Sword (Finesse Weapons), 307 Shortbow with 300 Arrow (Missile Weapons), 2472 Wand (a caster, ItemType 32768; any magic school trained uses it).
 */
export const KIT_TABLE: readonly Kit[] = [
  { skill: 'Heavy Weapons', items: [{ wcid: 331, name: 'Mace' }] },
  { skill: 'Light Weapons', items: [{ wcid: 314, name: 'Dagger' }] },
  { skill: 'Finesse Weapons', items: [{ wcid: 352, name: 'Short Sword' }] },
  { skill: 'Missile Weapons', items: [{ wcid: 307, name: 'Shortbow' }, { wcid: 300, name: 'Arrow', count: 150, slot: 'ammo' }] },
  { skill: 'War Magic', items: [{ wcid: 2472, name: 'Wand' }] },
];

/**
 * The trained and specialized skill names on a character sheet (GameUI.agentCharacterSheet): the "Specialized skills:" and "Trained skills:" lines, each a list
 * of `Name 123 (base 100, ...) [+1: 1,660 xp, then 2,000]` entries. Bracket and paren groups hold commas, so they are dropped before the split.
 */
export function parseTrainedSkills(sheet: string): string[] {
  const out: string[] = [];
  for (const line of sheet.split(/\r?\n/)) {
    const m = /^(?:Specialized|Trained) skills:\s*(.*)$/.exec(line.trim());
    if (m === null) continue;
    const bare = m[1].replace(/\[[^\]]*\]/g, '').replace(/\([^)]*\)/g, '');
    for (const part of bare.split(',')) {
      const name = part.trim().replace(/\s+\d[\d,]*$/, '').trim();
      if (name !== '') out.push(name);
    }
  }
  return out;
}

/** The first kit whose skill the character has trained or specialized (table order), or null when none of them is. */
export function pickKit(trained: readonly string[]): Kit | null {
  const have = new Set(trained.map((s) => s.trim().toLowerCase()));
  return KIT_TABLE.find((k) => have.has(k.skill.toLowerCase())) ?? null;
}

/** The setup `give` verbs of a kit (`give <wcid> [n]`). */
export const kitGiveVerbs = (kit: Kit): string[] => kit.items.map((i) => (i.count !== undefined && i.count > 1 ? `give ${i.wcid} ${i.count}` : `give ${i.wcid}`));

/** What the executor takes of a kit: the shard `give` actions spliced into every attempt's setup (`ExecOptions.extraSetup`) and the items to equip after it (`kitEquip`). */
export function kitOptions(kit: Kit): { extraSetup: Action[]; kitEquip: KitItem[] } {
  return { extraSetup: kitGiveVerbs(kit).map((verb): Action => ({ kind: 'shard', verb })), kitEquip: kit.items.map((i) => ({ ...i })) };
}
