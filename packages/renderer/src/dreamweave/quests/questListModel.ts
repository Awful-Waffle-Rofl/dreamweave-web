/**
 * DreamWeave quest list: the Quest List window's pure view model (sections, order, search, filter pills). No DOM.
 * The input is the whole quest log (`store.fullLog`); the paged view in questLogPanelModel.ts stays as the v1 fallback.
 */
import type { LogEntry, QuestAmounts, QuestReward, QuestSeason } from './questTracker.js';
import { cooldownBriefFor, cooldownTextFor } from './questTrackerPanelModel.js';
import { CLOCK_SHAPES } from './clockIcon.js';

/** A section as the window shows it: the server's `repeatable` group is split into Ready again and On cooldown, and `notStarted` into what can be started and what cannot. */
export type GroupId = 'progress' | 'readyAgain' | 'onCooldown' | 'complete' | 'unavailable' | 'notStarted';

/** Section order, top to bottom. */
export const GROUP_ORDER: readonly GroupId[] = ['progress', 'readyAgain', 'onCooldown', 'complete', 'unavailable', 'notStarted'];
export const GROUP_LABELS: Readonly<Record<GroupId, string>> = {
  progress: 'In progress', readyAgain: 'Ready again', onCooldown: 'On cooldown', complete: 'Complete', unavailable: 'Not available yet', notStarted: 'Not started',
};
/** A header bar's colour and icon (shapes on the 24 px box, stroked in that colour). */
export interface SectionLook { color: string; icon: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> }
const path = (d: string): SectionLook['icon'] => [['path', [['d', d]]]];
export const SECTION_LOOKS: Readonly<Record<GroupId, SectionLook>> = {
  progress: { color: '#e4cc83', icon: path('M7 4.5v15l12-7.5z') },
  readyAgain: { color: '#8fce8a', icon: path('M20 11a8 8 0 1 0-2.3 6.3M20 4.5V11h-6.5') },
  onCooldown: { color: '#a9c3dd', icon: CLOCK_SHAPES },
  complete: { color: '#b9ae8a', icon: path('M4.5 12.5l5 5 10-11') },
  unavailable: { color: '#b9ae8a', icon: path('M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z') },
  notStarted: { color: '#e9e1c8', icon: path('M12 5v14M5 12h14') },
};
/** Every section folds; true is folded. */
export type FoldState = Record<GroupId, boolean>;
export const DEFAULT_FOLDS: Readonly<FoldState> = { progress: false, readyAgain: false, onCooldown: false, complete: true, unavailable: true, notStarted: false };
/**
 * Whether a section is folded. While it is held open (a search, or a Not available pill for that section) it is open whatever was saved,
 * unless the player folded it since; otherwise the saved state stands.
 */
export function sectionFolded(savedFolded: boolean, heldOpen: boolean, foldedWhileHeld: boolean): boolean {
  return heldOpen ? foldedWhileHeld : savedFolded;
}
/** The two cases that hold a section open. */
export const isHeldOpen = (g: GroupId, search: string, reasons: readonly ReasonChoice[]): boolean => search.trim() !== '' || (g === 'unavailable' && reasons.length > 0);

export type RepeatChoice = 'once' | 'repeatable';
export type ReasonChoice = 'level' | 'locked' | 'season';
export const REPEAT_CHOICES: ReadonlyArray<{ id: RepeatChoice; label: string }> = [{ id: 'once', label: 'One-time' }, { id: 'repeatable', label: 'Repeatable' }];
export const REASON_CHOICES: ReadonlyArray<{ id: ReasonChoice; label: string }> = [{ id: 'level', label: 'Level too high' }, { id: 'locked', label: 'Locked' }, { id: 'season', label: 'Out of season' }];

