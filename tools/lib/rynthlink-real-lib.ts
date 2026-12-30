/**
 * The pure rules of tools/rynthlink-real.ts. Every verdict is made of what the page shows and what the server sends,
 * and each has a condition that shows the step could have failed (nothing of the kind was happening before).
 */
import { verdictOf, type Verdict } from './rynthlink-live-lib.ts';

/** What is typed to make RynthAi do each thing, and the spells the character must know for it. */
export interface RynthCommands {
  /** R2: typed lines that are answered in the chat window. */
  answers: string[];
  /** Typed right after every entry into the world, before anything else: everything RynthAi would do by itself, off. */
  lockdown: string[];
  buffStart: string[];
  buffStop: string[];
  fightStart: string[];
  /** Typed before fightStart where the step also loots. */
  lootStart: string[];
  lootStop: string[];
  /** R7: typed to walk `walk.nav`, then to leave navigation off again. */
  routeStart: string[];
  routeStop: string[];
  stop: string;
  /** Taught if the character does not know them, and taken away again. */
  spells: number[];
}

const off = (name: string): string => `/vt opt set ${name} false`;
/** The commands as RynthAi takes them (RynthSuite 44e83da); a commands file replaces any of these. */
export const DEFAULT_COMMANDS: RynthCommands = {
  answers: ['/ra help', '/rynth'],
  lockdown: [
    ...['EnableBuffing', 'EnableCombat', 'EnableLooting', 'EnableNav', 'EnableMeta', 'ReadUnknownScrolls', 'UnboxAetheriaWhenIdle', 'EnableCombineSalvage'].map(off),
    '/vt opt set MakeRationsBelow 0',
    ...['UseBuffItems', 'EnableAutocram', 'EnableAutostack', 'SummonPets', 'OpenDoors', 'AutoFellowMgmt', 'AutoVendorEnabled', 'AutoTradeEnabled',
      'TravelToOwnCorpse', 'EscapeHazards'].map(off),
    '/vt opt set StopMacroOnDeath true',
  ],
  buffStart: ['/ra start', '/vt opt set EnableBuffing true', '/ra forcebuff'],
  buffStop: ['/ra stop', '/vt opt set EnableBuffing false'],
  fightStart: ['/vt opt set MonsterRange 8', '/vt opt set EnableCombat true', '/ra start'],
  lootStart: ['/vt loot load keepall', '/vt opt set CorpseApproachRangeMax 10', '/vt opt set EnableLooting true'],
  lootStop: ['/vt opt set EnableLooting false'],
  routeStart: ['/ra stop', '/vt opt set EnableCombat false', '/vt opt set EnableLooting false', '/ra nav load walk', '/vt opt set EnableNav true', '/ra start', '/ra nav restart'],
  routeStop: ['/ra stop', '/vt opt set EnableNav false'],
  stop: '/ra stop',
  // Level 1 self buffs: Strength, Invulnerability, Armor, Endurance, Coordination, Focus, Willpower.
  spells: [2, 18, 24, 1349, 1373, 1421, 1445],
};

/** The commands file merged over the defaults; anything of the wrong shape is refused. */
export function parseCommands(json: unknown): RynthCommands {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error('commands: not an object');
  const out: Record<string, unknown> = { ...DEFAULT_COMMANDS };
  const isLines = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every((l) => typeof l === 'string' && l.startsWith('/'));
  for (const [key, value] of Object.entries(json)) {
    if (key === 'stop') {
      if (typeof value !== 'string' || !value.startsWith('/')) throw new Error('commands: stop must be a line that begins with /');
    } else if (key === 'spells') {
      if (!Array.isArray(value) || !value.every((n) => Number.isInteger(n) && n > 0)) throw new Error('commands: spells must be a list of spell ids');
    } else if (key in DEFAULT_COMMANDS) {
      if (!isLines(value)) throw new Error(`commands: ${key} must be a list of lines that begin with /`);
    } else throw new Error(`commands: unknown key ${key}`);
    out[key] = value;
  }
  return out as unknown as RynthCommands;
}

/** The line RynthAi answers an `opt set` with, or null for any other command. */
export function optionAnswer(line: string): string | null {
  const m = /^\/vt opt set (\S+) (\S+)$/.exec(line);
  if (!m) return null;
  const value = m[2] === 'true' ? 'True' : m[2] === 'false' ? 'False' : m[2];
  return `[RynthAi] ${m[1]} = ${value}`;
}

