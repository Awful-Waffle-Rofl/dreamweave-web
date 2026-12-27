/**
 * DreamWeave quest tracker: the Quests & Pins window's pure quest view model (rows, cooldown text, states). No DOM, no clock of its own:
 * the local clock is passed in and corrected by the store's skew, so the cooldown line follows the SERVER's clock.
 * Quest, step and attribution text come from the server's guide data and only ever reach the DOM through textContent.
 */
import type { TrackerState } from './questTrackerStore.js';
import type { QuestKind, QuestReward, TrackerQuest, TrackerStep } from './questTracker.js';
import { questPinLine } from './questPin.js';

export const TRACKER_EMPTY_TEXT = 'No quest tracked';
export const TRACKER_GUIDE_MISSING_TEXT = 'This quest has no step guide yet.';
/** v5: shown while the tracked guide's event is not On and the quest is not complete (the retail NPCs are gone). Server wording, quest-tracker-v5.md. */
export const TRACKER_SEASON_CLOSED_TEXT = "Out of season: this quest's NPCs are gone until the event returns.";
export const TRACKER_COMPLETE_TEXT = 'Complete';
export const TRACKER_HIDDEN_STEP_TEXT = '?';
export const TRACKER_MARK_COMPLETE_TEXT = 'Mark complete';
export const TRACKER_MARK_STEP_TEXT = 'Mark done';
export const TRACKER_UNMARK_STEP_TEXT = 'Unmark';
export const TRACKER_SKIP_STEP_TEXT = 'Skip';
export const TRACKER_UNSKIP_STEP_TEXT = 'Unskip';

/** A guided optional step that is skipped: the player skipped it (marked, not done), or it was passed over (a later step is done or current, or the quest is complete). */
export function isSkippedGuided(r: Pick<TrackerRowView, 'skipped'>): boolean {
  return r.skipped;
}

export type TrackerMode = 'disabled' | 'empty' | 'quest';
export type TrackerMark = 'done' | 'current' | 'todo' | 'hidden';

export interface TrackerRowView {
  mark: TrackerMark;
  /** The step text; "?" for a Hidden step. */
  text: string;
  /** "7 / 10" when the step counts something, else null. */
  counterText: string | null;
  optional: boolean;
  manual: boolean;
  /** The server would accept "Mark done" for this step now (never on a hidden step). */
  markable: boolean;
  /** The player marked this step, so "Unmark" may be offered (never on a hidden step). */
  marked: boolean;
  /** Finishing this step earns a quest stamp (never on a hidden step). */
  earnsStamp: boolean;
  /** A guided optional step: its button reads Skip / Unskip, and a marked one is skipped, not done (never on a hidden step). */
  guided: boolean;
  /** A guided step that is skipped or passed over: struck gray, the strip's skipped state, never offered Skip. Derived in buildTrackerView. */
  skipped: boolean;
}

export interface TrackerView {
  mode: TrackerMode;
  title: string;
  questId: string;
  exclusive: boolean;
  complete: boolean;
  guideMissing: boolean;
  /** v5 quest block bit7 and not complete: the tracked guide's event is not On, so the HUD shows TRACKER_SEASON_CLOSED_TEXT. */
  seasonClosed: boolean;
  /** True while the guide finishes manually and is not complete: the overlay shows "Mark complete". */
  manualFinish: boolean;
  /** "Available again in 14h 5m" when the Cooldown flag is set, else null. */
  cooldownText: string | null;
  /** The cooldown's short form for the clock icon ("3h 12m", "45m", "<1m", "now", "On cooldown"); cooldownText stays the full sentence for its tooltip. */
  cooldownBrief: string | null;
  /** The server's attribution text, verbatim, when the Attributed flag is set and the server sent one, else null. Shown as the Source wiki button's tooltip. */
  attributionText: string | null;
  /** An http(s) link, or '' (never a javascript: or data: URL, whatever the server sent). */
  wikiUrl: string;
  rows: TrackerRowView[];
  /** The quest's minimum level, 0 when it has none. */
  levelMin: number;
  kind: QuestKind;
  reward: QuestReward;
  /** The pin line ("Pin: <label>" or "Not reachable from here"), or null with no pin. Shown whether or not the player hid the pin. */
  pinLine: { text: string; unreachable: boolean } | null;
  /**
   * v6: the wrapped step's sub-steps (3a, 3b ...): the step index they sit under, the current sub-step (-1 none), the inner guide's title and the rows. Null with none.
   * v10: `anyOrder` when they are the parts of one step, and `places`, the bit mask of the open parts that have a place.
   */
  sub: { parent: number; current: number; title: string; rows: TrackerRowView[]; anyOrder: boolean; places: number } | null;
}

const EMPTY_VIEW: TrackerView = {
  mode: 'empty', title: '', questId: '', exclusive: false, complete: false, guideMissing: false, seasonClosed: false, manualFinish: false,
  cooldownText: null, cooldownBrief: null, attributionText: null, wikiUrl: '', rows: [], pinLine: null, sub: null,
  levelMin: 0, kind: 'unknown', reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
};

/** A link the overlay may open: http or https only. */
export function safeWikiUrl(url: string): string {
  const u = url.trim();
  return /^https?:\/\/[^\s]+$/i.test(u) ? u : '';
}

/**
 * Seconds remaining as "14h 5m", "2d 3h", "9m" or "less than a minute"; '' when nothing remains.
 * Rounds down to whole minutes (whole hours past a day), and drops a zero trailing unit ("3h", "1d").
 */
export function formatRemaining(sec: number): string {
  if (!(sec > 0)) return '';
  if (sec < 60) return 'less than a minute';
  const mins = Math.floor(sec / 60);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return m > 0 ? `${hours}h ${m}m` : `${hours}h`;
  return `${m}m`;
}

