/**
 * DreamWeave quest list: the Quest List window's pure view model (tabs, groups, sort, search, level filter). No DOM.
 * The input is the whole quest log (`store.fullLog`); the paged view in questLogPanelModel.ts stays as the v1 fallback.
 */
import type { LogEntry, QuestReward } from './questTracker.js';

export type ListTab = 'permanent' | 'daily';
export type GroupId = 'progress' | 'notStarted' | 'repeatable' | 'complete';

/** Group order, top to bottom. The middle dot in the repeatable label is intentional. */
export const GROUP_ORDER: readonly GroupId[] = ['progress', 'notStarted', 'repeatable', 'complete'];
export const GROUP_LABELS: Readonly<Record<GroupId, string>> = {
  progress: 'In progress', notStarted: 'Not started', repeatable: 'Complete · repeatable', complete: 'Complete',
};
export const LIST_LOADING_TEXT = 'Loading quests...';
export const LIST_STALLED_TEXT = 'Still loading - the server is busy';
export const LIST_EMPTY_TEXT = 'No quests to show.';

export interface ListPrefs { tab: ListTab; hideAbove: boolean; hideLocked: boolean }
export const DEFAULT_LIST_PREFS: ListPrefs = { tab: 'permanent', hideAbove: false, hideLocked: false };

/** A saved choice, read defensively. */
export function parseListPrefs(raw: string | null): ListPrefs {
  try {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    if (!o || typeof o !== 'object') return { ...DEFAULT_LIST_PREFS };
    return { tab: o.tab === 'daily' ? 'daily' : 'permanent', hideAbove: o.hideAbove === true, hideLocked: o.hideLocked === true };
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
  dim: boolean;
  onCooldown: boolean;
  canTrack: boolean;
  /** v4: Locked for this character (and not Complete); the row is dimmed, shows its reason and has no Track button. */
  locked: boolean;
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

export interface ListGroupView { id: GroupId; label: string; count: number; rows: ListRowView[] }

export interface ListView {
  playerLevel: number;
  permanentCount: number;
  dailyCount: number;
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

export function groupOf(e: LogEntry): GroupId {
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
  const visible = entries.filter((e) => matchesSearch(e.title, o.search) && !(o.hideAbove && above(e)) && !(o.hideLocked === true && isLockedRow(e) && !trackedOf(e)));
  // The walk reads the whole catalog, not the filtered rows (a hidden or searched-out prerequisite still names the reason).
  const byId = new Map<string, LogEntry>();
  for (const e of entries) byId.set(e.questId.toLowerCase(), e);
  const isDaily = (e: LogEntry): boolean => e.kind === 'daily';
  const mine = visible.filter((e) => (o.tab === 'daily') === isDaily(e));

  const rowOf = (e: LogEntry, g: GroupId): ListRowView => {
    const tracked = trackedOf(e);
    const left = e.availableAtUnix - o.serverNowUnix;
    const onCooldown = e.cooldown && (e.availableAtUnix <= 0 || left > 0);
    const isAbove = above(e);
    const locked = isLockedRow(e);
    let subText: string;
    if (onCooldown) subText = e.availableAtUnix <= 0 ? 'On cooldown' : `Available again in ${remainingText(left)}`;
    else if (e.complete) subText = 'Completed';
    else if (locked) subText = lockedReason(e, byId);
    else if (isAbove) subText = `Requires level ${e.levelMin}`;
    else subText = 'Ready to start';
    return {
      questId: e.questId, title: e.title, tracked, exclusive: e.exclusive, subText,
      pillText: e.levelMin > 0 ? `Lv ${e.levelMin}+` : null, pillRed: isAbove, dim: isAbove || locked, onCooldown, locked,
      canTrack: !tracked && g !== 'complete' && !onCooldown && !isAbove && !locked,
      rewardLines: e.reward && e.reward.status === 'derived' ? e.reward.lines.slice(0, 4) : [],
      rewardHint: e.reward ? rewardHintOf(e.reward) : null,
      rewardNote: e.reward?.status === 'pending' ? REWARD_PENDING_TEXT : e.reward?.status === 'unknown' ? REWARD_UNKNOWN_TEXT : null,
    };
  };

  const buckets = new Map<GroupId, LogEntry[]>(GROUP_ORDER.map((g) => [g, []]));
  for (const e of mine) buckets.get(groupOf(e))!.push(e);
  const cmp = (a: LogEntry, b: LogEntry): number =>
    Number(trackedOf(b)) - Number(trackedOf(a)) || Number(isLockedRow(a)) - Number(isLockedRow(b)) || Number(b.eligible) - Number(a.eligible) || a.levelMin - b.levelMin
    || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
  const groups: ListGroupView[] = [];
  for (const g of GROUP_ORDER) {
    const list = buckets.get(g)!.slice().sort(cmp);
    if (list.length === 0 || (g === 'complete' && !o.showCompleted)) continue;
    groups.push({ id: g, label: GROUP_LABELS[g], count: list.length, rows: list.map((e) => rowOf(e, g)) });
  }
  return {
    playerLevel: lvl,
    permanentCount: visible.filter((e) => !isDaily(e)).length,
    dailyCount: visible.filter(isDaily).length,
    groups, completedCount: buckets.get('complete')!.length, showCompleted: o.showCompleted,
  };
}