export type ListOrder = 'suggested' | 'rec' | 'xp' | 'luminance' | 'stamps' | 'mmds';
export const ORDER_CHOICES: ReadonlyArray<{ id: ListOrder; label: string }> = [
  { id: 'suggested', label: 'Suggested' }, { id: 'rec', label: 'Rec level' }, { id: 'xp', label: 'XP' }, { id: 'luminance', label: 'Luminance' }, { id: 'stamps', label: 'Stamps' }, { id: 'mmds', label: 'MMDs' },
];
/** Whether an order sorts by what quests pay, which only a v11 server says. */
export const isAmountOrder = (o: ListOrder): boolean => o !== 'suggested' && o !== 'rec';
/** Note value of one MMD (a 250,000 trade note). */
export const MMD_VALUE = 250_000;

/** The amount an order sorts by; 0 with no amounts yet, and always 0 for an order that is not by amount. */
export function amountOf(a: QuestAmounts | undefined, order: ListOrder): number {
  if (!a || !isAmountOrder(order)) return 0;
  return order === 'xp' ? a.xp : order === 'luminance' ? a.luminance : order === 'stamps' ? a.stamps : a.noteValue;
}
const oneDecimal = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 1 });
/** The amount as a row shows it, or null when there is nothing to show. */
export function amountText(a: QuestAmounts | undefined, order: ListOrder): string | null {
  const n = amountOf(a, order);
  if (!a || n <= 0) return null;
  const upTo = (flag: boolean): string => (flag ? 'up to ' : '');
  switch (order) {
    case 'xp': return `${upTo(a.xpUpTo)}${n >= 999_950 ? `${oneDecimal(n / 1e6)}M` : n >= 1000 ? `${oneDecimal(n / 1000)}K` : n} XP`;
    case 'luminance': return `${upTo(a.luminanceUpTo)}${n.toLocaleString('en-US')} luminance`;
    case 'stamps': return `${n} ${n === 1 ? 'stamp' : 'stamps'}`;
    default: {
      const mmds = n / MMD_VALUE;
      if (mmds < 0.1) return 'under 0.1 MMD'; // already an upper bound: no "up to"
      const text = oneDecimal(mmds);
      return `${upTo(a.notesUpTo)}${text} ${text === '1' ? 'MMD' : 'MMDs'}`;
    }
  }
}
export const LIST_LOADING_TEXT = 'Loading quests...';
export const LIST_STALLED_TEXT = 'Still loading - the server is busy';
export const LIST_EMPTY_TEXT = 'No quests to show.';

/**
 * The reward-type filter. Bit positions are the server's QuestRewardCategory (frozen; ACE Source/ACE.Server/QuestStatus/QuestRewardCategory.cs).
 * A catalog entry's `categories` is a mask of these bits, 0 while the reward is Pending or Unknown.
 */