/** "Available again in 14h 5m", or "Available now" once the time has passed; null when no cooldown applies. */
export function cooldownLine(availableAtUnix: number, serverNowUnix: number): string | null {
  if (availableAtUnix <= 0) return null;
  const left = formatRemaining(availableAtUnix - serverNowUnix);
  return left ? `Available again in ${left}` : 'Available now';
}

/** The short form of a cooldown for the clock icon: "3h 12m", "45m", "2d 4h", "<1m", "now"; "On cooldown" with no time; null without the flag. */
export function cooldownBriefFor(flag: boolean, availableAtUnix: number, serverNowUnix: number): string | null {
  if (!flag) return null;
  if (availableAtUnix <= 0) return ON_COOLDOWN_TEXT;
  const sec = availableAtUnix - serverNowUnix;
  if (!(sec > 0)) return 'now';
  return sec < 60 ? '<1m' : formatRemaining(sec);
}

/** The estimated server clock, in unix seconds, from the local clock in ms and the store's skew. */
export function serverNowFor(state: { skewSec: number }, localNowMs: number): number {
  return localNowMs / 1000 + state.skewSec;
}

/** Shown by the tracker AND the log when the Cooldown flag is set but the server sent no time. */
export const ON_COOLDOWN_TEXT = 'On cooldown';

/** The cooldown line for a flag and a time: null without the flag, "On cooldown" with no time, else the countdown. */
export function cooldownTextFor(flag: boolean, availableAtUnix: number, serverNowUnix: number): string | null {
  if (!flag) return null;
  if (availableAtUnix <= 0) return ON_COOLDOWN_TEXT;
  return cooldownLine(availableAtUnix, serverNowUnix);
}

/**
 * Opens a wiki link in a new tab with no opener and no referrer; refuses anything that is not an http(s) link.
 * Returns whether it opened. `win` is the page's window (a fake in tests).
 */
export function openWikiUrl(url: string, win: { open(url: string, target: string, features: string): unknown }): boolean {
  const safe = safeWikiUrl(url);
  if (!safe) return false;
  win.open(safe, '_blank', 'noopener,noreferrer');
  return true;
}

function questFlagsView(q: TrackerQuest, state: TrackerState, localNowMs: number): Pick<TrackerView, 'cooldownText' | 'cooldownBrief' | 'attributionText'> {
  return {
    cooldownText: cooldownTextFor(q.cooldown, q.availableAtUnix, serverNowFor(state, localNowMs)),
    cooldownBrief: cooldownBriefFor(q.cooldown, q.availableAtUnix, serverNowFor(state, localNowMs)),
    attributionText: q.attributed && q.attribution ? q.attribution : null,
  };
}

function rowOf(s: TrackerStep, mark: TrackerMark): TrackerRowView {
  return {
    mark,
    text: mark === 'hidden' ? TRACKER_HIDDEN_STEP_TEXT : s.text,
    counterText: s.counter && mark !== 'hidden' ? `${s.counter.have} / ${s.counter.need}` : null,
    optional: s.optional,
    manual: s.manual,
    markable: mark !== 'hidden' && s.markable,
    marked: mark !== 'hidden' && s.marked,
    earnsStamp: mark !== 'hidden' && s.earnsStamp,
    guided: mark !== 'hidden' && s.guided,
    skipped: false,
  };
}

/** The sub-steps view for the wrapped step: rows in wire order, the current one marked current (the server's mark, else the block's currentSub). Null when the quest has none or the block does not fit the steps. */
function subViewOf(state: TrackerState, complete: boolean): TrackerView['sub'] {
  const b = state.subSteps;
  if (!b || b.steps.length === 0 || b.parentStep >= state.steps.length || complete) return null;
  const rows = b.steps.map((s, i) => rowOf(s, s.state === 'todo' && b.currentSub === i ? 'current' : s.state));
  return { parent: b.parentStep, current: rows.findIndex((r) => r.mark === 'current'), title: b.innerTitle, rows, anyOrder: b.anyOrder === true, places: b.placeMask ?? 0 };
}

/** The window's quest view: Disabled hides it, no quest is the empty state, otherwise the quest with its steps in wire order. */
export function buildTrackerView(state: TrackerState | null, disabled: boolean, localNowMs: number): TrackerView {
  if (disabled) return { ...EMPTY_VIEW, mode: 'disabled' };
  if (!state || !state.quest.hasQuest) return EMPTY_VIEW;
  const q = state.quest;
  // The server marks the current step; the quest block's index is a fallback for a step it left as Todo.
  const rows: TrackerRowView[] = state.steps.map((s, i) => rowOf(s, s.state === 'todo' && q.currentStep === i && !q.complete ? 'current' : s.state));
  // A guided step the quest moved past without the player skipping it (a later step is done or current) is passed over: it reads skipped and offers nothing.
  rows.forEach((r, i) => {
    if (!r.guided) return;
    if (r.mark === 'done') return;
    const passed = !r.marked && r.mark === 'todo' && (q.complete || rows.slice(i + 1).some((x) => x.mark === 'done' || x.mark === 'current'));
    r.skipped = r.marked || passed;
    if (passed) r.markable = false;
  });
  return {
    mode: 'quest', title: q.title, questId: q.questId, exclusive: q.exclusive, complete: q.complete, guideMissing: q.guideMissing, seasonClosed: q.seasonClosed === true && !q.complete, manualFinish: q.manualFinish && !q.complete,
    wikiUrl: safeWikiUrl(q.wikiUrl), rows, levelMin: q.levelMin, kind: q.kind, reward: q.reward, pinLine: questPinLine(state, disabled), sub: subViewOf(state, q.complete), ...questFlagsView(q, state, localNowMs),
  };
}
