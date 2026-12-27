/**
 * DreamWeave quest list: the Quest List window's pure view model (tabs, groups, sort, search, level filter). No DOM.
 * The input is the whole quest log (`store.fullLog`); the paged view in questLogPanelModel.ts stays as the v1 fallback.
 */
import type { LogEntry, QuestReward, QuestSeason } from './questTracker.js';

export type ListTab = 'permanent' | 'daily';
/** A group as the window shows it: the server's `repeatable` group is split into Ready again and On cooldown here. */
export type GroupId = 'progress' | 'readyAgain' | 'notStarted' | 'onCooldown' | 'complete';

/** Group order, top to bottom, on both tabs. */
export const GROUP_ORDER: readonly GroupId[] = ['progress', 'readyAgain', 'notStarted', 'onCooldown', 'complete'];
export const GROUP_LABELS: Readonly<Record<GroupId, string>> = {
  progress: 'In progress', readyAgain: 'Ready again', notStarted: 'Not started', onCooldown: 'On cooldown', complete: 'Complete',
};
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

/** `hideOutOfSeason` is optional (v5): absent reads as false, and a saved choice without it parses to an object without it. */
export interface ListPrefs { tab: ListTab; hideAbove: boolean; hideLocked: boolean; hideOutOfSeason?: boolean; rewardMask: number }
export const DEFAULT_LIST_PREFS: ListPrefs = { tab: 'permanent', hideAbove: false, hideLocked: false, rewardMask: 0 };

function parseRewardMask(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? (v & REWARD_MASK_ALL) >>> 0 : 0;
}

/** A saved choice, read defensively. */
export function parseListPrefs(raw: string | null): ListPrefs {
  try {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    if (!o || typeof o !== 'object') return { ...DEFAULT_LIST_PREFS };
    return { tab: o.tab === 'daily' ? 'daily' : 'permanent', hideAbove: o.hideAbove === true, hideLocked: o.hideLocked === true, ...(o.hideOutOfSeason === true ? { hideOutOfSeason: true } : {}), rewardMask: parseRewardMask(o.rewardMask) };
  } catch { return { ...DEFAULT_LIST_PREFS }; }
}

export interface ListOptions {
  /** 0 when unknown: nothing counts as above level then. */
  playerLevel: number;
  /** The tracker's quest ('' when none); undefined trusts each entry's own primary flag. */
  trackedId?: string;
  /** The estimated server clock, unix seconds. */
  serverNowUnix: number;
  tab: ListTab;
  hideAbove: boolean;
  /** Leave out rows the server marked Locked (a Complete row is never locked). Absent: false. */
  hideLocked?: boolean;
  /** v5: leave out rows the server marked OutOfSeason (a Complete row never is). The tracked row stays. Absent: false. */
  hideOutOfSeason?: boolean;
  /** Reward-type filter (bits of RewardBit): a row passes when its categories share a bit; 0 or absent: no filter. The tracked row always stays. */
  rewardMask?: number;
  showCompleted: boolean;
  search: string;
}