export const RewardBit = {
  HeavyWeapon: 0, LightWeapon: 1, FinesseWeapon: 2, TwoHandedWeapon: 3, MissileWeapon: 4, Caster: 5, Shield: 6,
  Head: 7, Chest: 8, Arms: 9, Hands: 10, Legs: 11, Feet: 12, Clothing: 13, Cloak: 14,
  Ring: 15, Bracelet: 16, Necklace: 17, Trinket: 18, Sigil: 19,
  Xp: 20, Luminance: 21, Skill: 22, Currency: 23, Key: 24, RandomLoot: 25, Title: 26, Consumable: 27, OtherItem: 28,
} as const;
/** Every defined bit; a saved mask is clipped to it. */
export const REWARD_MASK_ALL = 0x1fffffff;
export interface RewardChip { label: string; bit: number }
export interface RewardGroup { id: string; label: string; chips: readonly RewardChip[] }
const chip = (label: string, bit: number): RewardChip => ({ label, bit });
export const REWARD_GROUPS: readonly RewardGroup[] = [
  { id: 'weapons', label: 'Weapons', chips: [chip('Heavy', RewardBit.HeavyWeapon), chip('Light', RewardBit.LightWeapon), chip('Finesse', RewardBit.FinesseWeapon),
    chip('Two-handed', RewardBit.TwoHandedWeapon), chip('Missile', RewardBit.MissileWeapon), chip('Caster', RewardBit.Caster), chip('Shield', RewardBit.Shield)] },
  { id: 'armor', label: 'Armor', chips: [chip('Head', RewardBit.Head), chip('Chest', RewardBit.Chest), chip('Arms', RewardBit.Arms), chip('Hands', RewardBit.Hands),
    chip('Legs', RewardBit.Legs), chip('Feet', RewardBit.Feet), chip('Clothing', RewardBit.Clothing), chip('Cloak', RewardBit.Cloak)] },
  { id: 'jewelry', label: 'Jewelry', chips: [chip('Ring', RewardBit.Ring), chip('Bracelet', RewardBit.Bracelet), chip('Necklace', RewardBit.Necklace), chip('Trinket', RewardBit.Trinket)] },
  { id: 'progress', label: 'Progress', chips: [chip('XP', RewardBit.Xp), chip('Luminance', RewardBit.Luminance), chip('Skill', RewardBit.Skill), chip('Title', RewardBit.Title)] },
  { id: 'other', label: 'Other', chips: [chip('Currency', RewardBit.Currency), chip('Key', RewardBit.Key), chip('Random loot', RewardBit.RandomLoot),
    chip('Consumable', RewardBit.Consumable), chip('Sigil', RewardBit.Sigil), chip('Other item', RewardBit.OtherItem)] },
];
export const bitMask = (bit: number): number => (1 << bit) >>> 0;
export const groupMask = (g: RewardGroup): number => g.chips.reduce((m, c) => (m | bitMask(c.bit)) >>> 0, 0);
/** Number of chips on in a mask. */
export function rewardMaskCount(mask: number): number {
  let n = 0;
  for (let m = (mask & REWARD_MASK_ALL) >>> 0; m !== 0; m >>>= 1) n += m & 1;
  return n;
}
/** A row passes when it shares a bit with the selection; mask 0 (unknown reward) passes only while nothing is selected. */
export const passesRewardMask = (categories: number | undefined, selected: number): boolean => selected === 0 || (((categories ?? 0) & selected) >>> 0) !== 0;
export const NO_REWARD_MATCH_TEXT = 'No open quests match the reward filter.';

export interface ListPrefs { rewardMask: number; repeat: readonly RepeatChoice[]; reasons: readonly ReasonChoice[]; folded: Readonly<FoldState>; order: ListOrder }
export const DEFAULT_LIST_PREFS: ListPrefs = { rewardMask: 0, repeat: [], reasons: [], folded: DEFAULT_FOLDS, order: 'suggested' };
/** The version of the saved object. One without it was written whole on any click, so only its reward filter is kept. */
export const LIST_PREFS_VERSION = 2;

function parseRewardMask(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? (v & REWARD_MASK_ALL) >>> 0 : 0;
}

/** The known ids of a saved list, each once, in the choices' order. */
const parseChoices = <T extends string>(v: unknown, known: ReadonlyArray<{ id: T }>): T[] => (Array.isArray(v) ? known.map((c) => c.id).filter((id) => v.includes(id)) : []);

/** A saved choice, read defensively. */
export function parseListPrefs(raw: string | null): ListPrefs {
  try {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    if (!o || typeof o !== 'object') return { ...DEFAULT_LIST_PREFS };
    const kept: ListPrefs = { ...DEFAULT_LIST_PREFS, rewardMask: parseRewardMask(o.rewardMask) };
    if (o.v !== LIST_PREFS_VERSION) return kept;
    const saved = (o.folded && typeof o.folded === 'object' ? o.folded : {}) as Record<string, unknown>;
    const folded = { ...DEFAULT_FOLDS };
    for (const g of GROUP_ORDER) if (typeof saved[g] === 'boolean') folded[g] = saved[g] as boolean;
    return {
      ...kept, folded, repeat: parseChoices(o.repeat, REPEAT_CHOICES), reasons: parseChoices(o.reasons, REASON_CHOICES),
      order: ORDER_CHOICES.find((c) => c.id === o.order)?.id ?? kept.order,
    };
  } catch { return { ...DEFAULT_LIST_PREFS }; }
}

/** The saved form of the choices. */
export function serializeListPrefs(p: ListPrefs): string {
  return JSON.stringify({ v: LIST_PREFS_VERSION, ...p });
}

