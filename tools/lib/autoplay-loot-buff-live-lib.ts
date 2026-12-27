/**
 * The pure half of tools/autoplay-loot-buff-live.ts: a recording (JSON lines) in, the numbers and the PASS / FAIL / INVALID
 * verdict of one live-check case out (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md, "Verification").
 * No page, no server, no clock: tests/verify-autoplay-loot-buff-live-lib.ts runs it on a trimmed real recording.
 */

export type HandKind = 'wand' | 'melee' | 'missile' | 'shield' | 'other';
export interface Held { guid: number; name: string; kind: HandKind }
export interface ListedItem {
  guid: number; name: string; wcid: number; value: number; burden: number; itemType: number; underlay: number; stack: number;
}
export interface Sample {
  k: 's'; t: number;
  main: Held | null; off: Held | null; mode: string;
  hp: [number, number]; st: [number, number]; mp: [number, number];
  pos: [number, number, number]; cell: string;
  open: { guid: number; items: ListedItem[] } | null;
  buffs: Array<[string, number]>;
  free: number; burden: number;
  status: string[];
  mon: Array<{ guid: number; name: string; d: number; attacking: boolean }>;
  /** x, y: the corpse's global position, from the character's position, the distance and the bearing. */
  cor: Array<{ guid: number; name: string; d: number; x: number; y: number }>;
  /** Every caster carried, worn or in a pack. */
  casters?: number[];
  dead?: boolean;
}
export interface Gain { k: 'g'; t: number; guid: number; wcid: number; name: string; n: number }
export interface Chat { k: 'c'; t: number; text: string }
export interface Mark { k: 'm'; t: number; what: string }
export interface Header {
  k: 'h'; case: number; variant: string;
  /** What the setup found true or false before the run; any false makes the case INVALID. */
  holds: Record<string, boolean>;
  /** How far the run may go for a corpse (design "Looting: Reach"). */
  reach: { kind: 'range' | 'area' | 'walk'; meters: number; x?: number; y?: number };
  /** Which rules judge what was taken: the Starter preset, or the case 7 test filter. */
  filter: 'starter' | 'utl' | 'none';
  /** Healing kits carried at the start (the keep-up-to-5 rule counts them). */
  kits?: number;
  /** Casters the setup made that the character cannot wield. */
  unusable?: number[];
  /** Case 1: how many buffs the character's spellbook should give (13 in a recording that does not say). */
  buffs?: number;
}
/** What the page and the engine said beside the samples: `[AC] Cast` lines, console errors, `pageerror`, engine log and state. */
export interface Raw { k: 'r'; t: number; text: string }
export type Line = Header | Sample | Gain | Chat | Mark | Raw;

export interface Recording { header: Header; samples: Sample[]; gains: Gain[]; chat: Chat[]; marks: Mark[]; raw: Raw[] }

export function parseRecording(text: string): Recording {
  const lines = text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Line);
  const header = lines.find((l): l is Header => l.k === 'h');
  if (!header) throw new Error('the recording has no header line');
  return {
    header,
    samples: lines.filter((l): l is Sample => l.k === 's'),
    gains: lines.filter((l): l is Gain => l.k === 'g'),
    chat: lines.filter((l): l is Chat => l.k === 'c'),
    marks: lines.filter((l): l is Mark => l.k === 'm'),
    raw: lines.filter((l): l is Raw => l.k === 'r'),
  };
}

const CAST_LANDED = /^(\(\w+\) )?You cast /i;
/** The longest a gap between two samples counts for (a stalled page is not time spent). */
const GAP_CAP_MS = 2000;

export interface SwapPair { from: number; to: number; casts: number; brokenOff: boolean; waitedForMana: boolean }

/** Wand-in then weapon-back pairs. An empty hand between two states is a swap under way, not a state of its own. */
export function swapPairs(r: Pick<Recording, 'samples' | 'chat'>): SwapPair[] {
  const out: SwapPair[] = [];
  let weaponSeen = false;
  let since: number | null = null;
  for (const s of r.samples) {
    if (!s.main) continue;
    if (s.main.kind === 'wand') { if (weaponSeen && since === null) since = s.t; continue; }
    weaponSeen = true;
    if (since === null) continue;
    const from = since;
    const inside = r.samples.filter((x) => x.t >= from && x.t <= s.t);
    out.push({
      from, to: s.t,
      casts: r.chat.filter((c) => c.t >= from && c.t <= s.t + 1000 && CAST_LANDED.test(c.text)).length,
      brokenOff: inside.some((x) => x.mon.some((m) => m.attacking)),
      waitedForMana: inside.some((x) => x.status.some((l) => /waiting for mana/i.test(l))),
    });
    since = null;
  }
  return out;
}

