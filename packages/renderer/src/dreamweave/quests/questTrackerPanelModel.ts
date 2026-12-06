/**
 * DreamWeave quest tracker: the overlay panel's pure view model (rows, cooldown text, states). No DOM, no clock of its own:
 * the local clock is passed in and corrected by the store's skew, so the cooldown line follows the SERVER's clock.
 * Quest, step and attribution text come from the server's guide data and only ever reach the DOM through textContent.
 */
import type { TrackerState } from './questTrackerStore.js';
import type { TrackerQuest } from './questTracker.js';
import { questPinLine } from './questPin.js';

export const TRACKER_EMPTY_TEXT = 'No quest tracked';
export const TRACKER_EMPTY_HINT = 'Pick a random quest, or choose one from the quest log.';
export const TRACKER_GUIDE_MISSING_TEXT = 'This quest has no step guide yet.';
export const TRACKER_COMPLETE_TEXT = 'Complete';
export const TRACKER_HIDDEN_STEP_TEXT = '?';
export const TRACKER_MARK_COMPLETE_TEXT = 'Mark complete';
export const TRACKER_MARK_STEP_TEXT = 'Mark done';
export const TRACKER_UNMARK_STEP_TEXT = 'Unmark';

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
}

export interface TrackerView {
  mode: TrackerMode;
  title: string;
  questId: string;
  exclusive: boolean;
  complete: boolean;
  guideMissing: boolean;
  /** True while the guide finishes manually and is not complete: the overlay shows "Mark complete". */
  manualFinish: boolean;
  /** "Available again in 14h 5m" when the Cooldown flag is set, else null. */
  cooldownText: string | null;
  /** "Source: <attribution>" when the Attributed flag is set and the server sent one, else null. */
  attributionText: string | null;
  /** An http(s) link, or '' (never a javascript: or data: URL, whatever the server sent). */
  wikiUrl: string;
  rows: TrackerRowView[];
  /** The pin line ("Pin: <label>" or "Not reachable from here"), or null with no pin. Shown whether or not the player hid the pin. */
  pinLine: { text: string; unreachable: boolean } | null;
}

const EMPTY_VIEW: TrackerView = {
  mode: 'empty', title: '', questId: '', exclusive: false, complete: false, guideMissing: false, manualFinish: false,
  cooldownText: null, attributionText: null, wikiUrl: '', rows: [], pinLine: null,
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

function questFlagsView(q: TrackerQuest, state: TrackerState, localNowMs: number): Pick<TrackerView, 'cooldownText' | 'attributionText'> {
  return {
    cooldownText: cooldownTextFor(q.cooldown, q.availableAtUnix, serverNowFor(state, localNowMs)),
    attributionText: q.attributed && q.attribution ? q.attribution : null,
  };
}

/** The overlay's view: Disabled hides it, no quest is the empty state, otherwise the quest with its steps in wire order. */
export function buildTrackerView(state: TrackerState | null, disabled: boolean, localNowMs: number): TrackerView {
  if (disabled) return { ...EMPTY_VIEW, mode: 'disabled' };
  if (!state || !state.quest.hasQuest) return EMPTY_VIEW;
  const q = state.quest;
  const rows: TrackerRowView[] = state.steps.map((s, i) => {
    // The server marks the current step; the quest block's index is a fallback for a step it left as Todo.
    const mark: TrackerMark = s.state === 'todo' && q.currentStep === i && !q.complete ? 'current' : s.state;
    return {
      mark,
      text: mark === 'hidden' ? TRACKER_HIDDEN_STEP_TEXT : s.text,
      counterText: s.counter && mark !== 'hidden' ? `${s.counter.have} / ${s.counter.need}` : null,
      optional: s.optional,
      manual: s.manual,
      markable: mark !== 'hidden' && s.markable,
      marked: mark !== 'hidden' && s.marked,
      earnsStamp: mark !== 'hidden' && s.earnsStamp,
    };
  });
  return {
    mode: 'quest', title: q.title, questId: q.questId, exclusive: q.exclusive, complete: q.complete, guideMissing: q.guideMissing, manualFinish: q.manualFinish && !q.complete,
    wikiUrl: safeWikiUrl(q.wikiUrl), rows, pinLine: questPinLine(state, disabled), ...questFlagsView(q, state, localNowMs),
  };
}

/** Whether a view needs the once-a-second redraw (a cooldown line counts down). */
export function trackerNeedsTick(view: TrackerView): boolean {
  return view.cooldownText !== null && view.cooldownText !== 'Available now' && view.cooldownText !== ON_COOLDOWN_TEXT;
}

/** The overlay's width and its right margin (px), shared with the Pins panel's default spot and the dock rule. */
export const QUEST_TRACKER_WIDTH = 290;
export const QUEST_TRACKER_DOCK_RIGHT = 24;

export interface DockRect { left: number; right: number; bottom: number }

/**
 * The lowest bottom edge (viewport px) the overlay must dock under: the radar always, and the Pins panel only when it overlaps the
 * overlay's own column horizontally (its default spot sits beside the overlay, so it does not push the overlay down; one dragged over the
 * column does). 0 for none.
 */
export function questDockBottom(viewportWidth: number, radar: DockRect | null, pins: DockRect | null): number {
  const colRight = viewportWidth - QUEST_TRACKER_DOCK_RIGHT;
  const colLeft = colRight - QUEST_TRACKER_WIDTH;
  let bottom = radar ? radar.bottom : 0;
  if (pins && pins.left < colRight && pins.right > colLeft) bottom = Math.max(bottom, pins.bottom);
  return bottom;
}

/** The player's saved overlay choices: closed (they closed it, so a new quest does not reopen it) and collapsed (title bar only). */
export interface TrackerUiState { closed: boolean; collapsed: boolean }
export const DEFAULT_TRACKER_UI: TrackerUiState = { closed: false, collapsed: false };

/** Reads a saved choice defensively: anything that is not a boolean falls back to the default. */
export function parseTrackerUi(raw: string | null | undefined): TrackerUiState {
  if (!raw) return { ...DEFAULT_TRACKER_UI };
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return { closed: o.closed === true, collapsed: o.collapsed === true };
  } catch {
    return { ...DEFAULT_TRACKER_UI };
  }
}

/** Whether the overlay should be on screen with no player action: a tracked quest, not closed by the player, not Disabled. */
export function trackerAutoShows(view: TrackerView, ui: TrackerUiState): boolean {
  return view.mode === 'quest' && !ui.closed;
}