export interface ListOptions {
  /** 0 when unknown: nothing counts as above level then. */
  playerLevel: number;
  /** The tracker's quest ('' when none); undefined trusts each entry's own primary flag. */
  trackedId?: string;
  /** The estimated server clock, unix seconds. */
  serverNowUnix: number;
  /** Reward-type filter (bits of RewardBit): a row passes when its categories share a bit; 0 or absent: no filter. */
  rewardMask?: number;
  /** Show only these kinds (any of them); empty or absent: no filter. An unknown kind matches neither. */
  repeat?: readonly RepeatChoice[];
  /** Show only Not available yet rows with any of these reasons; empty or absent: no filter. */
  reasons?: readonly ReasonChoice[];
  /** How each section but On cooldown is sorted. Absent: Suggested. */
  order?: ListOrder;
  /** The saved fold state. Absent: open. */
  folded?: Partial<FoldState>;
  /** The sections a header click folded while a search or a Not available pill held them open. */
  foldedWhileHeld?: ReadonlySet<GroupId>;
  search: string;
}

export interface ListRowView {
  questId: string;
  title: string;
  tracked: boolean;
  exclusive: boolean;
  subText: string;
  /** The amount of the chosen order, at the start of the sub line (it stands in for "Ready to start", "In progress" and "Completed"); null otherwise. */
  amountText: string | null;
  /** "Lv 12+", or null when levelMin is 0. */
  pillText: string | null;
  pillRed: boolean;
  /** "Rec 80", or "Rec 20-80" for a range; null when there is no recommended level (and on v1/v2). Never red. */
  recText: string | null;
  /** The list is sorted by the recommended level and this row has one: its pill is gold. */
  recOrdered: boolean;
  dim: boolean;
  onCooldown: boolean;
  /** A row of the On cooldown section: one line, the name and the time left. */
  compact: boolean;
  /** "11d 6h", "14h 5m", "42m", "<1m", or "On cooldown" with no time; null when not on cooldown. */
  cooldownBrief: string | null;
  /** Ready in under an hour. */
  cooldownSoon: boolean;
  /** When the cooldown ends, unix seconds; 0 when unknown or not on cooldown. */
  readyAtUnix: number;
  /** "Ready today, 4:42 PM" in the player's local time; null without a time. */
  readyAtText: string | null;
  canTrack: boolean;
  /** v4: Locked for this character (and not Complete); the row is dimmed, shows its reason and has no Track button. */
  locked: boolean;
  /** v5: OutOfSeason for this character (and not Complete); the row is dimmed, shows its season text and has no Track button. */
  outOfSeason: boolean;
  /** v3 only: the guide's reward lines (at most 4), shown under the row. Empty on v1/v2. */
  rewardLines: string[];
  /** v3 only: a short note from the reward flags ('Chance', 'Pick one', ...), or null. */
  rewardHint: string | null;
  /** v3 only: what to say instead of lines when the summary is Pending ('Reward being worked out') or Unknown ('Reward not listed'); null otherwise. */
  rewardNote: string | null;
}

/** The depth cap of the first-open walk (the server's QuestPrerequisites.MaxDepth). */
export const MAX_PREREQ_DEPTH = 8;
/** Sub text of a locked row that has no requiresGuides link in the catalog. */
export const LOCKED_NO_LINK_TEXT = 'Locked';
/** After "Ready to start" or "In progress" on a quest that can be done only once. */
export const ONE_TIME_NOTE = ', one-time';

/** A locked row: the server said so (status bit6) and the quest is not Complete; a finished quest is never shown as locked. */
export const isLockedRow = (e: LogEntry): boolean => e.locked === true && !e.complete;

/**
 * The reason a locked row shows (design 4.1): `Requires: <direct title>`, plus ` - start with <first open title>` when the first open link
 * is further back than the direct one. Mirrors the server walk (QuestPrerequisites.cs) over the whole catalog: file order, skip missing /
 * visited / Complete, recurse into Locked, depth cap 8. The client never recomputes Locked: it reads each entry's `locked` flag.
 */
