/**
 * DreamWeave Quests window (window id 21): the pure view model. No DOM, no clock of its own. It builds on the
 * tracker view (questTrackerPanelModel.ts) and the pin rows (pins/pinsPanelModel.ts) and decides what the one window shows:
 * the compact or expanded step list, the collapsed title text, the pin rows the Pins window lists, the reward tooltip, the "Quest started"
 * notices, the saved window choices and the window's size limits. Server text only ever reaches the DOM through textContent.
 */
import { QUEST_PIN_COLOR } from './questPin.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { windowBackgroundAlpha } from '../ui/windowOpacity.js';
import type { QuestKind, QuestReward, QuestStarted } from './questTracker.js';
import { isSkippedGuided } from './questTrackerPanelModel.js';
import type { TrackerRowView, TrackerView } from './questTrackerPanelModel.js';
import type { QpTabId } from './qpTab.js';
import type { PinsPanelRow } from '../pins/pinsPanelModel.js';
import { MAP_COORDS_SOURCE, parseMapCoordsText } from '@ac/shared';
import { NavClearReason, NavStepFlag, NavStepKind } from '../nav/navWire.js';
import { CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST, NOTE_NOT_READY, NOTE_NO_ANSWER, NOTE_ROUTE_LOST } from '../nav/navWatch.js';
import type { NavState } from '../nav/navStore.js';
import { formatDistance, stepLine } from '../nav/navStepText.js';

export const QP_TITLE = 'Quests';
/** The window's one line while the server says Disabled. */
export const QP_DISABLED_TEXT = 'Quests are turned off on this server.';
export const QP_EMPTY_TEXT = 'No quest tracked';
export const QP_NO_MARKER_TEXT = 'No marker for this step';
export const QP_REWARD_PENDING_TEXT = 'Working out the reward...';
export const QP_REWARD_UNKNOWN_TEXT = 'Reward not listed - see the wiki';
/** The UI Options checkbox for the window: its options key, label and muted keybind hint. */
export const QP_OPTION_KEY = 'dwQuestsPinsWindow';
export const QP_OPTION_LABEL = 'Show Quests window';
export const QP_OPTION_HINT = '(Ctrl+K)';
export const QP_HIDE_STEPS_TEXT = 'Hide steps';
/** The footer's wiki button; its tooltip is the server's attribution text verbatim (the full "Source" string with the licence). */
export const QP_SOURCE_WIKI_TEXT = 'Source wiki';
/** The wiki button's tooltip when the server sent no attribution. */
export const QP_SOURCE_WIKI_FALLBACK_TIP = 'Open the wiki page for this quest';
/** The bare label that carries the attribution tooltip when the quest has a credit but no link. */
export const QP_SOURCE_TEXT = 'Source';
/** The separator in the collapsed title: a middle dot with two spaces each side. */
export const QP_TITLE_SEP = '  ·  ';

export const QP_WIDTH_DEFAULT = 340;
export const QP_WIDTH_MIN = 290;
export const QP_WIDTH_MAX = 460;
export const QP_HEIGHT_MIN = 140;
/** How long the "Quest started" toast stays up on its own. */
export const QP_TOAST_MS = 12000;
/** A redraw at most this often when nothing changed (cooldown countdown, pin distances). */
export const QP_REFRESH_MS = 1000;

/**
 * The window background's alpha. One function, so the shared window-opacity setting plugs in here and nowhere else: the two
 * chat opacity options (inactive off the window, active on hover or focus); fully opaque while neither option is set.
 */
export function questsPinsBackgroundAlpha(opts: ChatOpacityOptions, engaged: boolean): number { return windowBackgroundAlpha(opts, engaged); }

// ---------------------------------------------------------------- size

/** The width and height the window may take: width 290..460 (and on screen), height from 140 up to what fits above the bottom edge. */
export function clampQpSize(w: number, h: number, viewportW: number, viewportH: number): { w: number; h: number } {
  const maxW = Math.max(QP_WIDTH_MIN, Math.min(QP_WIDTH_MAX, viewportW));
  const maxH = Math.max(QP_HEIGHT_MIN, viewportH);
  return {
    w: Math.round(Math.min(Math.max(QP_WIDTH_MIN, Number.isFinite(w) ? w : QP_WIDTH_DEFAULT), maxW)),
    h: Math.round(Math.min(Math.max(QP_HEIGHT_MIN, Number.isFinite(h) ? h : QP_HEIGHT_MIN), maxH)),
  };
}