export function idleSwaps(pairs: SwapPair[]): SwapPair[] {
  return pairs.filter((p) => p.casts === 0 && !p.brokenOff && !p.waitedForMana);
}

/** True when more than one empty, unexcused pair starts inside any 10 minutes. */
export function swapLoop(pairs: SwapPair[]): boolean {
  const idle = idleSwaps(pairs);
  return idle.some((p, i) => i > 0 && p.from - idle[i - 1]!.from <= 600_000);
}

function timeWhere(samples: Sample[], want: (s: Sample) => boolean): number {
  let ms = 0;
  for (let i = 1; i < samples.length; i++) if (want(samples[i - 1]!)) ms += Math.min(GAP_CAP_MS, samples[i]!.t - samples[i - 1]!.t);
  return ms;
}

export const wandUnderAttackMs = (samples: Sample[]): number =>
  timeWhere(samples, (s) => s.main?.kind === 'wand' && s.mon.some((m) => m.attacking));

export interface CorpseFact {
  guid: number; name: string;
  /** First sample that saw it (the kill, to the sample interval); null when it lay there before the run. */
  killedAt: number | null;
  firstDist: number; x: number; y: number;
  openedAt: number | null; closedAt: number | null;
  listed: ListedItem[]; taken: ListedItem[]; left: ListedItem[];
}

export function corpses(r: Pick<Recording, 'samples' | 'gains'>): CorpseFact[] {
  const byGuid = new Map<number, CorpseFact>();
  const first = r.samples[0];
  for (const s of r.samples) {
    for (const c of s.cor) {
      if (byGuid.has(c.guid)) continue;
      byGuid.set(c.guid, {
        guid: c.guid, name: c.name, killedAt: first && first.cor.some((x) => x.guid === c.guid) ? null : s.t, firstDist: c.d, x: c.x, y: c.y,
        openedAt: null, closedAt: null, listed: [], taken: [], left: [],
      });
    }
    if (s.open) {
      const c = byGuid.get(s.open.guid);
      if (c) {
        c.openedAt ??= s.t;
        c.closedAt = null;
        for (const i of s.open.items) {
          // An item whose description has not arrived lists as "???" with class id 0: its later listing is the item.
          const at = c.listed.findIndex((x) => x.guid === i.guid);
          if (at < 0) c.listed.push(i);
          else if (c.listed[at]!.wcid === 0 && i.wcid !== 0) c.listed[at] = i;
        }
      }
    }
    for (const c of byGuid.values()) if (c.openedAt !== null && c.closedAt === null && s.open?.guid !== c.guid) c.closedAt = s.t;
  }
  const used = new Set<Gain>();
  for (const c of byGuid.values()) {
    for (const i of c.listed) {
      // Its own guid in the pack, else (a stack merged into one already held) a gain of its class after the open.
      const g = r.gains.find((x) => !used.has(x) && x.guid === i.guid)
        ?? r.gains.find((x) => !used.has(x) && x.wcid === i.wcid && c.openedAt !== null && x.t >= c.openedAt && x.t <= (c.closedAt ?? Infinity) + 2000);
      if (g) { used.add(g); c.taken.push(i); } else c.left.push(i);
    }
  }
  return [...byGuid.values()];
}

export type Want = { rule: string } | null | 'unknown';

/** ItemType bits (ACE). */
const TYPE_KEY = 0x4000;
const RARE_UNDERLAY = 0x06005b0c;
const PYREAL = 273;
const currency = (wcid: number): boolean =>
  wcid === 1004101 || wcid === 1004100 || wcid === 1001600 || wcid === 1002531 || (wcid >= 1007000 && wcid <= 1007004)
  || (wcid >= 1007400 && wcid <= 1007402) || (wcid >= 1000500 && wcid <= 1000999) || (wcid >= 1002000 && wcid <= 1002499);