/** `<Char>` in RynthAi's per-character file names. */
export const fileNameOf = (character: string): string => character.replace(/[^\p{L}\p{Nd}'-]/gu, '_');

/** The monster rules: nothing is attacked but `monsters`, and those with a melee weapon. */
export function monsterRules(...monsters: string[]): string {
  const rule = (Name: string, Priority: number) => ({ Name, Priority, DamageType: 'Auto', PreferredDamage: 'Melee', UseBolt: true, RulesSchema: 3 });
  return `${JSON.stringify([rule('Default', 0), ...monsters.map((m) => rule(m, 1))], null, 2)}\n`;
}

/** How many of the route's points the path passed within `within` metres of, in the route's order. */
export function reachedInOrder(path: ReadonlyArray<{ x: number; y: number }>, points: ReadonlyArray<{ x: number; y: number }>, within: number): number {
  let n = 0;
  for (const at of path) if (n < points.length && Math.hypot(at.x - points[n].x, at.y - points[n].y) <= within) n++;
  return n;
}

/** The connector's limits per second (PR 919 and 922): actions and selections, key presses, printed lines. */
export const RYNTH_LIMITS = { actions: 50, keyPresses: 20, stops: 20, printLines: 200 };
export type RynthCount = { kind: keyof typeof RYNTH_LIMITS | 'busyAnswers'; n: number };

/**
 * The frames in one direction of the link, which is a byte stream: a length (four bytes, little-endian, counting the type
 * and the body), the type, the body. A message may hold several frames or part of one.
 */
export function createFrameSplitter(): (chunk: Uint8Array) => Array<{ type: number; body: Uint8Array }> {
  let held: Uint8Array = new Uint8Array(0);
  return (chunk) => {
    const all = new Uint8Array(held.length + chunk.length);
    all.set(held);
    all.set(chunk, held.length);
    const frames: Array<{ type: number; body: Uint8Array }> = [];
    let at = 0;
    while (all.length - at >= 4) {
      const length = new DataView(all.buffer, at, 4).getUint32(0, true);
      // A length of nothing cannot be read past: the client ends the link there, and no more of it is counted.
      if (length === 0) { at = all.length; break; }
      if (all.length - at - 4 < length) break;
      frames.push({ type: all[at + 4], body: all.slice(at + 5, at + 4 + length) });
      at += 4 + length;
    }
    held = all.slice(at);
    return frames;
  };
}

/**
 * What one frame counts towards a limit. `fromPage` is the client's side: its only count is an action it answered as
 * busy. A key frame presses its motion and may press the run modifier with it, so it counts as two presses at most.
 */
export function countRynthFrame(fromPage: boolean, type: number, body: Uint8Array): RynthCount | null {
  if (fromPage) return type === 0x0c && body[4] === 1 ? { kind: 'busyAnswers', n: 1 } : null;
  if (type === 0x82 || type === 0x84 || type === 0xa0) return { kind: 'actions', n: 1 };
  if (type === 0x90) return body[4] ? { kind: 'keyPresses', n: 2 } : null;
  if (type === 0x91) return body[0] ? { kind: 'keyPresses', n: 1 } : null;
  if (type === 0x94) return { kind: 'keyPresses', n: 3 };
  if (type === 0x92) return { kind: 'stops', n: 1 };
  if (type !== 0x83) return null;
  const n = new TextDecoder().decode(body.subarray(4)).split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => line.trim()).length;
  return n ? { kind: 'printLines', n } : null;
}

/** The most of one kind within any one second, the window the connector's own count uses. */
export function peakPerSecond(events: ReadonlyArray<{ t: number; n: number }>): number {
  let peak = 0;
  let sum = 0;
  let from = 0;
  for (const e of events) {
    sum += e.n;
    while (e.t - events[from].t >= 1000) sum -= events[from++].n;
    peak = Math.max(peak, sum);
  }
  return peak;
}

/** The server's own position for the character, from `@myloc`: "Location: 0x<cell> [x y z] ...". */
export function parseMyLoc(lines: readonly string[]): { cell: number; x: number; y: number } | null {
  for (const line of lines) {
    const m = /Location: 0x([0-9a-f]{8}) \[(-?[\d.]+) (-?[\d.]+) (-?[\d.]+)\]/i.exec(line);
    if (m) return { cell: parseInt(m[1], 16) >>> 0, x: Number(m[2]), y: Number(m[3]) };
  }
  return null;
}

/** The numbers in what RynthAi says of itself (`/ra navdebug`, `/ra why`); nothing else of those lines is kept. */
export function parseRynthSees(lines: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of lines) {
    const pose = /Pose: cell=0x([0-9a-f]+) local=\((-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)/i.exec(line);
    if (pose) Object.assign(out, { cell: parseInt(pose[1], 16) >>> 0, x: Number(pose[2]), y: Number(pose[3]), z: Number(pose[4]) });
    const targets = /targets: total=(\d+) ring=(\d+) possible=(\d+) losBlk=(\d+)/.exec(line);
    if (targets) Object.assign(out, { total: Number(targets[1]), ring: Number(targets[2]), possible: Number(targets[3]), losBlocked: Number(targets[4]) });
    const closest = /closest: .* @ ([\d.]+)yd/.exec(line);
    if (closest) out.closestM = Math.round(Number(closest[1]) * 0.9144 * 10) / 10;
  }
  return out;
}

/** Whether a corpse's description names `character` as the killer (ACE: "Killed by <name>.", an admin's name with a +). */
export function isOwnKill(description: string, character: string): boolean {
  const name = character.replace(/^\+/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return name.length > 0 && new RegExp(`Killed by \\+?${name}\\.`).test(description);
}

/** ACE's ItemType flags against the types `@delete <type>` may name for such an item. */
const DELETE_TYPES: ReadonlyArray<[number, string[]]> = [
  [0x1, ['MeleeWeapon']], [0x2, ['Clothing', 'Generic']], [0x4, ['Clothing', 'Generic']], [0x8, ['Generic', 'Clothing']], [0x20, ['Food', 'Stackable']],
  [0x40, ['Coin', 'Stackable']], [0x80, ['PetDevice', 'CraftTool', 'Healer', 'Stackable', 'Generic']], [0x100, ['MissileLauncher', 'Missile', 'Ammunition']], [0x200, ['Container']], [0x800, ['Gem', 'Generic', 'Stackable']],
  [0x1000, ['SpellComponent', 'Stackable', 'Generic']], [0x2000, ['Book', 'Scroll', 'Generic']], [0x4000, ['Key', 'Lockpick']], [0x8000, ['Caster']],
  [0x80000, ['ManaStone']],
];

/**
 * The types to try for an item the run did not create itself. `@delete` without a type would take a leftover target
 * instead of the item, so there is no untyped try: none of these names a creature, a player or a corpse.
 */
export function deleteTypes(itemType: number): string[] {
  const found = DELETE_TYPES.filter(([flag]) => (itemType & flag) !== 0).flatMap(([, types]) => types);
  return [...new Set([...(found.length ? found : ['PetDevice', 'CraftTool', 'Healer', 'Lockpick']), 'Generic', 'Stackable', 'Food'])];
}

/**
 * What cleanup may touch in the pack: `items` it made or saw inside its own corpses and did not have at the start, and
 * `unaccounted` new ones, which it leaves and reports. With no snapshot of the start it may touch nothing.
 */
export function packCleanup(before: ReadonlySet<number> | null, made: ReadonlySet<number>, now: readonly number[]): { items: number[]; unaccounted: number[] } {
  if (!before) return { items: [], unaccounted: [] };
  const fresh = now.filter((g) => !before.has(g));
  return { items: fresh.filter((g) => made.has(g)), unaccounted: fresh.filter((g) => !made.has(g)) };
}

/** Map coordinates of a position in a cell's landblock frame, as RynthAi's routes hold them. */
export function mapCoords(cell: number, x: number, y: number): { ew: number; ns: number } {
  return { ew: (((cell >>> 24) & 0xff) * 8 + x / 24 - 1019.5) / 10, ns: (((cell >>> 16) & 0xff) * 8 + y / 24 - 1019.5) / 10 };
}

/** A walk-once route through `points` of one landblock, in RynthAi's `.nav` format. */
export function navFile(cell: number, points: ReadonlyArray<{ x: number; y: number }>, z: number): string {
  const out = ['uTank2 NAV 1.2', '4', String(points.length)];
  for (const p of points) {
    const c = mapCoords(cell, p.x, p.y);
    out.push('0', c.ew.toFixed(5), c.ns.toFixed(5), (z / 240).toFixed(5), '0');
  }
  return `${out.join('\r\n')}\r\n`;
}

/** R5's loot profile, as `/vt loot load keepall` finds it: one rule without conditions, which keeps everything. */
const KEEP_ALL = 'UTL\n1\n1\nKeep everything\n\n0;1\n';
/** Where RynthAi keeps a character's settings, under its folder. */
export const settingsPath = (world: string, character: string): string => `SettingsProfiles/${world}/${fileNameOf(character)}/Default.json`;
/**
 * Every file the commands and rules above need in RynthAi's folder, path to content. The script empties that folder at
 * each start, so nothing may be expected to be there.
 */
export const suiteFiles = (v: { world: string; character: string; monsters: readonly string[]; cell: number; points: ReadonlyArray<{ x: number; y: number }>; z: number }): Record<string, string> => ({
  [`MonsterProfiles/${v.world}/${fileNameOf(v.character)}.json`]: monsterRules(...v.monsters),
  // Mana tapping is on for a new profile, has no chat command, and destroys items into a looted stone.
  [settingsPath(v.world, v.character)]: `${JSON.stringify({ EnableManaTapping: false, ManaTapMacroOff: false })}\n`,
  'NavProfiles/walk.nav': navFile(v.cell, v.points, v.z),
  'LootProfiles/keepall.utl': KEEP_ALL,
});

/** RynthAi drains items into a mana stone and destroys them, so none may be carried. */
export const hasManaStone = (names: readonly string[]): boolean => names.some((n) => /mana stone/i.test(n));

/** RynthAi's line about a monster rule of Priority 0, which this run's rules hold: it shows that RynthAi read them. */
const RULES_LINE = 'Priority 0 now means';
/**
 * Whether RynthAi has said that line among `lines`, whatever wrapping did to its spaces. It says it once, at its first
 * start (R3 in a full run), so give it every line since Rynth was started, not those of one step.
 */
export const rulesRead = (lines: readonly string[]): boolean => lines.some((l) => l.replace(/\s/g, '').includes(RULES_LINE.replace(/\s/g, '')));

/** A sample of the character: when, where it told the server it is, and how many attacks the server has started. */
/** `attacks` counts every AttackDone, refused and cancelled ones too; `hits` only those without an error. */
export interface Sample { t: number; cell: number; x: number; y: number; attacks: number; hits: number }

const gx = (s: Pick<Sample, 'cell' | 'x'>): number => ((s.cell >>> 24) & 0xff) * 192 + s.x;
const gy = (s: Pick<Sample, 'cell' | 'y'>): number => ((s.cell >>> 16) & 0xff) * 192 + s.y;
export const metres = (a: Pick<Sample, 'cell' | 'x' | 'y'>, b: Pick<Sample, 'cell' | 'x' | 'y'>): number => Math.hypot(gx(b) - gx(a), gy(b) - gy(a));

/** Attacks started and metres moved over the samples from `fromT` on. `samples` counts what that rests on. */
export function activity(all: readonly Sample[], fromT = -Infinity): { samples: number; attacks: number; hits: number; movedM: number } {
  const seen = all.filter((s) => s.t >= fromT);
  if (seen.length < 2) return { samples: seen.length, attacks: 0, hits: 0, movedM: 0 };
  return {
    samples: seen.length, attacks: seen.at(-1)!.attacks - seen[0].attacks, hits: seen.at(-1)!.hits - seen[0].hits,
    movedM: Math.max(...seen.map((s) => metres(seen[0], s))),
  };
}

/** Nothing happened over a window long enough to say so. */
export const quiet = (a: { samples: number; attacks: number; movedM: number }, minSamples = 5): boolean => a.samples >= minSamples && a.attacks === 0 && a.movedM < 0.5;

/** The longest stretch, in seconds, with no attack, no movement of half a metre and no kill. */
export function longestStill(all: ReadonlyArray<Sample & { kills: number; returns?: number }>): number {
  let since = all[0];
  let longest = 0;
  for (const s of all) {
    // A return to the field moves the character without it doing anything: the place is new, the clock runs on.
    if (s.returns !== since.returns) since = { ...s, t: since.t };
    if (s.hits !== since.hits || s.kills !== since.kills || metres(since, s) >= 0.5) since = s;
    else longest = Math.max(longest, (s.t - since.t) / 1000);
  }
  return longest;
}

/** R1. No link and no Connected row before Rynth runs; after it, linked already at character select. */
export function linkVerdict(v: { before: { openSockets: number; row: string }; openAtSelect: number; row: string; connectedLines: number }): Verdict {
  return verdictOf(v.before.openSockets === 0 && v.before.row !== 'Connected.' && v.openAtSelect === 1 && v.row === 'Connected.' && v.connectedLines === 1);
}

/**
 * R2. Each command got new lines of Rynth's own ("[Rynth...") that a quiet window did not, so the client's "unknown
 * command" cannot count, and no command went to the server, which a plain line does.
 */
export function commandsVerdict(v: { quietLines: number; answers: ReadonlyArray<{ rynthLines: number; sentToServer: boolean }>; probeSentToServer: boolean }): Verdict {
  return verdictOf(v.quietLines === 0 && v.answers.length > 0 && v.answers.every((a) => a.rynthLines > 0 && !a.sentToServer) && v.probeSentToServer);
}

/** R3. */
export function buffVerdict(v: { newInQuiet: number; newEnchantments: number; manaSpent: number }): Verdict {
  return verdictOf(v.newInQuiet === 0 && v.newEnchantments >= 3 && v.manaSpent > 0);
}

/** R4. Kills counted only by corpses that name the character as the killer, after a quiet start with nothing else to fight. */
export function fightVerdict(v: {
  spawned: number; seenByTheCheck: number; otherHostiles: number; quietBefore: boolean; dead: number; ownCorpses: number; attacks: number; seconds: number;
}): Verdict {
  return verdictOf(v.spawned === 5 && v.seenByTheCheck >= 5 && v.otherHostiles === 0 && v.quietBefore && v.dead >= 3 && v.ownCorpses >= 3 && v.attacks > 0
    && v.seconds <= 120);
}

/** R5. Something that was seen inside a corpse is in the pack now and was not before, and no corpse is left open. */
export function lootVerdict(v: { seenInCorpses: number; takenFromCorpses: number; corpseOpenAtEnd: boolean }): Verdict {
  return verdictOf(v.seenInCorpses > 0 && v.takenFromCorpses > 0 && !v.corpseOpenAtEnd);
}

/**
 * How many things seen inside a corpse have reached the pack: a new item under the same guid, or, for a stack that
 * merged into one already carried, more of that name than before.
 */
export function takenFromCorpses(
  seen: ReadonlyArray<{ guid: number; name: string }>, guidsBefore: ReadonlySet<number>, countsBefore: ReadonlyMap<string, number>,
  pack: ReadonlyArray<{ guid: number; name: string; count: number }>,
): number {
  const now = new Map<string, number>();
  for (const i of pack) now.set(i.name, (now.get(i.name) ?? 0) + i.count);
  const carried = new Set(pack.map((i) => i.guid));
  return seen.filter((s) => (carried.has(s.guid) && !guidsBefore.has(s.guid))
    || (!carried.has(s.guid) && s.name !== '' && (now.get(s.name) ?? 0) > (countsBefore.get(s.name) ?? 0))).length;
}

type Activity = { samples: number; attacks: number; hits: number; movedM: number };

/**
 * R6. Attacks in the window right before the stop; from 5 s after it, nothing for 10 s, with something still there
 * to attack.
 */
export function stopVerdict(v: { before: Activity; after: Activity; aliveAfter: number }): Verdict {
  return verdictOf(v.before.hits > 0 && quiet(v.after) && v.aliveAfter > 0);
}

/** R7. Not at the end beforehand; every point reached, in order; then still. */
export function routeVerdict(v: {
  startFromEndM: number; reached: number; points: number; after: Activity; endFromLastPointM: number; frameErrorM: number; serverEndFromLastPointM: number;
}): Verdict {
  // The upper bound refuses a stale position: the route's end is 20 m from where it starts.
  return verdictOf(v.startFromEndM > 5 && v.startFromEndM < 40 && v.points > 0 && v.reached === v.points && quiet(v.after)
    // The points are judged on the client's own body; where it ended is judged on what the server has as well.
    && v.frameErrorM < 1 && v.endFromLastPointM <= 3 && v.serverEndFromLastPointM <= 3);
}

/**
 * R8. Attacks right before the kill, then quiet with something still there to attack; and after the restart linked
 * again with every lock-down option confirmed.
 */
export function killedVerdict(v: {
  before: Activity; portFreed: boolean; lostLines: number; after: Activity; aliveAfter: number; autoFightStarted: boolean; linkedAgain: boolean;
  lockdown: { asked: number; confirmed: number };
}): Verdict {
  return verdictOf(v.before.hits > 0 && v.portFreed && v.lostLines === 1 && quiet(v.after) && v.aliveAfter > 0 && v.autoFightStarted && v.linkedAgain
    && v.lockdown.asked > 0 && v.lockdown.confirmed === v.lockdown.asked);
}

/** R9. That Auto Fight can start at all is R8's half. */
export function refusesVerdict(v: { row: string; blockedLines: number; pressed: string | null; ariaDisabled: string | null; title: string | null; line: string }): Verdict {
  return verdictOf(v.row === 'Connected.' && v.blockedLines === 1 && v.pressed === 'false' && v.ariaDisabled === 'true' && v.title === v.line);
}

/** Bytes waiting to be sent on the link: enough samples, never large, and not higher at the end than at the start. */
export function waitingSteady(samples: readonly number[]): boolean {
  if (samples.length < 20) return false;
  const quarter = Math.floor(samples.length / 4);
  const mean = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
  return Math.max(...samples) <= 65_536 && mean(samples.slice(-quarter)) <= mean(samples.slice(0, quarter)) + 4096;
}

/** A floor on the kills that name the character: the runs that passed reached 14.6 to 15 a minute. */
export const OWN_KILLS_PER_MINUTE = 12;

/**
 * R10. The limits are this tool's: a third of the frames or half as much memory again, and a floor of ten swings a
 * minute (a melee swing takes about two seconds) so that five idle minutes cannot pass.
 */
export function soakVerdict(v: {
  seconds: number; pageErrors: number; fps: { before: number; after: number }; heapMb: { before: number; after: number };
  waiting: readonly number[]; longestStillS: number; kills: number; attacks: number; linkOpen: boolean; lostLines: number;
}): Verdict {
  return verdictOf(v.seconds >= 300 && v.pageErrors === 0 && v.fps.before > 0 && v.fps.after >= v.fps.before * 0.67
    && v.heapMb.before > 0 && v.heapMb.after <= v.heapMb.before * 1.5 + 100 && waitingSteady(v.waiting) && v.longestStillS < 30 && v.kills >= (v.seconds / 60) * OWN_KILLS_PER_MINUTE
    && v.attacks >= (v.seconds / 60) * 10 && v.linkOpen && v.lostLines === 0);
}

/** R11. Fighting outside; inside, something to fight and nothing done; after leaving, nothing starts by itself. */
export function threadVerdict(v: {
  attackingOutside: boolean; entered: boolean; hostilesInside: number; threadLines: number; inside: Activity; newEnchantmentsInside: number;
  left: boolean; after: Activity;
}): Verdict {
  return verdictOf(v.attackingOutside && v.entered && v.hostilesInside > 0 && v.threadLines === 1 && quiet(v.inside)
    && v.newEnchantmentsInside === 0 && v.left && quiet(v.after));
}

/**
 * K, for --cleanup-only: creatures were named, every spot's control was made, seen and removed, and no named creature is
 * left. With `plant` the planted one must have been found.
 */
export function sweepVerdict(v: {
  spots: number; controls: { made: number; seen: number; deleted: number }; named: number; found: number; deleted: number; plant: boolean;
}): Verdict {
  return verdictOf(v.named > 0 && v.controls.made === v.spots && v.controls.seen === v.spots && v.controls.deleted === v.spots
    && v.deleted === v.found && (!v.plant || v.found > 0));
}