// ---------------------------------------------------------------- saved choices

/**
 * The player's saved window choices. `closed`: the player closed the window (the HUD icon reopens it). `collapsed`: title bar only.
 * `stepsFor`: the quest id whose full step list the player expanded ('' none), so the list folds back to compact on its own when the
 * tracked quest changes. `heightRev`: the window layout revision the saved height was made under (see QP_HEIGHT_REV).
 * `tab`: the tab the player chose; the window shows Quest instead while that tab is not there, and keeps the choice.
 */
export interface QpUiState { closed: boolean; collapsed: boolean; stepsFor: string; heightRev: number; tab: QpTabId }
export const DEFAULT_QP_UI: QpUiState = { closed: false, collapsed: false, stepsFor: '', heightRev: 0, tab: 'quest' };
/**
 * The window lost its Indicators section (they moved to the Pins window), so a height the player saved while it was there is stale blank
 * space. A state below this revision drops its saved height once, then records this revision.
 */
export const QP_HEIGHT_REV = 1;

/** Reads a saved choice defensively: anything of the wrong type falls back to the default. */
export function parseQpUi(raw: string | null | undefined): QpUiState {
  if (!raw) return { ...DEFAULT_QP_UI };
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      closed: o.closed === true,
      collapsed: o.collapsed === true,
      stepsFor: typeof o.stepsFor === 'string' ? o.stepsFor.slice(0, 64) : '',
      heightRev: typeof o.heightRev === 'number' && Number.isFinite(o.heightRev) ? Math.max(0, Math.floor(o.heightRev)) : 0,
      tab: o.tab === 'killTasks' || o.tab === 'stamps' ? o.tab : 'quest',
    };
  } catch {
    return { ...DEFAULT_QP_UI };
  }
}

/** A saved window geometry with the legacy tracker overlay's position removed (it docked right; this window docks above the chat). */
export function withoutLegacyPosition(s: { x?: number; y?: number; w?: number; h?: number } | undefined): { w?: number; h?: number } {
  const out: { w?: number; h?: number } = {};
  if (s && typeof s.w === 'number') out.w = s.w;
  if (s && typeof s.h === 'number') out.h = s.h;
  return out;
}

// ---------------------------------------------------------------- steps

/**
 * 'skipped' is an optional step left undone before the current one (the bar must not read as a missing notch); 'optional' is an
 * optional step still ahead. A hidden step stays plain 'ahead'.
 */
export type SegmentState = 'done' | 'current' | 'ahead' | 'skipped' | 'optional';

/**
 * The segment's hover text: "Step 2: optional, skipped". An optional step says so in every state ("Step 2: optional, done"), and a step
 * that still earns a quest stamp adds ", earns a quest stamp".
 */
export function segmentTitle(state: SegmentState, stepNumber: number, flags: { optional?: boolean; stamp?: boolean; guided?: boolean } = {}): string {
  let label: string = state === 'skipped' ? 'optional, skipped' : state === 'optional' ? 'optional, ahead' : state;
  if (flags.optional && state !== 'skipped' && state !== 'optional') label = `optional, ${state}`;
  if (flags.guided && (state === 'optional' || state === 'ahead')) label = 'optional, skippable';
  else if (flags.guided && state === 'current') label = 'optional, current, skippable';
  return `Step ${stepNumber}: ${label}${flags.stamp ? ', earns a quest stamp' : ''}`;
}

/** One progress-strip segment: its colour state, whether the step is optional (dashed outline), whether it still earns a stamp (small square), its tooltip. */
export interface SegmentView { state: SegmentState; optional: boolean; stamp: boolean; title: string }