/** A spell scroll's name; the scrolls of the weapon auras are named for the spell alone ("Aura of Hermetic Link Self II"). */
const SCROLL = /^(?:scroll|aura) of /i;
/** The design's Starter preset ("Presets"), as a player reads it. A scroll is 'unknown': the extras decide, not a rule. */
export function starterWants(i: ListedItem, kitsHeld: number): Want {
  if (i.underlay === RARE_UNDERLAY) return { rule: 'rare' };
  if (i.wcid === PYREAL || /trade note/i.test(i.name)) return { rule: 'money' };
  if (currency(i.wcid)) return { rule: 'currency' };
  // ACE's item type Key covers lockpicks, which Starter leaves on purpose.
  if ((i.itemType & TYPE_KEY) !== 0) return /lockpick/i.test(i.name) ? null : { rule: 'key' };
  if (/scarab$|prismatic taper|\bpea$/i.test(i.name)) return { rule: 'component' };
  if (/healing kit/i.test(i.name)) return kitsHeld < 5 ? { rule: 'healing kit' } : null;
  if (SCROLL.test(i.name)) return 'unknown';
  // ACE's CreateObject Value and Burden are the whole stack's.
  if (i.value >= 2500 && i.burden <= 50) return { rule: 'value 2500, burden 50' };
  if (i.value >= 10000 && i.burden <= 300) return { rule: 'value 10000, burden 300' };
  return null;
}

/** The case 7 filter (`utlText`): an item-id rule (the jewelry class ids, which drudges drop often) and a buffed-weapon rule (any damage). */
export const UTL_ITEM_WCIDS = [294, 297] as const;
/** The .utl file of case 7, in VTClassic's version 1 layout (docs/vtank-formats.md 3): LongValKeyE on Decal key 218103808, and BuffedMedianDamageGE. */
export function utlText(): string {
  const rule = (name: string, reqs: Array<[number, string[]]>): string => {
    const data = reqs.map(([, lines]) => {
      const body = lines.map((l) => `${l}\r\n`).join('');
      return `${body.length}\r\n${body}`;
    }).join('');
    return `${name}\r\n\r\n0;1;${reqs.map(([type]) => type).join(';')}\r\n${data}`;
  };
  // Requirement 3 is >= and 2 is <= (LongValKeyGE, LongValKeyLE).
  const byId = rule('Jewelry by item id', [[3, [String(UTL_ITEM_WCIDS[0]), '218103808']], [2, [String(UTL_ITEM_WCIDS[1]), '218103808']]]);
  return `UTL\r\n1\r\n2\r\n${byId}${rule('Any weapon by buffed damage', [[2000, ['1']]])}`;
}
export function utlWants(i: ListedItem): Want {
  // Scrolls the character can learn are taken as an extra, whatever the filter.
  if (SCROLL.test(i.name)) return 'unknown';
  if (i.wcid >= UTL_ITEM_WCIDS[0] && i.wcid <= UTL_ITEM_WCIDS[1]) return { rule: 'item id' };
  if ((i.itemType & 0x1) !== 0) return { rule: 'buffed weapon' };
  // Thrown weapons and launchers: VTClassic passes those with damage, which a listing does not show.
  if ((i.itemType & 0x100) !== 0) return 'unknown';
  return null;
}

export interface LootJudgement {
  wrongLeft: Array<{ corpse: string; item: string; rule: string }>;
  wrongTaken: Array<{ corpse: string; item: string }>;
  takenByRule: Record<string, number>;
}

export function judgeLoot(facts: CorpseFact[], filter: Header['filter'], kitsAtStart = 0): LootJudgement {
  const out: LootJudgement = { wrongLeft: [], wrongTaken: [], takenByRule: {} };
  if (filter === 'none') return out;
  let kits = kitsAtStart;
  for (const c of facts.filter((f) => f.openedAt !== null).sort((a, b) => a.openedAt! - b.openedAt!)) {
    for (const i of c.listed) {
      const taken = c.taken.includes(i);
      const want = filter === 'utl' ? utlWants(i) : starterWants(i, kits);
      if (want === 'unknown') { if (taken) out.takenByRule['scroll (extra)'] = (out.takenByRule['scroll (extra)'] ?? 0) + 1; continue; }
      if (want && !taken) out.wrongLeft.push({ corpse: c.name, item: i.name, rule: want.rule });
      if (!want && taken) out.wrongTaken.push({ corpse: c.name, item: i.name });
      if (want && taken) out.takenByRule[want.rule] = (out.takenByRule[want.rule] ?? 0) + 1;
      if (taken && /healing kit/i.test(i.name)) kits++;
    }
  }
  return out;
}

export function inReach(c: CorpseFact, reach: Header['reach']): boolean {
  if (reach.kind === 'area') return Math.hypot(c.x - reach.x!, c.y - reach.y!) <= reach.meters;
  // 'walk' is judged by the straight line, which a walk is never shorter than.
  return c.firstDist <= reach.meters;
}