export function lockedReason(e: LogEntry, byId: ReadonlyMap<string, LogEntry>): string {
  const find = (id: string): LogEntry | undefined => byId.get(id.toLowerCase());
  const linked = (x: LogEntry): LogEntry[] => (x.requiresGuides ?? []).map(find).filter((p): p is LogEntry => p !== undefined);
  const inCatalog = linked(e);
  const direct = inCatalog.find((p) => !p.complete) ?? inCatalog[0];
  if (!direct) return LOCKED_NO_LINK_TEXT;
  const firstOpen = (x: LogEntry, visited: ReadonlySet<string>, depth: number): LogEntry | null => {
    if (depth >= MAX_PREREQ_DEPTH) return null;
    for (const p of linked(x)) {
      const pid = p.questId.toLowerCase();
      if (visited.has(pid) || p.complete) continue;
      if (p.locked === true) {
        const r = firstOpen(p, new Set(visited).add(pid), depth + 1);
        if (r) return r;
        continue;
      }
      return p;
    }
    return null;
  };
  const first = firstOpen(e, new Set([e.questId.toLowerCase()]), 0);
  const base = `Requires: ${direct.title}`;
  return first && first.questId.toLowerCase() !== direct.questId.toLowerCase() ? `${base} - start with ${first.title}` : base;
}

/** A seasonal row the server marked OutOfSeason (status bit7) and that is not Complete; a finished quest is never shown as out of season. */
export const isOutOfSeasonRow = (e: LogEntry): boolean => e.outOfSeason === true && !e.complete;