export interface StepsView {
  /** Zero-based index of the row the compact view shows, or -1 when no step is current (a complete quest, a quest with no steps). */
  currentIndex: number;
  /** One-based position of the current step ("Step 2 of 5"); the total when none is current and the quest has steps. */
  currentNumber: number;
  total: number;
  done: number;
  /** Steps still ahead, optional ones included. */
  ahead: number;
  /** Optional steps left undone before the current step (or in a finished quest). */
  skipped: number;
  /** "Step 2 of 5", or "All 5 steps done" once no step is current and every step is done. */
  progressText: string;
  /** One state per step, in wire order. */
  segments: SegmentState[];
  /** The same segments with their optional and stamp marks and tooltips, for the strip. */
  segmentViews: SegmentView[];
  /** The link that expands the list; "Hide steps" when it is expanded. */
  toggleText: string;
}

/** The step list's numbers. A step the server marks current wins; otherwise the first step not done is the current one (unless the quest is complete). */
export function buildStepsView(view: Pick<TrackerView, 'rows' | 'complete'>, expanded: boolean): StepsView {
  const rows = view.rows;
  const total = rows.length;
  let cur = rows.findIndex((r) => r.mark === 'current');
  if (cur < 0 && !view.complete) cur = rows.findIndex((r) => r.mark === 'todo' && !r.guided);
  const done = rows.filter((r) => r.mark === 'done').length;
  const segments: SegmentState[] = rows.map((r, i) => {
    if (r.mark === 'done') return 'done';
    if (isSkippedGuided(r)) return 'skipped';
    if (r.mark === 'current' || i === cur) return 'current';
    if (r.guided && r.mark !== 'hidden') return 'optional'; // a guided step is skipped only when the row says so (above), so the strip and the list agree
    if (r.optional && r.mark !== 'hidden') return cur < 0 || i < cur ? 'skipped' : 'optional';
    return 'ahead';
  });
  // Optional means the dashed outline in EVERY state; a hidden step reveals nothing. The stamp square is for an optional step that still pays one.
  const segmentViews = segments.map((state, i): SegmentView => {
    const r = rows[i]!;
    const optional = r.optional && r.mark !== 'hidden';
    const stamp = optional && r.earnsStamp && r.mark !== 'done';
    return { state, optional, stamp, title: segmentTitle(state, i + 1, { optional, stamp, guided: r.guided }) };
  });
  const ahead = segments.filter((x) => x === 'ahead' || x === 'optional').length;
  const skipped = segments.filter((x) => x === 'skipped').length;
  const extra = skipped > 0 ? `, ${skipped} optional skipped` : '';
  const currentNumber = cur >= 0 ? cur + 1 : total;
  return {
    currentIndex: cur, currentNumber, total, done, ahead, skipped, segments, segmentViews,
    progressText: cur >= 0 ? `Step ${currentNumber} of ${total}` : skipped > 0 ? `Complete (${skipped} optional skipped)` : `All ${total} steps done`,
    toggleText: expanded ? QP_HIDE_STEPS_TEXT : `Show all ${total} steps (${done} done${extra}, ${ahead} ahead)`,
  };
}