/** A kill is owed a loot once this long has passed after it with room to loot. */
const LOOT_OWED_MS = 15_000;
/** Where auto-play rightly leaves corpses alone: the pack down to 2 free slots, or burden at 100%. */
const noRoom = (s: Sample): boolean => s.free <= 2 || s.burden >= 100;

/** Kills in reach that were never opened, although there was room and time for it. */
export function missedCorpses(facts: CorpseFact[], samples: Sample[], reach: Header['reach']): CorpseFact[] {
  const roomSince = (from: number): number => samples.reduce((ms, s, i) => ms + (i > 0 && s.t > from && !noRoom(samples[i - 1]!) ? s.t - samples[i - 1]!.t : 0), 0);
  return facts.filter((c) => c.killedAt !== null && c.openedAt === null && inReach(c, reach) && roomSince(c.killedAt) >= LOOT_OWED_MS);
}

/** Gains while a corpse was open that no listing showed, by guid or (a stack merged into one held) by class id in that corpse. */
export function unmatchedGains(facts: CorpseFact[], gains: Gain[]): Gain[] {
  const listed = new Set(facts.flatMap((c) => c.listed.map((i) => i.guid)));
  return gains.filter((g) => {
    if (listed.has(g.guid)) return false;
    const open = facts.filter((c) => c.openedAt !== null && g.t >= c.openedAt && g.t <= (c.closedAt ?? Infinity) + 2000);
    return open.length > 0 && !open.some((c) => c.listed.some((i) => i.wcid === g.wcid));
  });
}

/** Whether the filter would refuse a thing known only by its gain line: name and class id, no value, type or underlay. */
function refused(g: Gain, filter: Header['filter']): boolean {
  if (filter === 'none' || g.wcid === 0 || g.name === '???') return false;
  const i: ListedItem = { guid: g.guid, name: g.name, wcid: g.wcid, value: 0, burden: 0, itemType: 0, underlay: 0, stack: g.n };
  return (filter === 'utl' ? utlWants(i) : starterWants(i, 0)) === null;
}

/** The raw lines of this run: a recording made before 98fd13805 went on hearing the next case's lines after its run ended. */
const ownRaw = (r: Pick<Recording, 'samples' | 'marks' | 'raw'>): Raw[] => {
  const end = Math.max(r.samples[r.samples.length - 1]?.t ?? 0, r.marks.find((m) => m.what === 'run-end')?.t ?? 0) + 2000;
  return r.raw.filter((x) => x.t <= end);
};
export const pageErrors = (r: Pick<Recording, 'samples' | 'marks' | 'raw'>): string[] => ownRaw(r).filter((x) => x.text.startsWith('pageerror ')).map((x) => x.text);
/** The console errors: every raw line that is not one of the recorder's own kinds. Listed in the report, not judged. */
export const consoleErrors = (r: Pick<Recording, 'samples' | 'marks' | 'raw'>): string[] =>
  [...new Set(ownRaw(r).filter((x) => !/^(\[AC\] |pageerror |engine |state |event )/.test(x.text)).map((x) => x.text))];

/** Heal Self VI, the spell the `forgotten` variant leaves in the client's list and takes from the server. */
const FORGOTTEN_HEAL = 1161;
export const forgottenSends = (r: Pick<Recording, 'samples' | 'marks' | 'raw'>): number =>
  ownRaw(r).filter((x) => new RegExp(`^\\[AC\\] Cast\\w*: .*spellId=${FORGOTTEN_HEAL}\\b`).test(x.text)).length;

const CASE_1_BUFFS = 13;
/** An item spell: it goes on armor, so it shows in no enchantment of the character's, and armor may still have it from before. */
const ITEM_BUFF = /^Impenetrability/;

/**
 * How many of the case's buffs landed: the character's own enchantments seen (or cast on itself), plus the item spell when it was
 * cast, or when the status counted every buff up (the armor still had it, so there was nothing to cast).
 */