/** Fixed UTC-5 offset (retail stamps its windows at Eastern calendar-day boundaries); not a time-zone id, so every host agrees. */
const SEASON_UTC_OFFSET_SEC = -5 * 3600;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
/** quest-tracker-v5.md "Date label": `MMM d` of a UTC unix time at UTC-5, English month abbreviation, day unpadded. */
export function seasonDateLabel(unix: number): string {
  const d = new Date((unix + SEASON_UTC_OFFSET_SEC) * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
export type SeasonPhase = 'upcoming' | 'open' | 'ended' | 'none';
/** The same check the generator uses: before the start is upcoming, after the end is ended (the end second itself is still open). */
export function seasonPhase(nowUnix: number, window: QuestSeason['window']): SeasonPhase {
  if (!window) return 'none';
  return nowUnix < window.startUnix ? 'upcoming' : nowUnix > window.endUnix ? 'ended' : 'open';
}
/**
 * The row text of a seasonal, not-Complete entry (quest-tracker-v5.md "Phrases", the only phrase table). `outOfSeason` is the server's bit,
 * never recomputed here; only the date text comes from the window and `nowUnix` (the header clock).
 */
export function seasonRowText(season: QuestSeason, outOfSeason: boolean, nowUnix: number): string {
  const phase = seasonPhase(nowUnix, season.window);
  if (outOfSeason) {
    if (phase === 'upcoming') return `Out of season - returns ${seasonDateLabel(season.window!.startUnix)}`;
    return phase === 'open' ? 'Out of season - event not running' : 'Out of season - not scheduled';
  }
  return phase === 'open' ? `Seasonal until ${seasonDateLabel(season.window!.endUnix)}` : 'Seasonal';
}

export const REWARD_PENDING_TEXT = 'Reward being worked out';
export const REWARD_UNKNOWN_TEXT = 'Reward not listed';

/**
 * The hint under a row's reward lines, from the summary's flags. Random (a probability roll or random loot) reads 'Chance';
 * a line that starts "One of" (the server's pick-list lines) reads 'Pick one' (both can show); Varies and Partial add what they warn about.
 * The server sends no flag for a pick-list, so that one comes from the line text.
 */
export function rewardHintOf(r: QuestReward): string | null {
  if (r.status !== 'derived') return null;
  const parts: string[] = [];
  if (r.random) parts.push('Chance');
  if (r.lines.some((l) => l.startsWith('One of'))) parts.push('Pick one');
  if (r.varies) parts.push('Varies by player');
  if (r.partial) parts.push('May give more');
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** The recommended-level pill: `levelRec` alone, or the range up to `levelRecMax` when that is above it. */
export function recommendedText(e: LogEntry): string | null {
  const low = e.levelRec ?? 0;
  if (low <= 0) return null;
  const top = e.levelRecMax ?? 0;
  return top > low ? `Rec ${low}-${top}` : `Rec ${low}`;
}

/** `rows` are all there while `folded` (the header counts them and the clock keeps running); the window just does not draw them. */
export interface ListGroupView {
  id: GroupId;
  label: string;
  count: number;
  rows: ListRowView[];
  folded: boolean;
  /** On cooldown only: the short time of the soonest quest back; null when it has no known time. */
  soonestText: string | null;
}

export interface ListView {
  playerLevel: number;
  /** The sections with rows, in order. */
  groups: ListGroupView[];
  /** Quests that match the search but are left out by a filter; 0 while the search box is empty. */
  hiddenMatches: number;
}

export const hiddenMatchesText = (n: number): string => (n === 1 ? '1 more match is hidden by your filters.' : `${n} more matches are hidden by your filters.`);

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
/** When a cooldown ends, in the player's local time: today, tomorrow, a weekday within 7 days, else the date. */
export function readyAtText(readyUnix: number, nowUnix: number): string {
  const at = new Date(readyUnix * 1000);
  const now = new Date(nowUnix * 1000);
  // Calendar days apart, counted on the local dates (a daylight-saving change does not move them).
  const dayNumber = (d: Date): number => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
  const days = dayNumber(at) - dayNumber(now);
  const day = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? WEEKDAYS[at.getDay()] : `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  const h = at.getHours();
  return `Ready ${day}, ${h % 12 || 12}:${String(at.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export function matchesSearch(title: string, search: string): boolean {
  const q = search.trim().toLowerCase();
  return q === '' || title.toLowerCase().includes(q);
}

/** Whether a quest can be done more than once. A v1 `unknown` kind counts only when the entry shows that it repeats. */
export function isRepeatableEntry(e: LogEntry): boolean {
  if (e.kind === 'unknown') return e.group === 'repeatable' || e.cooldown || e.availableAtUnix > 0;
  return e.kind === 'daily' || e.kind === 'repeatable';
}

/** The one cooldown test, shared by the row and its group: at the second the timer ends the quest is no longer on cooldown. */
const isOnCooldown = (e: LogEntry, serverNowUnix: number): boolean => e.cooldown && (e.availableAtUnix <= 0 || e.availableAtUnix - serverNowUnix > 0);

export function groupOf(e: LogEntry): NonNullable<LogEntry['group']> {
  if (e.group) return e.group; // v3: the server computed it with this same rule
  // A v1 server sends kind 'unknown': only a completed quest with a cooldown is known to repeat; the rest count as done.
  if (e.complete && e.kind === 'unknown') return e.cooldown || e.availableAtUnix > 0 ? 'repeatable' : 'complete';
  if (e.complete) return e.maxSolvesReached || e.kind === 'once' ? 'complete' : 'repeatable';
  return e.started ? 'progress' : 'notStarted';
}

export function buildListView(entries: readonly LogEntry[], o: ListOptions): ListView {
  const lvl = o.playerLevel;
  const above = (e: LogEntry): boolean => lvl > 0 && e.levelMin > lvl;
  const trackedOf = (e: LogEntry): boolean => (o.trackedId === undefined ? e.primary : e.questId === o.trackedId);
  const reasonsOf = (e: LogEntry): ReasonChoice[] => [
    ...(above(e) ? ['level' as const] : []), ...(isLockedRow(e) ? ['locked' as const] : []), ...(isOutOfSeasonRow(e) ? ['season' as const] : []),
  ];
  const viewGroupOf = (e: LogEntry): GroupId => {
    const g = groupOf(e);
    if (g === 'notStarted') return reasonsOf(e).length > 0 && !trackedOf(e) ? 'unavailable' : g; // the tracked quest is never tucked away
    if (g !== 'repeatable') return g;
    if (!isRepeatableEntry(e)) return 'complete'; // a one-time quest never joins the repeat groups
    return isOnCooldown(e, o.serverNowUnix) ? 'onCooldown' : 'readyAgain';
  };
  // Any choice within one group of pills, every group across them. The tracked quest stays whatever the pills say.
  const rmask = o.rewardMask ?? 0;
  const repeat = o.repeat ?? [];
  const reasons = o.reasons ?? [];
  const passesRepeat = (e: LogEntry): boolean => repeat.length === 0
    || (repeat.includes('once') && e.kind === 'once') || (repeat.includes('repeatable') && (e.kind === 'daily' || e.kind === 'repeatable'));
  const passesReasons = (e: LogEntry): boolean => reasons.length === 0 || (viewGroupOf(e) === 'unavailable' && reasonsOf(e).some((r) => reasons.includes(r)));
  const visible = entries.filter((e) => matchesSearch(e.title, o.search) && (trackedOf(e) || (passesRepeat(e) && passesReasons(e) && passesRewardMask(e.categories, rmask))));
  // The walk reads the whole catalog, not the filtered rows (a hidden or searched-out prerequisite still names the reason).
  const byId = new Map<string, LogEntry>();
  for (const e of entries) byId.set(e.questId.toLowerCase(), e);

  const order = o.order ?? 'suggested';
  const rowOf = (e: LogEntry, g: GroupId): ListRowView => {
    const tracked = trackedOf(e);
    const left = e.availableAtUnix - o.serverNowUnix;
    const onCooldown = isOnCooldown(e, o.serverNowUnix);
    const isAbove = above(e);
    const locked = isLockedRow(e);
    const outOfSeason = isOutOfSeasonRow(e);
    let subText: string;
    if (onCooldown) subText = cooldownTextFor(true, e.availableAtUnix, o.serverNowUnix)!;
    else if (e.complete) subText = 'Completed';
    else if (locked) subText = lockedReason(e, byId);
    else if (outOfSeason) subText = seasonRowText(e.season ?? {}, true, o.serverNowUnix);
    else if (isAbove) subText = `Requires level ${e.levelMin}`;
    else if (e.season && !e.started) subText = seasonRowText(e.season, false, o.serverNowUnix);
    else subText = `${e.started ? 'In progress' : 'Ready to start'}${e.kind === 'once' ? ONE_TIME_NOTE : ''}`;
    const amount = g === 'onCooldown' ? null : amountText(e.amounts, order);
    // The amount stands in for the plain status words; a reason, a season, a cooldown sentence and "one-time" stay after it.
    if (amount !== null) subText = subText.replace(/^(Ready to start|In progress|Completed)(, |$)/, '');
    return {
      questId: e.questId, title: e.title, tracked, exclusive: e.exclusive, subText, amountText: amount,
      pillText: e.levelMin > 0 ? `Lv ${e.levelMin}+` : null, pillRed: isAbove, recText: recommendedText(e), recOrdered: order === 'rec' && g !== 'onCooldown' && recommendedText(e) !== null, dim: isAbove || locked || outOfSeason, onCooldown, locked, outOfSeason,
      canTrack: !tracked && g !== 'complete' && !onCooldown && !isAbove && !locked && !outOfSeason,
      compact: g === 'onCooldown',
      cooldownBrief: cooldownBriefFor(onCooldown, e.availableAtUnix, o.serverNowUnix),
      cooldownSoon: onCooldown && e.availableAtUnix > 0 && left < 3600,
      readyAtUnix: onCooldown && e.availableAtUnix > 0 ? e.availableAtUnix : 0,
      readyAtText: onCooldown && e.availableAtUnix > 0 ? readyAtText(e.availableAtUnix, o.serverNowUnix) : null,
      rewardLines: e.reward && e.reward.status === 'derived' ? e.reward.lines.slice(0, 4) : [],
      rewardHint: e.reward ? rewardHintOf(e.reward) : null,
      rewardNote: e.reward?.status === 'pending' ? REWARD_PENDING_TEXT : e.reward?.status === 'unknown' ? REWARD_UNKNOWN_TEXT : null,
    };
  };

  const buckets = new Map<GroupId, LogEntry[]>(GROUP_ORDER.map((g) => [g, []]));
  for (const e of visible) buckets.get(viewGroupOf(e))!.push(e);
  const cmp = (a: LogEntry, b: LogEntry): number =>
    Number(trackedOf(b)) - Number(trackedOf(a)) || Number(isLockedRow(a) || isOutOfSeasonRow(a)) - Number(isLockedRow(b) || isOutOfSeasonRow(b)) || Number(b.eligible) - Number(a.eligible) || a.levelMin - b.levelMin
    || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
  // On cooldown: the soonest back first, an unknown time last; equal times keep the usual order.
  const backAt = (e: LogEntry): number => (e.availableAtUnix > 0 ? e.availableAtUnix : Number.MAX_SAFE_INTEGER);
  const soonest = (a: LogEntry, b: LogEntry): number => backAt(a) - backAt(b) || cmp(a, b);
  // Ready again: the tracked quest, then the most recently completed; no completion time goes last. With none at all this is the usual order.
  const doneAt = (e: LogEntry): number => e.completedAtUnix ?? 0;
  const latest = (a: LogEntry, b: LogEntry): number => Number(trackedOf(b)) - Number(trackedOf(a)) || doneAt(b) - doneAt(a) || cmp(a, b);
  // Another order: the tracked quest, then the highest (none goes last), ties as Suggested has them. On cooldown stays soonest first.
  // Rec level goes by the low end, then the top of a range; a quest with no recommended level counts as neither.
  const recLow = (e: LogEntry): number => e.levelRec ?? 0;
  const recTop = (e: LogEntry): number => (recLow(e) > 0 ? e.levelRecMax ?? 0 : 0);
  const higher = (a: LogEntry, b: LogEntry): number => (order === 'rec' ? recLow(b) - recLow(a) || recTop(b) - recTop(a) : amountOf(b.amounts, order) - amountOf(a.amounts, order));
  const byOrder = (base: (a: LogEntry, b: LogEntry) => number) => (order === 'suggested' ? base
    : (a: LogEntry, b: LogEntry): number => Number(trackedOf(b)) - Number(trackedOf(a)) || higher(a, b) || base(a, b));
  const groups: ListGroupView[] = [];
  for (const g of GROUP_ORDER) {
    const list = buckets.get(g)!.slice().sort(g === 'onCooldown' ? soonest : byOrder(g === 'readyAgain' ? latest : cmp));
    if (list.length === 0) continue;
    const rows = list.map((e) => rowOf(e, g));
    const folded = sectionFolded(o.folded?.[g] === true, isHeldOpen(g, o.search, reasons), o.foldedWhileHeld?.has(g) === true);
    const soonestText = g === 'onCooldown' && rows[0].readyAtUnix > 0 ? rows[0].cooldownBrief : null;
    groups.push({ id: g, label: GROUP_LABELS[g], count: list.length, rows, folded, soonestText });
  }
  const matching = o.search.trim() === '' ? 0 : entries.filter((e) => matchesSearch(e.title, o.search)).length;
  return { playerLevel: lvl, groups, hiddenMatches: matching === 0 ? 0 : matching - visible.length };
}

/**
 * Random under a reward filter on a session below wire v7 (a v7 server picks itself, op 11): one quest id picked uniformly among the rows the Track button would accept (the row's own `canTrack`, so a repeatable
 * whose cooldown has elapsed counts and an out-of-season, locked, above-level, on-cooldown or Complete-group row does not), not already tracked, and passing the
 * search and the reward mask. The rows come from buildListView, so the eligibility is never re-implemented here.
 * `rng` returns [0, 1). Null when none qualify. Known and accepted: the server refuses Track for a guide with `untrackOnLeave` while the player is
 * outside its area (TrainingAcademy only); such a pick is refused server-side like a click on that row's Track button.
 */
export function pickFilteredRandom(entries: readonly LogEntry[], o: ListOptions, rng: () => number = Math.random): string | null {
  // The die knows the search text and the reward mask only, so the other pills are left off here.
  const v = buildListView(entries, { ...o, repeat: [], reasons: [], order: 'suggested' });
  const pool = v.groups.flatMap((g) => g.rows).filter((r) => r.canTrack && !r.tracked).map((r) => r.questId);
  if (pool.length === 0) return null;
  return pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))];
}