/** "a" for index 0, "b" for 1 ... "z", then "aa", "ab" (the server's chat labels sub-steps the same way: 3a .. 3z, then 3aa ..). */
export function legLetter(index: number): string {
  let n = Math.max(0, Math.floor(index));
  let out = '';
  do { out = String.fromCharCode(97 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return out;
}

/** One listed step row: a quest step (`sub` absent) or a sub-row of the wrapped step ("3b": `sub.subIndex` 1, `index` the wrapped step's index). */
export interface VisibleStep { index: number; row: TrackerRowView; number: number; sub?: { subIndex: number; label: string; current: boolean } }

/**
 * The rows the steps block lists: just the current step in the compact view, every step when expanded. Each keeps its wire index. A wrapped
 * step's sub-rows follow it, indented by the panel: all of them when expanded, only the current one in the compact view. The parts of an
 * any-order step are all current work: the compact view lists every one not yet done.
 */
export function visibleSteps(view: Pick<TrackerView, 'rows'> & { sub?: TrackerView['sub'] }, steps: StepsView, expanded: boolean): VisibleStep[] {
  const all = view.rows.map((row, index): VisibleStep => ({ index, row, number: index + 1 }));
  const picked = expanded ? all : steps.currentIndex >= 0 ? [all[steps.currentIndex]!] : [];
  const sub = view.sub;
  if (!sub) return picked;
  const out: VisibleStep[] = [];
  for (const v of picked) {
    out.push(v);
    if (v.index !== sub.parent) continue;
    sub.rows.forEach((row, subIndex) => {
      if (!expanded && (sub.anyOrder ? row.mark === 'done' : subIndex !== sub.current)) return;
      out.push({ index: v.index, row, number: v.number, sub: { subIndex, label: `${v.number}${legLetter(subIndex)}`, current: subIndex === sub.current } });
    });
  }
  return out;
}

/** True when the full step list is shown: the player expanded it for THIS quest (a different tracked quest folds back to compact). */
export function stepsExpanded(ui: Pick<QpUiState, 'stepsFor'>, questId: string): boolean {
  return questId !== '' && ui.stepsFor === questId;
}

/** The title bar text while collapsed: "<quest title>  ·  <cur> of <total>", the bare title when the guide has no steps, "Quests" with no quest. */
export function collapsedTitle(view: TrackerView): string {
  if (view.mode !== 'quest') return QP_TITLE;
  const s = buildStepsView(view, false);
  return s.total > 0 ? `${view.title}${QP_TITLE_SEP}${s.currentNumber} of ${s.total}` : view.title;
}

// ---------------------------------------------------------------- header

/** "Lv 12+", or null when the quest has no minimum level. */
export function levelPill(levelMin: number): string | null {
  return levelMin > 0 ? `Lv ${levelMin}+` : null;
}

const KIND_LABEL: Record<QuestKind, string | null> = { unknown: null, once: 'Once', daily: 'Daily', repeatable: 'Repeatable' };
/** "Daily", "Once" or "Repeatable"; null when the kind is unknown. */
export function kindPill(kind: QuestKind): string | null { return KIND_LABEL[kind]; }

/** How many steps of the tracked quest would still pay this character a quest stamp (a done step no longer counts). */
export function stampCount(view: Pick<TrackerView, 'rows'>): number {
  let n = 0;
  for (const r of view.rows) if (r.earnsStamp && r.mark !== 'done') n++;
  return n;
}

/** The stamp pill's tooltip and aria-label: "1 quest stamp still to earn" / "3 quest stamps still to earn". */
export function stampPillText(n: number): string { return `${n} quest stamp${n === 1 ? '' : 's'} still to earn`; }

/** One piece of a step's text: plain, or a map-coordinate pair the player can click to pin. `label` is the suggested pin label. */
export type StepTextPart = { kind: 'text'; text: string } | { kind: 'coords'; text: string; ns: number; ew: number; label: string };

const PIN_LABEL_MAX_BYTES = 32;
const utf8Bytes = (t: string): number => new TextEncoder().encode(t).length;

/**
 * The pin label for coordinates that follow `before`: the place named just ahead of them ("... to Hagra's Holdfast "), when it
 * is short enough for a pin label, else the coordinates themselves.
 */
export function coordsPinLabel(before: string, coordsText: string): string {
  let t = before.replace(/[\s(,;:-]+$/, '').replace(/\s+(?:to|at|in|near|by|from)$/i, '').trim();
  const lead = /^.*\b(?:to|at|in|near|by|from|reach|visit|find)\s+(?:the\s+)?/i.exec(t);
  if (lead && lead[0].length < t.length) t = t.slice(lead[0].length);
  t = t.replace(/^[\s,;:.-]+/, '').replace(/^(?:the|to|at|near)\s+/i, '').trim();
  if (t.length > 0 && utf8Bytes(t) <= PIN_LABEL_MAX_BYTES && !/[.!?,]/.test(t) && /^\p{Lu}/u.test(t) && !startsLikeInstruction(t)) return t;
  return coordsText;
}

/** A single verb-like word that starts an instruction, never a place name. */
const VERB_WORD = /^(?:meet|go|from|head|run|walk|return|travel|find|talk|speak|kill|bring|use)$/i;
/** A verb-like first word with nothing capitalised after it ("Go", "Meet me"); "Return Point" is still a name. */
function startsLikeInstruction(t: string): boolean {
  const [first, ...rest] = t.split(/\s+/);
  return VERB_WORD.test(first!) && !rest.some((w) => /^\p{Lu}/u.test(w));
}

/**
 * Splits step text into plain parts and clickable map-coordinate pairs ("48.2N, 88.5W", "48.2N 88.5W", with or without
 * parentheses). Pure; the parts joined give the original text back.
 */
export function splitStepText(text: string): StepTextPart[] {
  const re = new RegExp(String.raw`(?<![\w.])(\(\s*)?${MAP_COORDS_SOURCE}(\s*\))?`, 'gi');
  const parts: StepTextPart[] = [];
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let start = m.index;
    let full = m[0];
    // Keep parentheses out of the link unless both are present; a lone one stays plain text.
    const open = m[1] !== undefined, close = m[m.length - 1] !== undefined;
    if (open !== close) {
      if (open) { start += m[1]!.length; full = full.slice(m[1]!.length); }
      else full = full.slice(0, full.length - m[m.length - 1]!.length);
    }
    const inner = full.replace(/^\(\s*|\s*\)$/g, '');
    const c = parseMapCoordsText(inner);
    if (!c) continue;
    if (start > last) parts.push({ kind: 'text', text: text.slice(last, start) });
    parts.push({ kind: 'coords', text: full, ns: c.ns, ew: c.ew, label: coordsPinLabel(text.slice(0, start), inner) });
    last = start + full.length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts.length > 0 ? parts : [{ kind: 'text', text }];
}

export interface RewardTip {
  /** Always "Reward". */
  header: string;
  lines: string[];
  /** The bag is drawn dim (nothing is known about the reward). */
  dim: boolean;
}

/** The reward tooltip: the server's lines when derived; a working line while pending; "Reward not listed" when unknown (or derived with nothing to show). */
/**
 * Where the fixed reward tooltip goes: its left edge under the bag's, clamped inside the viewport (4px margin); 4px below the
 * bag, or above it when it would run off the bottom. Pure.
 */
export function tipPosition(bag: { left: number; top: number; bottom: number }, tipW: number, tipH: number, vw: number, vh: number): { left: number; top: number } {
  const left = Math.max(4, Math.min(bag.left, vw - tipW - 4));
  const below = bag.bottom + 4;
  const top = below + tipH > vh - 4 ? Math.max(4, bag.top - tipH - 4) : below;
  return { left, top };
}

export function rewardTip(reward: QuestReward): RewardTip {
  if (reward.status === 'pending') return { header: 'Reward', lines: [QP_REWARD_PENDING_TEXT], dim: false };
  if (reward.status === 'derived' && reward.lines.length > 0) return { header: 'Reward', lines: [...reward.lines], dim: false };
  return { header: 'Reward', lines: [QP_REWARD_UNKNOWN_TEXT], dim: true };
}

// ---------------------------------------------------------------- pins (the Pins window's rows)

export interface IndicatorRow {
  /** 'quest' is the tracked quest's pin; 'pin' is a player pin slot. */
  kind: 'quest' | 'pin';
  /** The pin slot (1 to 5) for a player pin, 0 for the quest pin. */
  slot: number;
  colour: string;
  label: string;
  where: string;
  hidden: boolean;
  unreachable: boolean;
  /** The quest has no pin for this step: the row says so and has no eye; it is not counted. */
  noMarker: boolean;
  /** A quest-flag player pin (the server's): eye and a lock, no rename or clear. */
  serverOwned: boolean;
}

export interface IndicatorsView {
  rows: IndicatorRow[];
  shown: number;
  total: number;
  /** "Pins 2/3". */
  headerText: string;
  /** The full phrase, "Pins 2/3 shown", for the title and aria-label. */
  headerLabel: string;
  /** "Hide all" while every indicator is shown, "Show all" otherwise; null with nothing to toggle. */
  allText: string | null;
  /** The server has the pins feature off: the section says so instead of listing pins. */
  pinsOff: boolean;
  /** At least one player-owned pin (not a quest-flag pin) exists: Clear all is offered. */
  hasPlayerPins: boolean;
}

/** The Pins window's list: the quest pin first (when a quest is tracked), then every used player pin slot. Empty slots are not listed. */
export function buildIndicators(view: Pick<TrackerView, 'mode' | 'title' | 'pinLine'>, questPinHidden: boolean, pins: readonly PinsPanelRow[], pinsEnabled: boolean): IndicatorsView {
  const rows: IndicatorRow[] = [];
  if (view.mode === 'quest') {
    const line = view.pinLine;
    rows.push({
      kind: 'quest', slot: 0, colour: QUEST_PIN_COLOR, label: `Quest: ${view.title}`,
      where: line ? line.text : QP_NO_MARKER_TEXT, hidden: line !== null && questPinHidden,
      unreachable: !!line && line.unreachable, noMarker: line === null, serverOwned: true,
    });
  }
  if (pinsEnabled) {
    for (const p of pins) {
      if (p.empty) continue;
      rows.push({ kind: 'pin', slot: p.slot, colour: p.colour, label: p.label, where: p.where, hidden: p.hidden, unreachable: false, noMarker: false, serverOwned: p.isQuest });
    }
  }
  const counted = rows.filter((r) => !r.noMarker);
  const total = counted.length;
  const shown = counted.filter((r) => !r.hidden).length;
  return {
    rows, shown, total, headerText: `Pins ${shown}/${total}`, headerLabel: `Pins ${shown}/${total} shown`,
    allText: total === 0 ? null : shown === total ? 'Hide all' : 'Show all',
    pinsOff: !pinsEnabled,
    hasPlayerPins: rows.some((r) => r.kind === 'pin' && !r.serverOwned),
  };
}

/** What a player-pin row offers: the eye always, rename and clear only on the player's own. A quest-flag pin gets the lock instead. */
export function indicatorActions(row: IndicatorRow): Array<'eye' | 'rename' | 'clear' | 'lock'> {
  if (row.noMarker) return [];
  if (row.kind === 'quest') return ['eye'];
  return row.serverOwned ? ['eye', 'lock'] : ['eye', 'rename', 'clear'];
}

/** The slots a "Hide all" or "Show all" press must send an op for: the player pins whose state differs from the wanted one. */
export function pinSlotsToToggle(rows: readonly IndicatorRow[], hide: boolean): number[] {
  return rows.filter((r) => r.kind === 'pin' && r.hidden !== hide).map((r) => r.slot);
}

// ---------------------------------------------------------------- nav-to

export const NAV_PENDING_TEXT = 'Planning route...';
export const NAV_STOP_TEXT = 'Stop';

/** The short line for each Cleared reason; null hides the box (Stopped, and reasons that carry nothing to say). */
export function navClearedText(reason: number): string | null {
  switch (reason) {
    case NavClearReason.NoRoute: return 'No known route by portal.';
    case NavClearReason.OtherRealm: return 'This pin is in another world.';
    case NavClearReason.NotHere: return 'Routes are not available here.';
    case NavClearReason.TargetGone: return 'Target is gone.';
    case NavClearReason.GraphFailed: return 'Route planner unavailable.';
    case NavClearReason.Arrived: return 'You have arrived.';
    case NavClearReason.NotReady: case NavClearReason.TooSoon: return NOTE_NOT_READY;
    case CLIENT_ROUTE_LOST: return NOTE_ROUTE_LOST;
    case CLIENT_NO_ANSWER: return NOTE_NO_ANSWER;
    default: return null;
  }
}

/** The nav indicator number of a row: 0 for the quest pin, the slot (1 to 5) for a player pin. Never the row's position. */
export function navIndicatorOf(row: Pick<IndicatorRow, 'slot'>): number { return row.slot; }

export interface NavButtonView {
  /** The row has a route button: a player pin's, while the feature is on. The quest pin has none here (its Directions sit on its quest step). */
  visible: boolean;
  /** This row's route is pending or active: the button stops it. */
  active: boolean;
  ariaLabel: string;
}

export function navButtonView(row: IndicatorRow, state: NavState): NavButtonView {
  if (state.kind === 'disabled' || row.noMarker || row.kind === 'quest') return { visible: false, active: false, ariaLabel: '' };
  const active = (state.kind === 'pending' || state.kind === 'route') && state.indicator === navIndicatorOf(row);
  return { visible: true, active, ariaLabel: `${active ? 'Stop route to' : 'Route to'} ${row.label}` };
}

const NAV_KIND_TAG: Record<number, { glyph: string; name: string }> = {
  [NavStepKind.Walk]: { glyph: 'W', name: 'Walk' },
  [NavStepKind.Portal]: { glyph: 'P', name: 'Portal' },
  [NavStepKind.Talk]: { glyph: 'T', name: 'Talk' },
  [NavStepKind.Recall]: { glyph: 'R', name: 'Recall' },
  [NavStepKind.Gem]: { glyph: 'G', name: 'Gem' },
};

export interface NavStepRow {
  number: number;
  tag: string;
  tagName: string;
  /** The server's label, shown as text only. */
  text: string;
  /** "40 m" / "2.3 km", or '' under 1 m. */
  distance: string;
  /** The whole display line ("2/3 Take Portal to Holtburg (10 m)"), for the row's tooltip. */
  line: string;
  state: 'done' | 'current' | 'ahead';
  locked: boolean;
}

export type NavBoxView =
  | { kind: 'pending'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'route'; rows: NavStepRow[]; footer: string };

/** What sits under the indicator row `indicator`: the steps, the planning line or a no-route note; null when nothing does. */
export function buildNavBox(indicator: number, state: NavState): NavBoxView | null {
  if (state.kind === 'none' || state.kind === 'disabled' || state.indicator !== indicator) return null;
  if (state.kind === 'pending') return { kind: 'pending', text: NAV_PENDING_TEXT };
  if (state.kind === 'cleared') {
    const text = navClearedText(state.reason);
    return text === null ? null : { kind: 'note', text };
  }
  const total = state.steps.length;
  const rows = state.steps.map((s, i): NavStepRow => {
    const tag = NAV_KIND_TAG[s.kind] ?? { glyph: '?', name: 'Step' };
    return {
      number: i + 1, tag: tag.glyph, tagName: tag.name, text: s.label,
      distance: s.distance >= 1 ? formatDistance(s.distance) : '',
      line: stepLine(i, total, s.label, s.distance),
      state: i < state.current ? 'done' : i === state.current ? 'current' : 'ahead',
      locked: (s.flags & NavStepFlag.Locked) !== 0,
    };
  });
  return { kind: 'route', rows, footer: `Step ${Math.min(state.current + 1, total)} of ${total}` };
}

// ---------------------------------------------------------------- "Quest started"

/** The most recent started-but-untracked quest, for the "Just started" row, and the toast that announces it. */
export class StartedNotices {
  private latestHeld: QuestStarted | null = null;
  private toastHeld: { started: QuestStarted; untilMs: number } | null = null;

  /** A kind 3 update arrived. Never for the tracked quest. The newest replaces the older row and toast. */
  onStarted(s: QuestStarted, trackedId: string, nowMs: number): void {
    if (s.questId === '' || s.questId === trackedId) return;
    this.latestHeld = s;
    this.toastHeld = { started: s, untilMs: nowMs + QP_TOAST_MS };
  }

  /** The tracked quest changed: a started quest that is now the tracked one has no row and no toast, for good. */
  sync(trackedId: string): void {
    if (trackedId !== '' && this.latestHeld?.questId === trackedId) this.latestHeld = null;
    if (trackedId !== '' && this.toastHeld?.started.questId === trackedId) this.toastHeld = null;
  }

  /** The row to show, or null. */
  row(): QuestStarted | null { return this.latestHeld; }
  /** The toast to show now, or null once its 12 s are up. */
  toast(nowMs: number): QuestStarted | null {
    if (this.toastHeld && nowMs >= this.toastHeld.untilMs) this.toastHeld = null;
    return this.toastHeld ? this.toastHeld.started : null;
  }
  dismissToast(): void { this.toastHeld = null; }
  dismissRow(): void { this.latestHeld = null; }
  /** The session ended. */
  clear(): void { this.latestHeld = null; this.toastHeld = null; }
}

/** The toast's second line: "Lv 12+" with the kind after it when known; '' when it has neither. */
export function startedSubline(s: Pick<QuestStarted, 'levelMin' | 'kind'>): string {
  return [levelPill(s.levelMin), kindPill(s.kind)].filter((x): x is string => x !== null).join('  ');
}