export function buffsLanded(r: Pick<Recording, 'header' | 'samples' | 'chat'>): number {
  const own = new Set<string>();
  for (const s of r.samples) for (const [name] of s.buffs) own.add(name);
  let item = false;
  for (const c of r.chat) {
    const m = /^(?:\(\w+\) )?You cast (.+?) on (.+)$/.exec(c.text);
    if (!m) continue;
    if (ITEM_BUFF.test(m[1]!)) item = true;
    else if (/^yourself/.test(m[2]!)) own.add(m[1]!);
  }
  for (const name of own) if (ITEM_BUFF.test(name)) own.delete(name);
  const all = r.header.buffs ?? CASE_1_BUFFS;
  const counted = r.samples.some((s) => s.status.some((l) => Number(/^Buffs: (\d+) up/.exec(l)?.[1] ?? 0) >= all));
  return own.size + (item || counted ? 1 : 0);
}

/** An attack late in the run leaves no time for the rest of the round: 10 s to get the wand back, 4 s a spell. */
function attackedTooLate(samples: Sample[], left: number): boolean {
  const last = samples.filter(attacked).pop();
  return !!last && samples[samples.length - 1]!.t - last.t < 10_000 + left * 4000;
}

/** A weapon user's attacks met with a wand in hand, and what came of each (a caster's wand is its weapon). */
function wandFaults(samples: Sample[]): string[] {
  if (samples[0]?.main?.kind === 'wand') return [];
  const out: string[] = [];
  let since: number | null = null, lastHit = 0;
  for (const s of samples) {
    if (since === null) { if (s.main?.kind === 'wand' && attacked(s)) since = lastHit = s.t; continue; }
    if (s.main && s.main.kind !== 'wand') {
      if (s.t - since > 10_000) out.push(`attacked with the wand in hand: weapon back after ${s1(s.t - since)} s`);
      since = null;
    } else if (attacked(s)) lastHit = s.t;
  }
  if (since !== null && lastHit - since > 10_000) out.push(`attacked with the wand in hand: no weapon back while the fight went on for ${s1(lastHit - since)} s`);
  return out;
}

/** The longest stretch in which nothing moved, fought, opened, cast or was gained. */
export function longestIdleMs(r: Pick<Recording, 'samples' | 'gains' | 'chat'>): number {
  let best = 0, run = 0;
  for (let i = 1; i < r.samples.length; i++) {
    const a = r.samples[i - 1]!, b = r.samples[i]!;
    const moved = Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1]) > 0.3;
    const busy = moved || b.open !== null || b.mon.some((m) => m.attacking) || b.main?.guid !== a.main?.guid || b.mode !== a.mode
      || r.gains.some((g) => g.t > a.t && g.t <= b.t) || r.chat.some((c) => c.t > a.t - 3000 && c.t <= b.t && CAST_LANDED.test(c.text));
    run = busy ? 0 : run + Math.min(GAP_CAP_MS, b.t - a.t);
    best = Math.max(best, run);
  }
  return best;
}

/** What `next` adds to `prev`, two looks at one log that keeps only its last lines: everything after their longest overlap. */
export function newLines(prev: readonly string[], next: readonly string[]): string[] {
  let n = Math.min(prev.length, next.length);
  while (n > 0 && !prev.slice(-n).every((l, i) => l === next[i])) n--;
  return next.slice(n);
}

/**
 * Whether the tool may change this character. It deletes the pack and rewrites the spellbook, so only the sim pool's own
 * characters ("+Simb One" .. "+Simb Eight"): a grant can hand out another test account, whose setup is not ours to lose.
 */
export const poolCharacter = (name: string): boolean => /^\+?Simb (One|Two|Three|Four|Five|Six|Seven|Eight)$/i.test(name);

const attacked = (s: Sample): boolean => s.mon.some((m) => m.attacking);

/** For each time a monster's attack met a wand in hand: seconds until a weapon is in hand again (null: never, in this recording). */
export function attackToWeaponS(samples: Sample[]): Array<number | null> {
  const out: Array<number | null> = [];
  let since: number | null = null;
  for (const s of samples) {
    if (since === null) { if (s.main?.kind === 'wand' && attacked(s)) since = s.t; }
    else if (s.main && s.main.kind !== 'wand') { out.push(Math.round((s.t - since) / 100) / 10); since = null; }
  }
  if (since !== null) out.push(null);
  return out;
}

/** A line that shows a cast of the character's own going out or ending: its spell words, its result, a fizzle. */
const CAST_SEEN = /^\(magic\) (You cast |You say, |Your spell fizzled)|resists your spell|^You cast /i;