export interface ListRowView {
  questId: string;
  title: string;
  tracked: boolean;
  exclusive: boolean;
  subText: string;
  /** "Lv 12+", or null when levelMin is 0. */
  pillText: string | null;
  pillRed: boolean;
  /** "Rec 80", or "Rec 20-80" for a range; null when there is no recommended level (and on v1/v2). Never red. */
  recText: string | null;
  dim: boolean;
  onCooldown: boolean;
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

export interface ListGroupView { id: GroupId; label: string; count: number; rows: ListRowView[] }

export interface ListView {
  playerLevel: number;
  /** Visible rows per tab: the `permanent` tab holds one-time quests, the `daily` tab every repeatable one (the ids are the saved prefs'). */
  oneTimeCount: number;
  repeatableCount: number;
  /** The groups of the selected tab with rows to show, in order; the Complete group is left out while collapsed. */
  groups: ListGroupView[];
  /** Complete-group size on the selected tab (after search and level filters): the button's {n}. */
  completedCount: number;
  showCompleted: boolean;
}

export function matchesSearch(title: string, search: string): boolean {
  const q = search.trim().toLowerCase();
  return q === '' || title.toLowerCase().includes(q);
}

/** Whether a quest can be done more than once (the Repeatable tab). A v1 `unknown` kind counts only when the entry shows that it repeats. */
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

/** "{d}d {h}h" from a day up, else "{h}h {m}m" (a started minute counts). */
export function remainingText(sec: number): string {
  const total = Math.max(1, Math.ceil(sec / 60));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m}m`;
}

export function buildListView(entries: readonly LogEntry[], o: ListOptions): ListView {
  const lvl = o.playerLevel;
  const above = (e: LogEntry): boolean => lvl > 0 && e.levelMin > lvl;
  const trackedOf = (e: LogEntry): boolean => (o.trackedId === undefined ? e.primary : e.questId === o.trackedId);
  // Hide locked never hides the tracked quest (a guide that locks while tracked is not auto-untracked, and the player must still see it).
  // The reward filter keeps the tracked row for the same reason.
  const rmask = o.rewardMask ?? 0;
  const visible = entries.filter((e) => matchesSearch(e.title, o.search) && !(o.hideAbove && above(e)) && !(o.hideLocked === true && isLockedRow(e) && !trackedOf(e))
    && !(o.hideOutOfSeason === true && isOutOfSeasonRow(e) && !trackedOf(e))
    && (passesRewardMask(e.categories, rmask) || trackedOf(e)));
  // The walk reads the whole catalog, not the filtered rows (a hidden or searched-out prerequisite still names the reason).
  const byId = new Map<string, LogEntry>();
  for (const e of entries) byId.set(e.questId.toLowerCase(), e);
  const mine = visible.filter((e) => (o.tab === 'daily') === isRepeatableEntry(e));

  const rowOf = (e: LogEntry, g: GroupId): ListRowView => {
    const tracked = trackedOf(e);
    const left = e.availableAtUnix - o.serverNowUnix;
    const onCooldown = isOnCooldown(e, o.serverNowUnix);
    const isAbove = above(e);
    const locked = isLockedRow(e);
    const outOfSeason = isOutOfSeasonRow(e);
    let subText: string;
    if (onCooldown) subText = e.availableAtUnix <= 0 ? 'On cooldown' : `Available again in ${remainingText(left)}`;
    else if (e.complete) subText = 'Completed';
    else if (locked) subText = lockedReason(e, byId);
    else if (outOfSeason) subText = seasonRowText(e.season ?? {}, true, o.serverNowUnix);
    else if (isAbove) subText = `Requires level ${e.levelMin}`;
    else if (e.season && !e.started) subText = seasonRowText(e.season, false, o.serverNowUnix);
    else subText = e.started ? 'In progress' : 'Ready to start';
    return {
      questId: e.questId, title: e.title, tracked, exclusive: e.exclusive, subText,
      pillText: e.levelMin > 0 ? `Lv ${e.levelMin}+` : null, pillRed: isAbove, recText: recommendedText(e), dim: isAbove || locked || outOfSeason, onCooldown, locked, outOfSeason,
      canTrack: !tracked && g !== 'complete' && !onCooldown && !isAbove && !locked && !outOfSeason,
      rewardLines: e.reward && e.reward.status === 'derived' ? e.reward.lines.slice(0, 4) : [],
      rewardHint: e.reward ? rewardHintOf(e.reward) : null,
      rewardNote: e.reward?.status === 'pending' ? REWARD_PENDING_TEXT : e.reward?.status === 'unknown' ? REWARD_UNKNOWN_TEXT : null,
    };
  };

  const buckets = new Map<GroupId, LogEntry[]>(GROUP_ORDER.map((g) => [g, []]));
  const viewGroupOf = (e: LogEntry): GroupId => {
    const g = groupOf(e);
    if (g !== 'repeatable') return g;
    if (!isRepeatableEntry(e)) return 'complete'; // a one-time quest never joins the repeat groups
    return isOnCooldown(e, o.serverNowUnix) ? 'onCooldown' : 'readyAgain';
  };
  for (const e of mine) buckets.get(viewGroupOf(e))!.push(e);
  const cmp = (a: LogEntry, b: LogEntry): number =>
    Number(trackedOf(b)) - Number(trackedOf(a)) || Number(isLockedRow(a) || isOutOfSeasonRow(a)) - Number(isLockedRow(b) || isOutOfSeasonRow(b)) || Number(b.eligible) - Number(a.eligible) || a.levelMin - b.levelMin
    || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
  // On cooldown: the soonest back first, an unknown time last; equal times keep the usual order.
  const backAt = (e: LogEntry): number => (e.availableAtUnix > 0 ? e.availableAtUnix : Number.MAX_SAFE_INTEGER);
  const soonest = (a: LogEntry, b: LogEntry): number => backAt(a) - backAt(b) || cmp(a, b);
  const groups: ListGroupView[] = [];
  for (const g of GROUP_ORDER) {
    const list = buckets.get(g)!.slice().sort(g === 'onCooldown' ? soonest : cmp);
    if (list.length === 0 || (g === 'complete' && !o.showCompleted)) continue;
    groups.push({ id: g, label: GROUP_LABELS[g], count: list.length, rows: list.map((e) => rowOf(e, g)) });
  }
  return {
    playerLevel: lvl,
    oneTimeCount: visible.filter((e) => !isRepeatableEntry(e)).length,
    repeatableCount: visible.filter(isRepeatableEntry).length,
    groups, completedCount: buckets.get('complete')!.length, showCompleted: o.showCompleted,
  };
}

/**
 * Random under a reward filter on a session below wire v7 (a v7 server picks itself, op 11): one quest id picked uniformly among the rows the Track button would accept (the row's own `canTrack`, so a repeatable
 * whose cooldown has elapsed counts and an out-of-season, locked, above-level, on-cooldown or Complete-group row does not), not already tracked, and passing the
 * search and the reward mask. The rows come from buildListView on both tabs, so the eligibility is never re-implemented here.
 * `rng` returns [0, 1). Null when none qualify. Known and accepted: the server refuses Track for a guide with `untrackOnLeave` while the player is
 * outside its area (TrainingAcademy only); such a pick is refused server-side like a click on that row's Track button.
 */
export function pickFilteredRandom(entries: readonly LogEntry[], o: ListOptions, rng: () => number = Math.random): string | null {
  const pool: string[] = [];
  for (const tab of ['permanent', 'daily'] as const) {
    const v = buildListView(entries, { ...o, tab, hideAbove: false, hideLocked: false, hideOutOfSeason: false, showCompleted: true });
    for (const g of v.groups) for (const r of g.rows) if (r.canTrack && !r.tracked) pool.push(r.questId);
  }
  if (pool.length === 0) return null;
  return pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))];
}
