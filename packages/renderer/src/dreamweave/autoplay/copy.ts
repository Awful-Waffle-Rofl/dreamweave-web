import type { BuffAssistStatus, LootAssistStatus } from '../../agent/macro/assist.js';

/**
 * DreamWeave fork, auto-play: every chat line Auto Fight and Patrol say, in one place (initial wording; the owner may
 * reword any of them). Each is a whole System chat line, `[Auto]` prefix included.
 */
export const AUTO_COPY = {
  thread: '[Auto] Auto Fight and Patrol are off inside Threads.',
  zoneUnknown: '[Auto] Auto-play is waiting for the server to say where you are. Try again in a moment.',
  takeover: '[Auto] You took control: Auto Fight is off.',
  teleport: '[Auto] Auto Fight is off after the portal.',
  died: '[Auto] Auto Fight is off: you died.',
  noWeapon: '[Auto] Nothing to fight with: wield a weapon you are trained in, or carry a wand you can use.',
  fault: '[Auto] Auto Fight stopped after an error.',
  nothingToAttack: '[Auto] Auto Fight has nothing to attack with: no usable weapon, spell or ammunition.',
  patrolTourIncomplete: '[Auto] Patrol is still reading this dungeon\'s map. Try again in a moment.',
  patrolTourTooSmall: '[Auto] Patrol found no room to walk a route from here. Auto Fight works here.',
  patrolNoPosition: '[Auto] Patrol is waiting for your position. Try again in a moment.',
} as const;

export type AutoCopyKey = keyof typeof AUTO_COPY;

/**
 * The auto-play menu's status section (AutoPlayHud setStatus; lines from weaponPick.ts buildStatusLines), never in chat.
 * No `[Auto]` prefix: the section sits in the auto-play menu.
 */
export const AUTO_STATUS = {
  /** The section's header (the click that expands and collapses it). */
  header: 'Status',
  /** Shown while auto-play is off. */
  off: 'Auto-play is off.',
  /** `offhand`: the primary set's shield or second weapon, named after the main hand. */
  patrolling: (weapon: string, offhand?: string): string => `Patrolling with ${weapon}${offhand ? ` and ${offhand}` : ''}`,
  fighting: (weapon: string, offhand?: string): string => `Fighting with ${weapon}${offhand ? ` and ${offhand}` : ''}`,
  wand: (wand: string): string => `Primary Wand: ${wand}`,
  healingKits: (n: number): string => `Healing kits: ${n}`,
  /** `ammo` null: none of the launcher's ammunition carried. */
  ammo: (ammo: string | null, heads: number, shafts: number): string => `Arrows and fletching: ${ammo ?? 'none'}, ${heads} heads, ${shafts} shafts`,
  /** Nav only: the route is walked and nothing is attacked. */
  navOnly: 'Walking the patrol route (not fighting); healing still works',
  /** Nav only with the Loot switch on: there are no kills to loot. */
  navOnlyLoot: 'Not looting: Attack is off',
  /** `nextInS` null: no buff is timed. */
  buffsUp: (up: number, nextInS: number | null): string => `Buffs: ${up} up${nextInS === null ? '' : `, next in ${Math.max(1, Math.ceil(nextInS / 60))} min`}`,
  buffsToCast: (up: number, toCast: number): string => `Buffs: ${up} up, ${toCast} to cast`,
  buffing: 'Buffing',
  buffsHeld: 'Buffs: waiting for the fight to end',
  buffsHeldMana: 'Buffs: waiting for mana',
  buffsHeldRetry: 'Buffs: not landing, trying again later',
  noWand: 'No buffs: no wand you can use',
  noBuffMagic: 'No buffs: no buff magic trained',
  buffsSkipped: (n: number): string => `${n} ${n === 1 ? 'buff' : 'buffs'} skipped: not enough components`,
  looted: (taken: number, freeSlots: number | null): string =>
    `Loot: ${taken} taken${freeSlots === null ? '' : `, ${freeSlots} ${freeSlots === 1 ? 'slot' : 'slots'} free`}`,
  lootPackFull: 'Not looting: pack is full',
  lootBurdened: 'Not looting: carrying too much',
  /** The master button clicked with neither Attack nor Nav enabled. */
  pickModule: 'Enable Attack or Nav to start auto-play.',
  /** A monster within reach that the run is leaving alone, and why (one line; never chat). */
  skipping: (name: string, meters: number, why: string): string => `Not attacking ${name}, ${Math.round(meters)} m away: ${why}`,
  tapers: (n: number): string => `Tapers: ${n}`,
} as const;

/** The status section's lines for Buff and Loot, from what each assist reports (null: off). */
export function assistStatusLines(buff: BuffAssistStatus | null, loot: LootAssistStatus | null): string[] {
  const lines: string[] = [];
  if (buff?.problem === 'no-wand') lines.push(AUTO_STATUS.noWand);
  else if (buff?.problem === 'no-skill') lines.push(AUTO_STATUS.noBuffMagic);
  else if (buff) {
    const held = buff.heldFor === 'mana' ? AUTO_STATUS.buffsHeldMana : buff.heldFor === 'retry' ? AUTO_STATUS.buffsHeldRetry : AUTO_STATUS.buffsHeld;
    lines.push(buff.phase === 'casting' ? AUTO_STATUS.buffing : buff.phase === 'held' ? held : buff.toCast > 0 ? AUTO_STATUS.buffsToCast(buff.up, buff.toCast) : AUTO_STATUS.buffsUp(buff.up, buff.nextInS));
    if (buff.skippedForComponents > 0) lines.push(AUTO_STATUS.buffsSkipped(buff.skippedForComponents));
  }
  if (loot?.stopped === 'pack') lines.push(AUTO_STATUS.lootPackFull);
  else if (loot?.stopped === 'burden') lines.push(AUTO_STATUS.lootBurdened);
  else if (loot) lines.push(AUTO_STATUS.looted(loot.taken, loot.freeSlots));
  return lines;
}

/**
 * The routine engine's own reports auto-play says, each as one of its own lines: an allowlist, matched on the engine's
 * wording (its reports carry no id). Every other engine report is dropped: they name VirindiTank's windows and tabs.
 *  - RoutineEngine watchCombatIdle: "Combat: <name> is within Monster Range, but the macro has nothing it can attack with ...".
 */
export const ENGINE_REPORT_COPY: ReadonlyArray<{ match: RegExp; key: AutoCopyKey }> = [
  { match: /^Combat: .* has nothing it can attack with\b/, key: 'nothingToAttack' },
];

/** The AUTO_COPY key an engine report maps to, or null (dropped). */
export function engineReportCopy(text: string): AutoCopyKey | null {
  return ENGINE_REPORT_COPY.find((r) => r.match.test(text))?.key ?? null;
}