/** The longest time in magic mode with no cast seen, counted only while `due` holds. */
export function longestMagicNoCastMs(r: Pick<Recording, 'samples' | 'chat'>, due: (s: Sample) => boolean = () => true): number {
  let best = 0, run = 0;
  for (let i = 1; i < r.samples.length; i++) {
    const a = r.samples[i - 1]!, b = r.samples[i]!;
    const cast = r.chat.some((c) => c.t > a.t && c.t <= b.t && CAST_SEEN.test(c.text));
    run = a.mode !== 'magic' || b.mode !== 'magic' || !due(a) || cast ? 0 : run + Math.min(GAP_CAP_MS, b.t - a.t);
    best = Math.max(best, run);
  }
  return best;
}

/** A cast is due in a buff round, and (the caster case) with a monster near that auto-play has not said it is leaving. */
export const castDue = (caseNo: number) => (s: Sample): boolean => s.status.includes('Buffing')
  || (caseNo === 3 && s.mon.some((m) => m.d <= 20) && !s.status.some((l) => /^Not attacking/.test(l)));

export interface Numbers {
  samples: number; seconds: number; samplesPerSecond: number;
  swaps: number; emptySwaps: number; swapLoop: boolean; wandUnderAttackS: number;
  kills: number; opened: number; secondsKillToClose: number[]; secondsOpenToClose: number[];
  wrongLeft: LootJudgement['wrongLeft']; wrongTaken: LootJudgement['wrongTaken'];
  missed: string[]; lootedOutOfReach: string[]; longestIdleS: number;
  attacked: boolean; attackToWeaponS: Array<number | null>; magicNoCastS: number; magicNoCastDueS: number;
  takenByRule: Record<string, number>; itemsGained: number; slotsFreeStart: number; slotsFreeEnd: number; slotsUsedPerMinute: number;
  unmatched: string[]; buffsLanded: number; pageErrors: number; consoleErrors: string[];
}

const s1 = (ms: number): number => Math.round(ms / 100) / 10;

export function numbers(r: Recording): Numbers {
  const facts = corpses(r);
  const pairs = swapPairs(r);
  const loot = judgeLoot(facts, r.header.filter, r.header.kits ?? 0);
  const first = r.samples[0], last = r.samples[r.samples.length - 1];
  const seconds = first && last ? s1(last.t - first.t) : 0;
  const killed = facts.filter((c) => c.killedAt !== null);
  return {
    samples: r.samples.length, seconds, samplesPerSecond: seconds ? Math.round((r.samples.length / seconds) * 10) / 10 : 0,
    swaps: pairs.length, emptySwaps: idleSwaps(pairs).length, swapLoop: swapLoop(pairs), wandUnderAttackS: s1(wandUnderAttackMs(r.samples)),
    kills: killed.length, opened: facts.filter((c) => c.openedAt !== null).length,
    secondsKillToClose: killed.filter((c) => c.closedAt !== null).map((c) => s1(c.closedAt! - c.killedAt!)),
    secondsOpenToClose: facts.filter((c) => c.openedAt !== null && c.closedAt !== null).map((c) => s1(c.closedAt! - c.openedAt!)),
    wrongLeft: loot.wrongLeft, wrongTaken: loot.wrongTaken,
    missed: missedCorpses(facts, r.samples, r.header.reach).map((c) => c.name),
    lootedOutOfReach: facts.filter((c) => c.openedAt !== null && !inReach(c, r.header.reach)).map((c) => c.name),
    longestIdleS: s1(longestIdleMs(r)),
    attacked: r.samples.some(attacked), attackToWeaponS: attackToWeaponS(r.samples),
    magicNoCastS: s1(longestMagicNoCastMs(r)), magicNoCastDueS: s1(longestMagicNoCastMs(r, castDue(r.header.case))),
    takenByRule: loot.takenByRule, itemsGained: r.gains.length,
    slotsFreeStart: first?.free ?? 0, slotsFreeEnd: last?.free ?? 0,
    slotsUsedPerMinute: first && last && seconds ? Math.round(((first.free - last.free) / seconds) * 600) / 10 : 0,
    unmatched: unmatchedGains(facts, r.gains).map((g) => g.name), buffsLanded: buffsLanded(r),
    pageErrors: pageErrors(r).length, consoleErrors: consoleErrors(r),
  };
}

export interface Verdict { verdict: 'PASS' | 'FAIL' | 'INVALID'; why: string[]; numbers: Numbers }

const statusSeen = (r: Recording, re: RegExp): boolean => r.samples.some((s) => s.status.some((l) => re.test(l)));
/** What the Loot icon's hover text said, a mark each time the case pointed at it. */
export const HOVER_MARK = 'loot hover: ';
/** Null: the hover text read while looting was stopped says why, or this recording never read it (made before the tool did). */
export function hoverFault(marks: readonly Mark[], why: RegExp): string | null {
  const read = marks.filter((m) => m.what.startsWith(HOVER_MARK));
  return read.length === 0 || read.some((m) => why.test(m.what)) ? null : `the Loot icon's hover text never says why looting stopped: ${JSON.stringify(read[0]!.what.slice(HOVER_MARK.length))}`;
}
const markAt = (r: Recording, what: string): number | null => r.marks.find((m) => m.what === what)?.t ?? null;

/** Case 4: the buff whose components the setup leaves out (no life focus), and the two it pays for. */
export const SHORT_BUFF = 'Armor Self I';
export const PAID_BUFFS = ['Strength Self I', 'Invulnerability Self I'];

/** The case's own demands (the design's seven), on top of the shared ones in `verdict`. */
function caseFailures(r: Recording, n: Numbers, facts: CorpseFact[]): { invalid: string[]; fail: string[] } {
  const invalid: string[] = [], fail: string[] = [];
  const first = r.samples[0]!, last = r.samples[r.samples.length - 1]!;
  const lootCases = () => { if (n.kills === 0) invalid.push('nothing was killed, so nothing could be looted'); };
  const weaponBack = () => {
    if (last.main?.guid !== first.main?.guid) fail.push(`the main hand ends with ${last.main?.name ?? 'nothing'}, not ${first.main?.name ?? 'nothing'}`);
    if (last.off?.guid !== first.off?.guid) fail.push(`the off hand ends with ${last.off?.name ?? 'nothing'}, not ${first.off?.name ?? 'nothing'}`);
  };
  switch (r.header.case) {
    case 1: {
      if (last.buffs.length <= first.buffs.length) fail.push(`no buffs went up (${first.buffs.length} before, ${last.buffs.length} after)`);
      const all = r.header.buffs ?? CASE_1_BUFFS;
      if (n.buffsLanded < all) {
        if (!attackedTooLate(r.samples, all - n.buffsLanded)) fail.push(`only ${n.buffsLanded} of ${all} buffs landed`);
        else if (!last.status.some((l) => /\b\d+ to cast\b/.test(l))) fail.push(`${n.buffsLanded} of ${all} buffs landed and the status does not say how many are left`);
      }
      weaponBack();
      if (r.header.variant === 'attacked') {
        const at = markAt(r, 'attack-sent');
        if (at === null || !r.samples.some((s) => s.t >= at && s.mon.some((m) => m.attacking))) invalid.push('no monster attacked in the middle of the round');
      }
      break;
    }
    case 2: {
      lootCases();
      if (n.lootedOutOfReach.length) fail.push(`${n.lootedOutOfReach.length} corpse(s) outside the radius were looted`);
      const names = new Map<string, number>();
      for (const c of facts) if (c.killedAt !== null) names.set(c.name, (names.get(c.name) ?? 0) + 1);
      if (![...names.values()].some((v) => v >= 5)) invalid.push('fewer than five corpses of one name');
      break;
    }
    case 3: {
      lootCases();
      for (const c of facts.filter((f) => f.openedAt !== null && f.killedAt !== null)) {
        const way = r.samples.filter((s) => s.t >= c.killedAt! && s.t <= c.openedAt!);
        let walked = 0;
        for (let i = 1; i < way.length; i++) {
          walked += Math.hypot(way[i]!.pos[0] - way[i - 1]!.pos[0], way[i]!.pos[1] - way[i - 1]!.pos[1]);
          if (way[i - 1]!.pos[2] - way[i]!.pos[2] > 2) fail.push(`a drop of more than 2 m on the way to ${c.name}`);
        }
        // Fighting moves count too, so only a walk far past the limit is the loot's.
        if (walked > r.header.reach.meters * 1.6) fail.push(`${Math.round(walked)} m walked between the kill and the open of ${c.name}`);
      }
      break;
    }
    case 4: {
      if (last.buffs.length <= first.buffs.length) fail.push('none of the few known buffs went up');
      if (r.header.variant === 'short-components') {
        const up = new Set(r.samples.flatMap((s) => s.buffs.map(([name]) => name)));
        if (up.has(SHORT_BUFF)) invalid.push(`nothing was short: ${SHORT_BUFF} was cast`);
        for (const name of PAID_BUFFS) if (!up.has(name)) fail.push(`${name} was not cast, although its components are carried`);
        if (!statusSeen(r, /skipped: not enough components/i)) fail.push('no status line about buffs skipped for components');
        if (n.swaps !== 1 || n.emptySwaps !== 0) fail.push(`${n.swaps} swaps (${n.emptySwaps} with no cast) instead of one with casts`);
      }
      weaponBack();
      break;
    }
    case 5: {
      if (!statusSeen(r, /no wand you can use/i)) fail.push('the status never says there is no wand to use');
      // A wand looted on the way is used, rightly: magic mode is a fault only while no usable one is carried.
      const usable = (s: Sample): boolean => (s.casters ?? []).some((g) => !(r.header.unusable ?? []).includes(g));
      if (r.samples.some((s) => s.mode === 'magic' && !usable(s))) fail.push('magic mode was entered with no usable wand');
      if (n.kills === 0) fail.push('nothing was killed: the fight did not go on');
      break;
    }
    case 6: {
      lootCases();
      const burden = r.header.variant === 'burden';
      const blocked = (s: Sample): boolean => (burden ? s.burden >= 100 : s.free <= 2);
      const startedBlocked = facts.filter((c) => c.openedAt !== null && r.samples.some((s) => s.t === c.openedAt && blocked(s)));
      if (!r.samples.some(blocked)) invalid.push(burden ? 'burden never reached 100%' : 'the pack never got down to 2 free slots');
      if (startedBlocked.length) fail.push(`${startedBlocked.length} corpse(s) were started with no room`);
      const stopped = burden ? /carrying too much/i : /pack is full/i;
      if (!statusSeen(r, stopped)) fail.push('the status never says why looting stopped');
      const hover = hoverFault(r.marks, stopped);
      if (hover) fail.push(hover);
      const room = markAt(r, 'room-made');
      if (room === null) invalid.push('room was never made');
      else if (!facts.some((c) => c.openedAt !== null && c.openedAt > room)) fail.push('looting did not resume after room was made');
      break;
    }
    case 7: {
      lootCases();
      for (const rule of ['item id', 'buffed weapon']) if (!(n.takenByRule[rule]! > 0)) fail.push(`the ${rule} rule took nothing`);
      break;
    }
    default: invalid.push(`unknown case ${r.header.case}`);
  }
  return { invalid, fail };
}

export function verdict(r: Recording): Verdict {
  if (r.samples.length < 2) return { verdict: 'INVALID', why: ['fewer than two samples'], numbers: numbers(r) };
  const n = numbers(r);
  const own = caseFailures(r, n, corpses(r));
  if (r.header.case > 0 && r.samples.every((s) => s.status[0] === 'Auto-play is off.')) own.invalid.push('auto-play never started');
  const fail = [...own.fail];
  if (r.header.filter !== 'none' && n.missed.length) fail.push(`${n.missed.length} corpse(s) in reach were never looted`);
  if (n.pageErrors) fail.push(`${n.pageErrors} page error(s): ${pageErrors(r)[0]!.slice(0, 160)}`);
  if (r.header.variant === 'forgotten') {
    const sends = forgottenSends(r);
    if (sends === 0) own.invalid.push('the forgotten heal was never tried');
    else if (sends > 1) fail.push(`${sends} casts of the forgotten heal were sent`);
  }
  fail.push(...wandFaults(r.samples));
  const unwanted = unmatchedGains(corpses(r), r.gains).filter((g) => refused(g, r.header.filter));
  if (unwanted.length) fail.push(`${unwanted.length} item(s) the rules do not want taken without being listed: ${unwanted.map((g) => g.name).join(', ')}`);
  if (n.swapLoop) fail.push(`wand swap loop: ${n.emptySwaps} swap pairs with no cast`);
  if (n.wrongLeft.length) fail.push(`${n.wrongLeft.length} item(s) left that the rules want`);
  if (n.wrongTaken.length) fail.push(`${n.wrongTaken.length} item(s) taken that the rules do not want`);
  if (n.magicNoCastDueS > 15) fail.push(`cast hang: ${n.magicNoCastDueS} s in magic mode with a cast due and none`);
  if (r.samples.some((s) => s.dead || s.hp[0] <= 0)) own.invalid.push('the character died');
  const invalid = [...Object.entries(r.header.holds).filter(([, v]) => !v).map(([k]) => `setup did not hold: ${k}`), ...own.invalid];
  if (invalid.length) return { verdict: 'INVALID', why: [...invalid, ...fail], numbers: n };
  return { verdict: fail.length ? 'FAIL' : 'PASS', why: fail, numbers: n };
}
