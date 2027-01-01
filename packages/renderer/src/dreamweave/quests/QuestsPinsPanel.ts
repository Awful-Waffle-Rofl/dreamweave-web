/**
 * DreamWeave Quests: the tracked quest's window (window id 21), replacing the old quest tracker overlay. A DOM window on the page,
 * docked top-left under the HUD row by default, snappable and resizable from its bottom-right corner, foldable to its title bar, closable
 * (a HUD icon reopens it). Player pins live in their own Pins window (pins/PinsWindow.ts, opened from the radar's pin button); the pin rows
 * this window still gets serve only the coordinate links in step text. It holds no quest or pin state: main.ts hands it a TrackerView and the
 * pin rows every frame, and every action is a callback in `deps`. Server text only ever reaches the DOM through textContent.
 *
 * Under the title bar it has tabs: Quest (all of the above) and the bodies of qpTab.ts (Kill tasks, Stamps) while they have something
 * to show. The window owns the frame, the tab row, the size and each tab's scroll position. Another tab's body element is made when the
 * tab comes on screen and is then never detached, moved or rebuilt until it leaves, so a press inside it cannot lose its click.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setRynthTier } from '../ui/rynthTiers.js';
import { QUEST_TRACKER_WINDOW_ID, clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { PinOp, type PinRequestArgs } from '../pins/pinWire.js';
import { pinPlaceOfCoords } from '../pins/pinMapView.js';
import type { PinsPanelRow } from '../pins/pinsPanelModel.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { QUESTS_PINS_DEFAULT_DX, QUESTS_PINS_DEFAULT_DY } from '../ui/snap/snapModel.js';
import { placePanel, wireSnapPanelDrag } from '../ui/snap/snapPanelDrag.js';
import { capHeight, type HeightRect } from '../ui/snap/snapHeight.js';
import type { DragHold } from '../ui/snap/dragHold.js';
import { fitSize, maxWindowHeight } from '../ui/snap/fitWindow.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { WindowOpacity } from '../ui/windowOpacity.js';
import { subStepPage, type QuestStarted } from './questTracker.js';
import type { NavState } from '../nav/navStore.js';
import type { QpTabBody, QpTabId } from './qpTab.js';
import { ToastQueue, type QpToast } from './toastQueue.js';
import { groupDigits, rewardList, waitingText, type StampNotice, type StampReward } from './stampRewards.js';
import { CLOCK_SHAPES } from './clockIcon.js';
import { DIRECTIONS_ICON_ATTRS, DIRECTIONS_ICON_SHAPES, directionsLabel } from './directionsIcon.js';
import { buildLegBox, type LegBoxView, type QuestDirections } from './questDirections.js';
import {
  TRACKER_COMPLETE_TEXT, TRACKER_EMPTY_TEXT, TRACKER_GUIDE_MISSING_TEXT, TRACKER_MARK_COMPLETE_TEXT, TRACKER_SEASON_CLOSED_TEXT, TRACKER_MARK_STEP_TEXT, TRACKER_SKIP_STEP_TEXT, TRACKER_UNMARK_STEP_TEXT, TRACKER_UNSKIP_STEP_TEXT, isSkippedGuided,
  type TrackerRowView, type TrackerView,
} from './questTrackerPanelModel.js';
import {
  DEFAULT_QP_UI, QP_HEIGHT_MIN, QP_HEIGHT_REV, QP_REFRESH_MS, QP_TITLE, QP_WIDTH_DEFAULT, QP_WIDTH_MAX, QP_WIDTH_MIN, StartedNotices,
  buildStepsView, clampQpSize, collapsedTitle, kindPill, levelPill, questsPinsBackgroundAlpha, rewardTip, tipPosition, splitStepText, stampCount, stampPillText,
  QP_DISABLED_TEXT, QP_SOURCE_TEXT, QP_SOURCE_WIKI_FALLBACK_TIP, QP_SOURCE_WIKI_TEXT,
  NAV_PENDING_TEXT, startedSubline, stepsExpanded, visibleSteps, type QpUiState, type StepsView,
} from './questsPinsModel.js';
import { asRandomQuestButton } from './randomQuestButton.js';

/** One footer button: label, action, disabled, tooltip; or a button already built. */
type ButtonDef = [string, () => void, boolean?, string?] | HTMLButtonElement;

const PENDING_SLOT_MS = 5000;
export const QUESTS_PINS_ROOT_ID = 'dw-quests-pins';
/** The size the layout assumes for a Quests window that has never been open: a dock is judged by it. */
export const QP_DEFAULT_SIZE = { w: QP_WIDTH_DEFAULT, h: QP_HEIGHT_MIN };
export const QUEST_TOAST_ROOT_ID = 'dw-quest-started-toast';
const TRACK_BUSY_TEXT = 'Busy - try again';
const TRACK_BUSY_MS = 2500;
const STYLE_ID = 'dw-quests-pins-style';
/** Mark complete re-enables after this long with no tracker update, so a reply that never arrives cannot leave it greyed for good. */
export const DONE_TIMEOUT_MS = 5000;
/** The per-step Mark done / Unmark controls re-enable on the same terms. */
export const STEP_MARK_TIMEOUT_MS = DONE_TIMEOUT_MS;
/** Where the window opens with no layout and no saved spot: the same top-left spot as the snap default, under the HUD button row. */
const FALLBACK_LEFT = QUESTS_PINS_DEFAULT_DX;
const FALLBACK_TOP = QUESTS_PINS_DEFAULT_DY;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** The tabs in the order of the row. Quest is always there, the others while their body says so. */
type OtherTab = Exclude<QpTabId, 'quest'>;
const OTHER_TABS: readonly OtherTab[] = ['killTasks', 'stamps'];
const TAB_NAMES: Record<QpTabId, string> = { quest: 'Quest', killTasks: 'Kill tasks', stamps: 'Stamps' };

/** Makes `parts` the element's children, in order, without detaching or moving one that is already where it belongs. */
function setChildren(el: Element, parts: readonly Element[]): void {
  for (const c of Array.from(el.children)) if (!parts.includes(c)) c.remove();
  parts.forEach((p, i) => { if (el.children[i] !== p) el.insertBefore(p, el.children[i] ?? null); });
}

/** What main.ts builds for each redraw. */
export interface QuestsPinsInput {
  tracker: TrackerView;
  pins: { rows: PinsPanelRow[]; enabled: boolean };
}

export interface QuestsPinsGeometry { x?: number; y?: number; w?: number; h?: number }

export interface QuestsPinsDeps {
  untrack(): void;
  /** Mark complete (op 5): once per click; false when the request was not sent. The panel holds the button disabled until the next tracker update. */
  done(): boolean;
  /** Mark one step done (op 6). Same contract as `done`. */
  markStep(stepIndex: number, questId: string): boolean;
  /** Take the player's mark off one step (op 7). Same contract as `markStep`. */
  unmarkStep(stepIndex: number, questId: string): boolean;
  /** Track a quest by id (op 1): the toast's and the Just started row's button. */
  /** True when the request was sent; false when the request limiter refused it (the toast and row then stay). */
  track(questId: string): boolean;
  random(): void;
  /** Opens the Quest List window (the same as Ctrl+J). */
  openList(): void;
  openUrl(url: string): void;
  pinRequest(req: PinRequestArgs): void;
  say(text: string): void;
  loadUi(): QpUiState;
  saveUi(s: QpUiState): void;
  /** The player's Pin show/hide choice for this character (true: the quest pin is hidden in the world, radar and map). */
  loadPinHidden(): boolean;
  savePinHidden(hidden: boolean): void;
  /** The saved window geometry (position, size), or null. */
  loadGeometry(): QuestsPinsGeometry | null;
  saveGeometry(g: QuestsPinsGeometry): void;
  /** True after the server said Disabled: the quest part of the window goes (the pins stay). */
  isDisabled(): boolean;
  /** The snap framework's place for this window at this size (window 21's layout entry), or null when it has none. */
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  /** Drops the height this browser alone stored, without writing the web layout. */
  dropStoredHeight?(): void;
  /** After an open, close, drag or resize: fit, docks and the screen clamp. */
  settled?(): void;
  /** A move or resize drag begins: layout settles wait for it (dragHold.ts). */
  holdDrag?(element: () => Element | null, abort: () => void): DragHold | null;
  /** The snap framework's say on a resize; the window takes the rect it returns. */
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  /** The snap hooks for a title-bar drag. */
  snapHooks?(): WindowSnapHooks | null;
  /** The Quests HUD icon is wanted exactly while the window is closed. */
  onIconVisible?(visible: boolean): void;
  /** The shared window-opacity options (the two chat opacity options, present once set). Absent: fully opaque. */
  windowOpacity?(): ChatOpacityOptions;
  /** Nav-to, read only: the held route state (the sub-steps under a step are drawn from it) and its change counter. Absent: no Directions. */
  nav?: {
    state(): NavState;
    /** Bumps on every state change; a change forces a redraw. */
    version(): number;
  };
  /** Directions for the current step (questDirections.ts): the local toggle behind the step's Directions button. Absent: no Directions. */
  directions?: QuestDirections;
  /** The window changed its height by itself: whatever is docked to it has to follow. */
  resized?(): void;
  /** The Kill tasks and Stamps tabs. Asked once, at the first frame: main.ts makes them after this window. */
  tabs?(): Partial<Record<'killTasks' | 'stamps', QpTabBody>>;
  /** Windows that an unsized window on Kill tasks or Stamps stops above and scrolls instead (the toolbar, the main chat). */
  keepClear?(): ReadonlyArray<HeightRect>;
  /** The player closed the window. */
  closed?(): void;
  /** The player opened the window (the HUD icon, the keybind, Options, Track) or picked its Kill tasks tab. */
  playerOpened?(window: 'quests' | 'killTasks'): void;
  /** The stamp rewards Watari Jun holds, for the folded title and the pop-up; `version` moves with every change of the store. */
  stamps?(): { waiting: readonly StampReward[]; version: number };
}

function css(): string {
  const r = `#${QUESTS_PINS_ROOT_ID}`;
  const t = `#${QUEST_TOAST_ROOT_ID}`;
  return `
${r}{position:fixed;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r}{max-height:calc(100vh - ${QUESTS_PINS_DEFAULT_DY}px)}
${r}.dwqp-sized .dwqp-body{flex:1;min-height:0;overflow-y:auto}
${r}.dwqp-capped .dwqp-body{min-height:0;overflow-y:auto}
${r} .dwqp-body{display:flex;flex-direction:column;gap:6px}
${r} .dwqp-tabbody{min-height:0;overflow-y:auto;overflow-x:hidden}
${r} .dwqp-body,${r} .dwqp-tabbody,${r} .dwqp-steps{scrollbar-width:thin;scrollbar-color:#8a713a transparent}
${r} .dwqp-tabbody>*{flex:none}
${r} .dwqp-tabs{flex:none;display:flex;gap:2px;height:26px;box-sizing:border-box;border-bottom:1px solid #2a2614}
${r} .dwqp-tab{display:flex;align-items:center;gap:5px;padding:0 8px;background:none;border:0;border-bottom:2px solid transparent;color:#b9ae8a;font:inherit;font-weight:600;white-space:nowrap;cursor:pointer}
${r} .dwqp-tab[aria-pressed="true"]{color:#e4cc83;border-bottom-color:#c9a04a}
${r} .dwqp-tab:focus-visible{outline:2px solid #ffd24a;outline-offset:-2px}
${r} .dwqp-tab-count{font-weight:400}
${r} .dwqp-tab-count:empty{display:none}
${r} .dwqp-tab-dot{width:7px;height:7px;border-radius:50%;background:#ffd24a}
${r} .dwqp-tab-dot[hidden]{display:none}
${r} .dwqp-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between;gap:6px;padding-right:12px}
${r} .dwqp-title-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwqp-fold,${r} .dwqp-x{flex:none;cursor:pointer;color:#b9ae8a;width:16px;text-align:center}
${r} .dwqp-waiting{flex:none;display:flex;align-items:center;gap:4px;height:18px;padding:0 7px;box-sizing:border-box;border-radius:9px;
  background:#ffd24a;color:#16140a;font:700 11px/18px Inter,system-ui,sans-serif}
${r} .dwqp-grip{position:absolute;right:1px;bottom:1px;width:9px;height:9px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,#c9a04a 50%,#c9a04a 58%,transparent 58%,transparent 72%,#c9a04a 72%,#c9a04a 80%,transparent 80%)}
/* A 14px hit area around the 9px grip, kept inside the root padding on its inner sides so it never covers the body's scrollbar. */
${r} .dwqp-grip::after{content:"";position:absolute;right:-6px;bottom:-6px;width:14px;height:14px}
${r} .dwqp-qhead{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
${r} .dwqp-qtitle{font-weight:600;color:#e4cc83;min-width:0;overflow-wrap:anywhere}
${r} .dwqp-pill{border:1px solid #2a2614;border-radius:10px;padding:0 6px;font-size:11px;color:#b9ae8a;white-space:nowrap}
${r} .dwqp-bagwrap{position:relative;flex:none}
${r} .dwqp-bag{display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;background:none;border:1px solid transparent;border-radius:6px;color:#e4cc83;cursor:default}
${r} .dwqp-bag:hover,${r} .dwqp-bag:focus-visible{border-color:#c9a04a;outline:none}
${r} .dwqp-bag.dwqp-dim{opacity:.4}
${r} .dwqp-tip{display:none;position:fixed;left:0;top:0;z-index:1;width:max-content;max-width:240px;box-sizing:border-box;padding:6px 8px;background:#16140a;border:1px solid #c9a04a;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.6);user-select:text}
${r} .dwqp-bagwrap:hover .dwqp-tip,${r} .dwqp-bagwrap:focus-within .dwqp-tip{display:block}
${r} .dwqp-tip-head{color:#e4cc83;font-weight:600}
${r} .dwqp-tip-line{color:#e9e1c8;font-size:12px}
${r} .dwqp-badge{display:inline-block;border:1px solid #c9a04a;border-radius:4px;padding:0 5px;font-size:11px;color:#e4cc83;align-self:flex-start}
${r} .dwqp-progress{color:#b9ae8a;font-size:12px}
${r} .dwqp-bar{display:flex;gap:3px;align-items:center}
${r} .dwqp-seg{position:relative;flex:1;height:8px;border-radius:2px;box-sizing:border-box;border:1px solid #5c4b22}
${r} .dwqp-seg-done{background:#7fc47f;border-color:#7fc47f}
${r} .dwqp-seg-current{background:#ffd24a;border-color:#ffd24a}
${r} .dwqp-seg-skipped{background:#8a8470;border-color:#8a8470}
/* Optional: a bright dashed outline in every state, over the state's own fill. */
${r} .dwqp-seg.dwqp-seg-opt{border:2px dashed #f4ecd0;background-clip:padding-box}
/* A stamp the optional step still pays: the stamp icon's gold, a small square centred in the segment, ringed dark so it reads on any fill. */
${r} .dwqp-seg-stamp{position:absolute;left:50%;top:50%;width:4px;height:4px;margin:-2px 0 0 -2px;background:#e4cc83;box-shadow:0 0 0 1px #16140a}
${r} .dwqp-steps{display:flex;flex-direction:column;gap:3px;max-height:40vh;overflow-y:auto}
${r} .dwqp-step{display:flex;gap:6px;align-items:flex-start}
${r} .dwqp-text{flex:1;min-width:0;user-select:text}
${r} .dwqp-count{flex:none;color:#b9ae8a;font-size:12px}
${r} .dwqp-step.dwqp-done .dwqp-text{opacity:.7;text-decoration:line-through;color:#7fc47f}
${r} .dwqp-step.dwqp-skipped .dwqp-text{opacity:.7;text-decoration:line-through;color:#8a8470}
${r} .dwqp-step.dwqp-sub{margin-left:14px}
${r} .dwqp-sub-caption{margin:0 0 1px 14px;font-size:11px;color:#b9ae8a}
${r} .dwqp-step.dwqp-current .dwqp-text{color:#e4cc83;font-weight:600}
${r} .dwqp-step.dwqp-todo .dwqp-text,${r} .dwqp-step.dwqp-hidden .dwqp-text{opacity:.55}
/* A part of an any-order step can be done now: not dimmed like a future step. */
${r} .dwqp-step.dwqp-todo.dwqp-open .dwqp-text{opacity:1}
${r} .dwqp-stamppill{display:inline-flex;align-items:center;gap:3px;color:#e4cc83}
${r} .dwqp-coord{background:none;border:0;padding:0;color:#e4cc83;font:inherit;text-decoration:underline;cursor:pointer}
${r} .dwqp-coord:hover,${r} .dwqp-coord:focus-visible{color:#fff2c0}
${r} .dwqp-coord:focus-visible{outline:1px solid #c9a04a;outline-offset:1px}
${r} .dwqp-stamp{flex:none;color:#e4cc83;font-size:.9em;line-height:inherit}
${r} .dwqp-tag{color:#b9ae8a;font-size:11px}
${r} .dwqp-note{color:#b9ae8a;font-size:12px}
${r} .dwqp-status{color:#7fc47f;font-weight:600}
${r} .dwqp-link{align-self:flex-start;background:none;border:0;padding:0;color:#e4cc83;font:inherit;font-size:12px;text-decoration:underline;cursor:pointer}
${r} .dwqp-just{display:flex;gap:6px;align-items:center;border:1px dashed #c9a04a;border-radius:6px;padding:4px 6px}
${r} .dwqp-just-info{flex:1;min-width:0}
${r} .dwqp-just-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e4cc83}
${r} .dwqp-just-sub{color:#b9ae8a;font-size:11px}
${r} .dwqp-dir{flex:none;width:22px;height:22px;display:flex;align-items:center;justify-content:center;padding:0;background:#1a170e;border:1px solid #5a4a24;border-radius:4px;color:#b4a983;cursor:pointer}
${r} .dwqp-dir:hover{color:#e4cc83;border-color:#c9a04a}
${r} .dwqp-dir.dwqp-on{border-color:#ffd24a;background:#3a3010;color:#ffd24a}
${r} .dwqp-dir:focus-visible{outline:2px solid #e4cc83;outline-offset:1px}
${r} .dwqp-legs{margin:0 0 2px 14px;border-left:2px solid #ffd24a;padding:2px 0 2px 8px}
${r} .dwqp-legs.dwqp-legs-note{border-color:#7a5d2a;color:#e9d58e;font-size:12px}
${r} .dwqp-leg{display:grid;grid-template-columns:2.4em minmax(0,1fr) auto;gap:6px;align-items:baseline;padding:1px 0;color:#e9e1c8}
${r} .dwqp-leg-n{color:#b9ae8a;text-align:right}
${r} .dwqp-leg-text{min-width:0;overflow-wrap:anywhere;user-select:text}
${r} .dwqp-leg-lock{margin-left:4px;font-size:11px;color:#d98b6a}
${r} .dwqp-leg-d{color:#b9ae8a;font-size:12px;white-space:nowrap}
${r} .dwqp-leg.dwqp-leg-done{color:#8a8266;text-decoration:line-through}
${r} .dwqp-leg.dwqp-leg-cur{color:#ffd24a;font-weight:600}
${r} .dwqp-buttons{display:flex;flex-wrap:wrap;gap:4px;justify-content:space-between;margin-top:2px}
${r} .dwqp-buttons .dwqp-btn{flex:1 1 auto}
${r} .dwqp-buttons .dwqp-btn.dwqp-die{flex:none;margin-left:auto}
${r} .dwqp-btn{white-space:nowrap;flex:none;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 6px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwqp-btn:disabled{opacity:.5;cursor:default}
${r} .dwqp-step-btn{padding:0 5px;font-size:11px}
${t}{position:fixed;left:50%;top:48px;transform:translateX(-50%);box-sizing:border-box;max-width:min(420px,92vw);display:flex;gap:8px;align-items:center;padding:8px 10px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${t} .dwqp-toast-icon{flex:none;color:#7fc47f;display:flex}
${t} .dwqp-toast-icon.dwqp-toast-stamp{color:#ffd24a}
${t} .dwqp-toast-info{flex:1;min-width:0}
${t} .dwqp-toast-title{color:#e4cc83;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${t} .dwqp-toast-sub{color:#b9ae8a;font-size:11px}
${t} .dwqp-btn{white-space:nowrap;flex:none;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 7px;font:inherit;font-size:12px;cursor:pointer}
${t} .dwqp-x{flex:none;cursor:pointer;color:#b9ae8a;width:16px;text-align:center;background:none;border:0;padding:0;font:inherit}
`;
}

export class QuestsPinsPanel {
  private root: HTMLElement | null = null;
  private opacity: WindowOpacity | null = null;
  private toastEl: HTMLElement | null = null;
  private toastShown: QpToast | null = null;
  private toastShownBusy = false;
  private ui: QpUiState = { ...DEFAULT_QP_UI };
  private uiLoaded = false;
  private pinHiddenNow = false;
  private readonly notices = new StartedNotices();
  private readonly toasts = new ToastQueue();
  /** The quest the latest Quest started pop-up names, and the latest milestone pushed: what takes a pop-up away early. */
  private startedToastId = '';
  private stampNotice: StampNotice | null = null;
  private stampVersion = -1;
  /** Mark complete was clicked and no tracker update has arrived since (doneRev is the store revision at the click). */
  private doneBusy = false;
  private doneRev = -1;
  private doneAtMs = 0;
  /** A per-step Mark done / Unmark click was sent and no tracker update has arrived since; all step controls wait together. */
  private stepBusy = false;
  private stepRev = -1;
  private stepAtMs = 0;
  /** The newest store revision and clock update() has seen, so a click is stamped with what the panel last knew. */
  private seenRevision = -1;
  private seenNowMs = 0;
  private lastInput: QuestsPinsInput | null = null;
  private lastRevision = -1;
  private lastPinVersion = -1;
  private lastNavVersion = -1;
  private lastDirVersion = -1;
  /** Pin slots a coordinate click asked for that the feed has not shown filled yet: slot -> local clock ms it expires. */
  private readonly pendingSlots = new Map<number, number>();
  private lastDrawMs = -Infinity;
  /** What the window currently shows: an identical redraw is skipped, so scroll, selection and focus survive a tick. */
  private lastSig = '';
  private lastIcon: boolean | null = null;
  private lastHeight = -1;
  /** Until this clock time the toast and the Just started row say the request limiter refused a Track press. */
  private trackBusyUntilMs = 0;
  private bodies: Partial<Record<OtherTab, QpTabBody>> | null = null;
  /** The tab whose body is in the window, and that body; null while the window is closed, folded or not yet drawn. */
  private on: QpTabId | null = null;
  private bodyEl: HTMLElement | null = null;
  private tabRow: HTMLElement | null = null;
  private readonly tabButtons = new Map<QpTabId, HTMLButtonElement>();
  /** Where each tab's body (and the Quest tab's step list) was scrolled when it left the screen. Forgotten at a close. */
  private readonly scrolls = new Map<QpTabId, number>();
  private stepsScroll = 0;
  /** Each other tab's marks at the last frame: -1 not listed, else its count and dot. */
  private readonly marks: number[] = OTHER_TABS.map(() => -1);
  /** The saved height, read once a session (the Kill tasks tab asks every frame); undefined: not read. */
  private savedH: number | null | undefined;
  /** Something outside render() may have changed the height or the room for it. */
  private stale = false;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: QuestsPinsDeps) {}

  get isOpen(): boolean { return this.root !== null; }
  /** True when the player hid the quest pin (world, radar, map). Saved per character. */
  get pinHidden(): boolean { this.loadUiOnce(); return this.pinHiddenNow; }
  get uiState(): QpUiState { this.loadUiOnce(); return { ...this.ui }; }
  /** The tab on screen; null while the window is closed or folded. */
  get shownTab(): QpTabId | null { return this.root && !this.ui.collapsed ? this.effectiveTab() : null; }
  /** The height the player gave the window, null while it fits its content. */
  get sizedHeight(): number | null {
    if (this.savedH === undefined) {
      this.loadUiOnce(); // may drop a stale saved height first
      const h = this.deps.loadGeometry()?.h;
      this.savedH = typeof h === 'number' ? h : null;
    }
    const w = this.doc.defaultView;
    return this.savedH === null ? null : clampQpSize(QP_WIDTH_DEFAULT, this.savedH, w?.innerWidth ?? 1024, w?.innerHeight ?? 768).h;
  }

  /** Opens the window on this tab and saves the choice. A folded window unfolds for Kill tasks and Stamps, not for Quest. */
  showTab(tab: QpTabId): void {
    this.loadUiOnce();
    const unfold = tab !== 'quest' && this.ui.collapsed;
    this.setUi(unfold ? { tab, closed: false, collapsed: false } : { tab, closed: false });
    if (!this.root) { this.open(); return; }
    if (unfold) this.fitFold();
    this.redraw();
  }

  /** The snap layout placed the window, moved or not: the next update() measures its room again. */
  markPlaced(): void { this.stale = true; }

  setPinHidden(hidden: boolean): void {
    this.loadUiOnce();
    if (hidden === this.pinHiddenNow) return;
    this.pinHiddenNow = hidden;
    this.deps.savePinHidden(hidden);
    this.redraw();
  }

  /** The stored size was forgotten: an open window takes the default width and sizes to its content. Folding is kept. */
  resetSize(): void {
    this.savedH = undefined;
    if (!this.root) return;
    this.root.style.width = `${QP_WIDTH_DEFAULT}px`;
    this.root.style.height = '';
    this.root.style.maxHeight = '';
    this.root.classList.remove('dwqp-sized');
    this.lastHeight = -1;
    this.stale = true;
  }

  /** Reads the saved choices (and drops the old stored height) now, before the first copy of the layout is made. */
  prepare(): void { this.loadUiOnce(); }

  private loadUiOnce(): void {
    if (this.uiLoaded) return;
    this.uiLoaded = true;
    this.ui = { ...DEFAULT_QP_UI, ...this.deps.loadUi() };
    this.pinHiddenNow = this.deps.loadPinHidden();
    // The Indicators section left this window: a height saved while it was there is blank space now. Drop it once so the window sizes to its content.
    if (this.ui.heightRev < QP_HEIGHT_REV) {
      // Only this browser's old stored height goes: a height from the web layout is the player's own.
      this.deps.dropStoredHeight?.();
      this.ui = { ...this.ui, heightRev: QP_HEIGHT_REV };
      this.deps.saveUi({ ...this.ui });
    }
  }
  private setUi(patch: Partial<QpUiState>): void {
    this.loadUiOnce();
    this.ui = { ...this.ui, ...patch };
    this.deps.saveUi({ ...this.ui });
    this.syncIcon();
  }
  /** The HUD icon shows exactly while the window is closed. */
  private syncIcon(): void {
    const want = this.ui.closed;
    if (this.lastIcon === want) return;
    this.lastIcon = want;
    this.deps.onIconVisible?.(want);
  }
  /** The window-opacity options changed (a slider moved): repaint the background in place. */
  refreshOpacity(): void { this.opacity?.apply(); }
  /** True while the window is wanted (not closed by the player): the UI Options checkbox reads this. */
  get wanted(): boolean { return !this.uiState.closed; }
  /** The UI Options checkbox: ticking opens the window, unticking closes it as the player's choice. */
  setWanted(on: boolean): void {
    if (on) this.reopen();
    else if (this.root) this.userClose();
    else this.setUi({ closed: true });
  }
  private redraw(): void { if (this.lastInput) this.render(this.lastInput); }

  // ---- open / close

  /** Opens the window (no choice saved). */
  open(): void {
    if (this.root) return;
    this.loadUiOnce();
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.doc.createElement('div');
    root.id = QUESTS_PINS_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    setRynthTier(root, 'body-docked'); // under Rynth's windows while they show
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', QP_TITLE);
    this.applyStoredGeometry(root);
    // Keys typed in the rename field must not reach the game's key handlers.
    root.addEventListener('keydown', (e) => { if (isKeyboardField(e.target as Element | null)) e.stopPropagation(); });
    this.host.appendChild(root);
    this.root = root;
    // Background alpha only (text, buttons and the toast stay opaque); hover and focus pick the active value.
    this.opacity = new WindowOpacity(root, (engaged) => questsPinsBackgroundAlpha(this.deps.windowOpacity?.() ?? {}, engaged));
    this.lastRevision = -1;
    this.lastPinVersion = -1;
    this.lastDrawMs = -Infinity;
    this.lastSig = '';
    this.lastHeight = -1;
    this.syncIcon();
    this.redraw();
    this.deps.settled?.();
  }

  /** The stored size and place, drawn no larger than the screen and the room at the docked edge. */
  private applyStoredGeometry(root: HTMLElement): void {
    const w = this.doc.defaultView;
    const vw = w?.innerWidth ?? 1024;
    const vh = w?.innerHeight ?? 768;
    const g = this.deps.loadGeometry();
    const size = clampQpSize(g?.w ?? QP_WIDTH_DEFAULT, g?.h ?? 0, vw, vh);
    root.style.width = `${size.w}px`;
    const sized = !!g && typeof g.h === 'number' && !this.ui.collapsed;
    const room = fitSize({ h: size.h }, { w: vw, h: vh }, this.deps.snapHooks?.()?.heightAnchor(QUEST_TRACKER_WINDOW_ID)).h!;
    root.style.height = sized ? `${Math.max(QP_HEIGHT_MIN, room)}px` : '';
    root.classList.toggle('dwqp-sized', sized);
    if (g && typeof g.x === 'number' && typeof g.y === 'number') {
      const c = clampWindowPosition(g.x, g.y, size.w, 120, vw, vh);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`;
    } else {
      root.style.left = `${FALLBACK_LEFT}px`; root.style.top = `${FALLBACK_TOP}px`;
    }
  }

  /** The screen or the stored layout changed: an open window takes its stored size and place again. */
  reloadGeometry(): void {
    this.savedH = undefined;
    const root = this.root;
    if (!root || this.deps.snapHooks?.()?.isDragging(QUEST_TRACKER_WINDOW_ID)) return;
    this.applyStoredGeometry(root);
    root.style.maxHeight = '';
    this.lastHeight = -1;
    this.stale = true;
  }

  /** Removes the window without touching the player's choice (teardown). */
  close(): void {
    this.leaveTab(false);
    const wasOpen = this.root !== null;
    this.root?.remove();
    this.root = null;
    if (wasOpen) this.deps.settled?.();
    this.opacity = null;
    this.tabRow = null;
    this.tabButtons.clear();
    this.scrolls.clear();
    this.stepsScroll = 0;
  }

  /** The world session ended: the window goes, and the next character's saved choices are read afresh. */
  endSession(): void {
    this.close();
    this.removeToast();
    this.uiLoaded = false;
    this.lastInput = null;
    this.lastRevision = -1;
    this.lastPinVersion = -1;
    this.lastSig = '';
    this.doneBusy = false;
    this.stepBusy = false;
    this.notices.clear();
    this.toasts.clear();
    this.startedToastId = '';
    this.stampNotice = null;
    this.stampVersion = -1;
    this.savedH = undefined;
    this.stale = false;
    this.marks.fill(-1);
    if (this.lastIcon !== false) { this.lastIcon = false; this.deps.onIconVisible?.(false); }
  }

  /** The window's own close control: the player closed it, so it stays closed until the HUD icon or the keybind opens it. */
  userClose(): void {
    this.setUi({ closed: true });
    this.close();
    this.deps.closed?.();
  }

  /** The keybind and the HUD icon: closes an open window as the player's choice, or opens it. */
  toggle(): void {
    if (this.root) { this.userClose(); return; }
    this.setUi({ closed: false });
    this.open();
    this.deps.playerOpened?.(this.ui.tab === 'killTasks' ? 'killTasks' : 'quests');
  }

  /** The HUD icon: opens the window (it is only on screen while the window is closed). */
  reopen(): void {
    if (this.root) return;
    this.setUi({ closed: false });
    this.open();
    this.deps.playerOpened?.(this.ui.tab === 'killTasks' ? 'killTasks' : 'quests');
  }

  /** Track or Random was pressed from anywhere: the player wants to see the result. */
  reveal(): void {
    if (this.uiState.closed) this.reopen();
  }

  // ---- frame hook

  /** A kind 3 QuestStarted update arrived (main.ts forwards the store's event). Never announced for the tracked quest. */
  onQuestStarted(s: QuestStarted): void {
    const tracked = this.lastInput?.tracker.mode === 'quest' ? this.lastInput.tracker.questId : '';
    if (this.notices.onStarted(s, tracked)) {
      this.startedToastId = s.questId;
      this.toasts.push({ kind: 'started', started: s });
    }
    this.lastSig = '';
    this.redraw();
    this.syncToast(this.seenNowMs);
  }

  /** A stamp milestone was passed during play (main.ts forwards what StampNotices found). */
  onStampNotice(n: StampNotice): void {
    this.stampNotice = n;
    this.toasts.push({ kind: 'stamps', notice: n });
    this.syncToast(this.seenNowMs);
  }

  /** The store moved: a milestone pop-up with nothing left to collect goes, shown or still queued. */
  private syncStamps(): void {
    const s = this.deps.stamps?.();
    if (!s || s.version === this.stampVersion) return;
    this.stampVersion = s.version;
    const named = this.stampNotice?.rewards;
    if (named && !named.some((r) => s.waiting.some((w) => w.threshold === r.threshold && w.kind === r.kind))) {
      this.toasts.drop('stamps');
      this.stampNotice = null;
    }
  }

  /**
   * The per-frame hook. `build` is called only when a redraw is due: the store revision or the pin version changed, or
   * QP_REFRESH_MS passed (a cooldown line counts down, pin distances change as the player moves).
   */
  update(nowMs: number, revision: number, pinVersion: number, build: () => QuestsPinsInput): void {
    this.seenRevision = revision;
    this.seenNowMs = nowMs;
    // An update arrived (the click was answered), or none did in time (the reply was lost): either way the button is live again.
    if (this.doneBusy && (revision !== this.doneRev || nowMs - this.doneAtMs >= DONE_TIMEOUT_MS)) {
      this.doneBusy = false;
      this.lastRevision = -1; // a timeout changes no store revision: force the redraw that re-enables the button
    }
    if (this.stepBusy && (revision !== this.stepRev || nowMs - this.stepAtMs >= STEP_MARK_TIMEOUT_MS)) {
      this.stepBusy = false;
      this.lastRevision = -1;
    }
    this.loadUiOnce();
    this.syncIcon();
    this.syncStamps();
    this.syncToast(nowMs);
    this.syncTabs(nowMs);
    if (this.stale) { this.stale = false; this.place(); }
    const navVersion = this.deps.nav?.version() ?? 0;
    const dirVersion = this.deps.directions?.version ?? 0;
    const changed = revision !== this.lastRevision || pinVersion !== this.lastPinVersion || navVersion !== this.lastNavVersion || dirVersion !== this.lastDirVersion;
    this.lastNavVersion = navVersion;
    this.lastDirVersion = dirVersion;
    if (!changed && !(this.root && nowMs - this.lastDrawMs >= QP_REFRESH_MS)) return;
    const input = build();
    this.lastInput = input;
    const trackedId = input.tracker.mode === 'quest' ? input.tracker.questId : '';
    this.notices.sync(trackedId);
    if (trackedId !== '' && trackedId === this.startedToastId) this.toasts.drop('started');
    if (!this.root && !this.ui.closed) this.open();
    if (this.root) this.render(input);
    // After open(), which resets all three so a keybind open redraws on the next frame.
    this.lastRevision = revision;
    this.lastPinVersion = pinVersion;
    this.lastDrawMs = nowMs;
    this.syncToast(nowMs);
  }

  // ---- tabs

  private tabBodies(): Partial<Record<OtherTab, QpTabBody>> { return (this.bodies ??= this.deps.tabs?.() ?? {}); }
  private listed(id: QpTabId): boolean { return id === 'quest' || this.tabBodies()[id]?.available === true; }
  /** The chosen tab while it is there, else Quest. Falling back never writes the choice. */
  private effectiveTab(): QpTabId { return this.listed(this.ui.tab) ? this.ui.tab : 'quest'; }

  /** Every frame: the other tabs run whether or not they are on screen, and a change of their marks redraws the tab row. */
  private syncTabs(nowMs: number): void {
    const bodies = this.tabBodies();
    for (let i = 0; i < OTHER_TABS.length; i++) {
      const id = OTHER_TABS[i]!;
      const tab = bodies[id];
      if (!tab) continue;
      if (tab.update(nowMs) && id === this.on) this.stale = true;
      const mark = tab.available ? tab.count * 2 + (tab.dot ? 1 : 0) : -1;
      if (mark !== this.marks[i]) { this.marks[i] = mark; this.lastRevision = -1; }
    }
  }

  /** The body on screen is going: its scroll is kept (not at a close) and another tab is told to let go of the element. */
  private leaveTab(keepScroll: boolean): void {
    const on = this.on;
    if (on === null) return;
    if (keepScroll) {
      this.scrolls.set(on, this.bodyEl?.scrollTop ?? 0);
      if (on === 'quest') this.stepsScroll = (this.bodyEl?.querySelector('.dwqp-steps') as HTMLElement | null)?.scrollTop ?? 0;
    }
    this.on = null;
    this.bodyEl = null;
    if (on !== 'quest') this.tabBodies()[on]!.unmount();
  }

  /** The row under the title. Its buttons are updated in place, so a count that changes under a press does not take the button away. */
  private buildTabRow(on: QpTabId): HTMLElement {
    let row = this.tabRow;
    if (!row) {
      row = this.tabRow = this.el('div', 'dwqp-tabs');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', `${QP_TITLE} tabs`);
    }
    const buttons = (['quest', ...OTHER_TABS] as const).filter((id) => this.listed(id)).map((id) => {
      const b = this.tabButtons.get(id) ?? this.tabButton(id);
      const tab = id === 'quest' ? undefined : this.tabBodies()[id];
      b.setAttribute('aria-pressed', String(id === on));
      const count = b.children[1] as HTMLElement;
      const text = tab && tab.count > 0 ? String(tab.count) : '';
      if (count.textContent !== text) count.textContent = text;
      (b.children[2] as HTMLElement).hidden = !tab?.dot;
      return b;
    });
    setChildren(row, buttons);
    return row;
  }

  private tabButton(id: QpTabId): HTMLButtonElement {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = 'dwqp-tab';
    b.dataset.tab = id;
    const dot = this.el('span', 'dwqp-tab-dot');
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', 'Ready');
    b.append(this.el('span', 'dwqp-tab-name', TAB_NAMES[id]), this.el('span', 'dwqp-tab-count'), dot);
    b.addEventListener('click', (ev) => {
      // A pointer click leaves no focus behind (Enter opens chat in the game); a keyboard press keeps it.
      if (ev.detail > 0) b.blur();
      this.showTab(id);
      if (id === 'killTasks') this.deps.playerOpened?.('killTasks');
    });
    this.tabButtons.set(id, b);
    return b;
  }

  // ---- render

  render(input: QuestsPinsInput): void {
    this.lastInput = input;
    for (const r of input.pins.rows) if (!r.empty) this.pendingSlots.delete(r.slot);
    const root = this.root;
    if (!root) return;
    this.loadUiOnce();
    this.opacity?.apply(); // a redraw can remove the focused child: re-read hover and focus
    const view = this.effectiveView(input.tracker);
    const just = this.justStarted(view);
    const want = this.ui.collapsed ? null : this.effectiveTab();
    const marks = OTHER_TABS.map((id) => { const t = this.tabBodies()[id]; return t?.available ? [t.count, t.dot] : null; });
    const sig = JSON.stringify([this.ui, this.doneBusy, input.tracker, input.pins.enabled, just, this.trackBusy(), this.deps.nav?.state() ?? null, this.deps.directions?.active ?? false, this.deps.directions?.step ?? null, this.deps.directions?.waitingFor ?? null, want, marks, this.foldedWaiting()]);
    // place(): a height that changed under a drag is taken up here when the drag ends without a move.
    if (sig === this.lastSig) { this.syncStepButtons(); this.place(); return; } // the busy flag is not in the sig of the buttons: flip disabled in place
    this.lastSig = sig;
    const focusKey = this.focusKeyOf(this.doc.activeElement);
    const was = this.on;
    if (was !== want) this.leaveTab(true);
    const parts: HTMLElement[] = [this.buildTitle(view)];
    let prevSteps = 0;
    let prevBody = 0;
    let body: HTMLElement | null = null;
    if (want !== null) {
      if (OTHER_TABS.some((id) => this.listed(id))) parts.push(this.buildTabRow(want));
      if (want === 'quest') {
        const old = was === 'quest' ? this.bodyEl : null; // still in the page: its scroll is the live one
        prevSteps = old ? (old.querySelector('.dwqp-steps') as HTMLElement | null)?.scrollTop ?? 0 : this.stepsScroll;
        prevBody = old ? old.scrollTop : this.scrolls.get('quest') ?? 0;
        body = this.el('div', 'dwqp-body');
        if (just) body.appendChild(this.buildJust(just));
        if (view.mode === 'empty') body.append(...this.buildEmpty());
        else if (view.mode === 'quest') body.append(...this.buildQuest(view));
        if (view.mode === 'quest') body.appendChild(this.buildFooter(view));
        else if (view.mode === 'disabled') body.appendChild(this.el('div', 'dwqp-note', QP_DISABLED_TEXT));
      } else if (was === want) {
        body = this.bodyEl!;
      } else {
        body = this.el('div', 'dwqp-body dwqp-tabbody');
        body.addEventListener('click', () => this.place()); // a press that redrew the tab: take up its height now
      }
      parts.push(body);
    }
    if (!this.ui.collapsed) parts.push(this.buildGrip()); // a collapsed window is its title bar: nothing to resize
    root.classList.toggle('dwqp-sized', !this.ui.collapsed && root.style.height !== '');
    setChildren(root, parts);
    this.on = want;
    this.bodyEl = body;
    const mounted = want !== null && want !== 'quest' && want !== was;
    if (mounted) this.tabBodies()[want]!.mount(body!);
    if (focusKey && !root.contains(this.doc.activeElement)) this.restoreFocus(focusKey);
    if (want === 'quest') {
      const list = body!.querySelector('.dwqp-steps') as HTMLElement | null;
      if (list && prevSteps > 0) list.scrollTop = prevSteps;
      if (prevBody > 0) body!.scrollTop = prevBody;
    }
    this.syncStepButtons();
    this.place();
    // After place(): only a body held to its height can be scrolled.
    const at = mounted ? this.scrolls.get(want) ?? 0 : 0;
    if (at > 0) body!.scrollTop = at;
  }

  /** A stable identity for a focused control inside the window (its class and label), so a rebuild can focus its twin. */
  private focusKeyOf(el: Element | null): string | null {
    const root = this.root;
    if (!root || !el || el === this.doc.body || !root.contains(el) || !(el instanceof (this.doc.defaultView as any).HTMLElement)) return null;
    const h = el as HTMLElement;
    if (h.tagName === 'INPUT') return null;
    if (h.dataset.tab !== undefined) return `tab ${h.dataset.tab}`; // its count may change between the two
    // The Directions button's label flips between Directions and Stop on a press: its identity is the button, not the words.
    // Several parts of a step have a button each, so theirs also carry which.
    if (h.dataset.directions !== undefined) return h.dataset.part !== undefined ? `directions ${h.dataset.directions}` : 'directions';
    return `${h.className}|${h.getAttribute('aria-label') ?? ''}|${h.textContent ?? ''}`;
  }

  private restoreFocus(key: string): void {
    const root = this.root;
    if (!root) return;
    for (const c of Array.from(root.querySelectorAll<HTMLElement>('button'))) {
      if (this.focusKeyOf(c) === key) { c.focus(); return; }
    }
  }

  /** The quest part of the window is gone while the server says Disabled. */
  private effectiveView(v: TrackerView): TrackerView {
    return this.deps.isDisabled() && v.mode !== 'disabled' ? { ...v, mode: 'disabled' } : v;
  }

  /** The Just started row: the newest started-but-untracked quest. Never for the tracked quest. */
  private justStarted(view: TrackerView): QuestStarted | null {
    const s = this.notices.row();
    if (!s) return null;
    return view.mode === 'quest' && view.questId === s.questId ? null : s;
  }

  /** Sets the per-step controls' disabled state from the busy flag, in place (no rebuild, so the list keeps its scroll). */
  private syncStepButtons(): void {
    this.root?.querySelectorAll<HTMLButtonElement>('.dwqp-step-btn').forEach((b) => { b.disabled = this.stepBusy; });
  }

  /** Keeps the window where the snap layout says (a content change moves the top of a window docked above the chat), unless it has none. */
  private place(): void {
    const root = this.root;
    if (!root) return;
    const w = root.offsetWidth || parseInt(root.style.width, 10) || QP_WIDTH_DEFAULT;
    const dragging = this.deps.snapHooks?.()?.isDragging(QUEST_TRACKER_WINDOW_ID) ?? false;
    if (!dragging) this.cap(root, w);
    const h = root.offsetHeight;
    // At the CSS height cap the body scrolls (otherwise it never does when unsized, so the reward tooltip is not clipped by a scroll box).
    root.classList.toggle('dwqp-capped', h >= (this.doc.defaultView?.innerHeight ?? 768) - QUESTS_PINS_DEFAULT_DY - 1);
    if (h === this.lastHeight || dragging) return;
    this.lastHeight = h;
    const p = this.deps.placeFor?.(w, h);
    if (p) placePanel(root, p.x, p.y);
    this.deps.resized?.();
  }

  /** An unsized window on another tab stops above the windows to keep clear and scrolls; on Quest the CSS alone holds it. */
  private cap(root: HTMLElement, w: number): void {
    if (this.on === null || this.on === 'quest' || root.style.height) { root.style.maxHeight = ''; return; }
    capHeight({
      root, windowId: QUEST_TRACKER_WINDOW_ID, w, minH: QP_HEIGHT_MIN, screenH: () => this.doc.defaultView?.innerHeight ?? 768,
      placeFor: this.deps.placeFor, snapHooks: this.deps.snapHooks, keepClear: this.deps.keepClear,
    });
  }

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private svg(attrs: Array<[string, string]>, shapes: Array<[string, Array<[string, string]>]>): SVGElement {
    const svg = this.doc.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of attrs) svg.setAttribute(k, v);
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, a] of shapes) {
      const s = this.doc.createElementNS(SVG_NS, tag);
      for (const [k, v] of a) s.setAttribute(k, v);
      svg.appendChild(s);
    }
    return svg as SVGElement;
  }
  private strokeSvg(size: number, shapes: Array<[string, Array<[string, string]>]>): SVGElement {
    return this.svg([['viewBox', '0 0 24 24'], ['width', String(size)], ['height', String(size)], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']], shapes);
  }

  private btn(label: string, fn: () => void, disabled = false, cls = 'dwqp-btn'): HTMLButtonElement {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    if (disabled) b.disabled = true;
    b.addEventListener('click', fn);
    return b;
  }

  // ---- title bar, grip, drag, resize

  private buildTitle(view: TrackerView): HTMLElement {
    const title = this.el('div', 'dwqp-title');
    const fold = this.el('span', 'dwqp-fold', this.ui.collapsed ? '+' : '-');
    fold.title = this.ui.collapsed ? 'Expand' : 'Collapse';
    fold.addEventListener('click', () => this.toggleCollapsed());
    const text = this.el('span', 'dwqp-title-text', this.ui.collapsed ? collapsedTitle(view) : QP_TITLE);
    const x = this.el('span', 'dwqp-x', 'x');
    x.title = 'Close';
    x.addEventListener('click', () => this.userClose());
    title.append(fold, text);
    const waiting = this.foldedWaiting();
    if (waiting > 0) {
      const mark = this.el('span', 'dwqp-waiting');
      mark.title = waitingText(waiting);
      mark.append(this.stampGlyph(), this.doc.createTextNode(String(waiting)));
      title.appendChild(mark);
    }
    title.appendChild(x);
    title.title = 'Drag to move';
    wireSnapPanelDrag({
      doc: this.doc, handle: title, root: () => this.root, windowId: QUEST_TRACKER_WINDOW_ID, hooks: () => this.deps.snapHooks?.() ?? null,
      ignore: (t) => t.classList.contains('dwqp-x') || t.classList.contains('dwqp-fold'),
      hold: (element, abort) => this.deps.holdDrag?.(element, abort) ?? null,
      // The drop placed the followers for the height at the press; the content may have changed under the drag.
      moved: (r) => { this.deps.saveGeometry({ ...this.deps.loadGeometry(), x: r.x, y: r.y, w: r.w }); this.lastHeight = -1; this.place(); this.deps.settled?.(); },
    });
    return title;
  }

  /** The number the folded title carries: the waiting stamp rewards, 0 while unfolded. */
  private foldedWaiting(): number { return this.ui.collapsed ? this.deps.stamps?.().waiting.length ?? 0 : 0; }

  private toggleCollapsed(): void {
    const collapsed = !this.ui.collapsed;
    if (collapsed) this.leaveTab(true); // before the height goes: the browser clamps the body's scroll with it
    this.setUi({ collapsed });
    this.fitFold();
    this.redraw();
  }

  /** The window's height after a fold or an unfold. A saved height is for the unfolded window; folded, it is just its title bar. */
  private fitFold(): void {
    const root = this.root;
    if (!root) return;
    if (this.ui.collapsed) root.style.height = '';
    else {
      const g = this.deps.loadGeometry();
      if (g && typeof g.h === 'number') root.style.height = `${clampQpSize(g.w ?? QP_WIDTH_DEFAULT, g.h, this.doc.defaultView?.innerWidth ?? 1024, this.doc.defaultView?.innerHeight ?? 768).h}px`;
    }
    root.style.maxHeight = '';
    this.lastHeight = -1;
  }

  /** The resize grip at the bottom-right corner: the window grows downward and rightward, its top-left corner stays (the window is docked by its top). */
  private buildGrip(): HTMLElement {
    const grip = this.el('div', 'dwqp-grip');
    grip.title = 'Drag to resize';
    grip.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      if (!root || !w) return;
      const r = root.getBoundingClientRect();
      const startX = ev.clientX;
      const startY = ev.clientY;
      // Another tab grows with its content, so it may hang from its bottom edge; held there, it grows upward, above that edge.
      const anchor = this.on !== 'quest' ? this.deps.snapHooks?.()?.heightAnchor(QUEST_TRACKER_WINDOW_ID) : null;
      const most = anchor && 'bottom' in anchor ? r.bottom : w.innerHeight - r.top;
      let last = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      let moved = false;
      const move = (m: MouseEvent): void => {
        if (!moved && m.clientX === startX && m.clientY === startY) return;
        moved = true;
        const maxW = Math.max(QP_WIDTH_MIN, Math.min(QP_WIDTH_MAX, w.innerWidth - r.left));
        const nw = Math.min(Math.max(QP_WIDTH_MIN, r.width + m.clientX - startX), maxW);
        const nh = Math.min(Math.max(140, r.height + (m.clientY - startY)),
          Math.max(140, Math.min(most, w.innerHeight - QUESTS_PINS_DEFAULT_DY, maxWindowHeight(w.innerHeight))));
        const at = this.deps.adjustResize?.({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(nw), h: Math.round(nh) })
          ?? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(nw), h: Math.round(nh) };
        last = { x: Math.round(at.x), y: Math.round(at.y), w: Math.round(at.w), h: Math.round(at.h) };
        placePanel(root, last.x, last.y);
        root.style.width = `${last.w}px`;
        root.style.height = `${last.h}px`;
        root.style.maxHeight = '';
        root.classList.add('dwqp-sized');
      };
      const finish = (): void => {
        w.removeEventListener('mousemove', move);
        w.removeEventListener('mouseup', up);
      };
      const before = { left: root.style.left, top: root.style.top, width: root.style.width, height: root.style.height, maxHeight: root.style.maxHeight, marginLeft: root.style.marginLeft };
      const wasSized = root.classList.contains('dwqp-sized');
      // A resize cut off (blur, pointer cancel, teardown) is undone.
      const hold = this.deps.holdDrag?.(() => root, () => {
        finish();
        Object.assign(root.style, before);
        root.classList.toggle('dwqp-sized', wasSized);
      }) ?? null;
      const up = (): void => {
        finish();
        this.lastHeight = root.offsetHeight;
        // A press that never moved is no resize: the window must not become sized by it.
        if (!moved || this.ui.collapsed) { hold?.end(); return; }
        // A drag that left the height alone keeps the stored one: the one drawn may be fitted to this screen.
        const stored = this.deps.loadGeometry()?.h;
        const h = last.h === Math.round(r.height) && typeof stored === 'number' ? stored : last.h;
        this.savedH = h;
        this.deps.saveGeometry({ x: last.x, y: last.y, w: last.w, h });
        this.deps.settled?.();
        hold?.end();
      };
      w.addEventListener('mousemove', move);
      w.addEventListener('mouseup', up);
      ev.preventDefault();
      ev.stopPropagation();
    });
    return grip;
  }

  // ---- quest part

  private buildEmpty(): HTMLElement[] {
    return [
      this.el('div', 'dwqp-note', TRACKER_EMPTY_TEXT),
      this.buttons([['List', () => this.deps.openList()], this.randomButton()]),
    ];
  }

  private buildJust(s: QuestStarted): HTMLElement {
    const row = this.el('div', 'dwqp-just');
    const info = this.el('div', 'dwqp-just-info');
    info.appendChild(this.el('div', 'dwqp-just-title', `Just started: ${s.title}`));
    const sub = this.trackBusy() ? TRACK_BUSY_TEXT : startedSubline(s);
    if (sub) info.appendChild(this.el('div', 'dwqp-just-sub', sub));
    const x = this.el('span', 'dwqp-x', 'x');
    x.title = 'Dismiss';
    x.addEventListener('click', () => { this.notices.dismissRow(); this.lastSig = ''; this.redraw(); });
    row.append(info, this.btn('Track', () => this.pressTrack(s.questId)), x);
    return row;
  }

  private buildQuest(view: TrackerView): HTMLElement[] {
    const out: HTMLElement[] = [this.buildQuestHead(view)];
    if (view.exclusive) {
      const b = this.el('span', 'dwqp-badge', 'Exclusive');
      b.title = 'This quest is exclusive to DreamWeave.';
      out.push(b);
    }
    if (view.complete) out.push(this.el('div', 'dwqp-status', TRACKER_COMPLETE_TEXT));
    if (view.guideMissing) out.push(this.el('div', 'dwqp-note', TRACKER_GUIDE_MISSING_TEXT));
    if (view.seasonClosed) out.push(this.el('div', 'dwqp-note', TRACKER_SEASON_CLOSED_TEXT));
    if (view.rows.length > 0) out.push(...this.buildSteps(view));
    if (view.cooldownText && view.cooldownBrief) out.push(this.buildCooldown(view.cooldownText, view.cooldownBrief));
    // The credit text lives on the Source wiki button's tooltip; with no link to hang it on it sits on a bare "Source" label.
    if (view.attributionText && !view.wikiUrl) {
      const src = this.el('span', 'dwqp-note dwqp-source', QP_SOURCE_TEXT);
      src.title = view.attributionText;
      src.tabIndex = 0; // focusable, so the credit is reachable without a pointer
      src.setAttribute('aria-label', `${QP_SOURCE_TEXT}: ${view.attributionText}`);
      out.push(src);
    }
    return out;
  }

  /** A small clock and the abbreviated time left; the full "Available again in ..." sentence is the tooltip and the label. */
  private buildCooldown(full: string, brief: string): HTMLElement {
    const row = this.el('div', 'dwqp-note dwqp-cooldown');
    row.title = full;
    row.setAttribute('role', 'img');
    row.setAttribute('aria-label', full);
    row.append(this.strokeSvg(14, CLOCK_SHAPES), this.el('span', 'dwqp-cooldown-text', brief));
    return row;
  }

  /** The quest's title in gold, its level and kind pills, and the reward bag whose tooltip opens on hover and on focus. */
  private buildQuestHead(view: TrackerView): HTMLElement {
    const head = this.el('div', 'dwqp-qhead');
    head.appendChild(this.el('span', 'dwqp-qtitle', view.title));
    const lv = levelPill(view.levelMin);
    if (lv) head.appendChild(this.el('span', 'dwqp-pill dwqp-level', lv));
    const kind = kindPill(view.kind);
    if (kind) head.appendChild(this.el('span', 'dwqp-pill dwqp-kind', kind));
    const stamps = stampCount(view);
    if (stamps > 0) {
      const pill = this.el('span', 'dwqp-pill dwqp-stamppill');
      pill.title = stampPillText(stamps);
      pill.setAttribute('role', 'img');
      pill.setAttribute('aria-label', stampPillText(stamps));
      pill.append(this.stampGlyph(), this.doc.createTextNode(String(stamps)));
      head.appendChild(pill);
    }
    const tip = rewardTip(view.reward);
    const wrap = this.el('span', 'dwqp-bagwrap');
    const bag = this.doc.createElement('button');
    bag.type = 'button';
    bag.className = tip.dim ? 'dwqp-bag dwqp-dim' : 'dwqp-bag';
    bag.setAttribute('aria-label', 'Quest reward');
    bag.setAttribute('aria-describedby', 'dwqp-reward-tip');
    bag.appendChild(this.strokeSvg(18, [
      ['path', [['d', 'M9 3h6l-1.6 3.2h-2.8z']]],
      ['path', [['d', 'M8.6 7.2C5.4 9.8 4 12.4 4 15.2A6 6 0 0 0 10 21h4a6 6 0 0 0 6-5.8c0-2.8-1.4-5.4-4.6-8']]],
      ['path', [['d', 'M12 11v6M10 13h3a1.2 1.2 0 0 1 0 2.4h-2.2']]],
    ]));
    const tipEl = this.el('div', 'dwqp-tip');
    tipEl.id = 'dwqp-reward-tip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.appendChild(this.el('div', 'dwqp-tip-head', tip.header));
    for (const l of tip.lines) tipEl.appendChild(this.el('div', 'dwqp-tip-line', l));
    wrap.append(bag, tipEl);
    // The tip is position:fixed (a scroll box cannot clip it), so it is placed from the bag's rect each time it opens.
    const placeTip = (): void => {
      const w = this.doc.defaultView;
      tipEl.style.display = 'block';
      const pos = tipPosition(bag.getBoundingClientRect(), tipEl.offsetWidth, tipEl.offsetHeight, w?.innerWidth ?? 1024, w?.innerHeight ?? 768);
      tipEl.style.display = '';
      tipEl.style.left = `${pos.left}px`;
      tipEl.style.top = `${pos.top}px`;
    };
    wrap.addEventListener('mouseenter', placeTip);
    wrap.addEventListener('focusin', placeTip);
    head.appendChild(wrap);
    return head;
  }

  /** "Step 2 of 5", the segmented bar, then the current step (compact) or every step (expanded), and the link that switches them. */
  private buildSteps(view: TrackerView): HTMLElement[] {
    const expanded = stepsExpanded(this.ui, view.questId);
    const s: StepsView = buildStepsView(view, expanded);
    const out: HTMLElement[] = [this.el('div', 'dwqp-progress', s.progressText)];
    const bar = this.el('div', 'dwqp-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', s.progressText);
    for (const seg of s.segmentViews) {
      const span = this.el('span', `dwqp-seg dwqp-seg-${seg.state}${seg.optional ? ' dwqp-seg-opt' : ''}`);
      span.title = seg.title;
      if (seg.stamp) span.appendChild(this.el('span', 'dwqp-seg-stamp'));
      bar.appendChild(span);
    }
    out.push(bar);
    const shown = visibleSteps(view, s, expanded);
    if (shown.length > 0) {
      const list = this.el('div', 'dwqp-steps');
      // A wrapped step with a current sub-step hands its Directions button and legs to that sub-row (legs there read 3b.1, 3b.2).
      const subCurrent = view.sub !== null && view.sub.parent === s.currentIndex && view.sub.current >= 0;
      const waiting = this.deps.directions?.waitingFor ?? null;
      for (const v of shown) {
        const atPin = v.index === s.currentIndex && !view.complete;
        // A part of an any-order step: every open one with a place has its own button; the current one still needs a pin.
        const part = v.sub && view.sub?.anyOrder ? v.sub : null;
        const dirs = atPin && this.directionsAvailable() && (part
          ? v.row.mark !== 'done' && ((view.sub!.places >>> part.subIndex) & 1) === 1 && (!part.current || view.pinLine !== null)
          : view.pinLine !== null && (v.sub ? v.sub.current : !subCurrent));
        const row = this.buildStep(v.row, v.index, v.number, view.questId, view.complete, dirs, view.pinLine?.text ?? '', v.sub, part ?? undefined);
        if (part && v.row.mark === 'todo') row.classList.add('dwqp-open');
        list.appendChild(row);
        if (!v.sub && view.sub && v.index === view.sub.parent) list.appendChild(this.el('div', 'dwqp-sub-caption', view.sub.title));
        // The route's legs sit right under the row the pin belongs to: the current step (2a, 2b, 2c ...) or its current sub-row (3b.1, 3b.2 ...).
        if (waiting) {
          // A chosen part the tracker has not made current yet: its planning line, and no legs anywhere else.
          if (atPin && v.sub && waiting.questId === view.questId && waiting.stepIndex === v.index && waiting.subIndex === v.sub.subIndex) {
            const wait = this.el('div', 'dwqp-legs dwqp-legs-note', NAV_PENDING_TEXT);
            wait.dataset.legs = v.sub.label;
            list.appendChild(wait);
          }
        } else if (atPin && (v.sub ? v.sub.current : !subCurrent)) {
          const legs = v.sub ? this.buildLegs(v.sub.label, 'number') : this.buildLegs(String(v.number), 'letter');
          if (legs) list.appendChild(legs);
        }
      }
      out.push(list);
    }
    if (s.total > 1 || expanded) {
      out.push(this.btn(s.toggleText, () => { this.setUi({ stepsFor: expanded ? '' : view.questId }); this.redraw(); }, false, 'dwqp-link'));
    }
    return out;
  }

  private buildStep(r: TrackerRowView, index: number, n: number, questId: string, complete: boolean, dirs: boolean, pinText: string, sub?: { subIndex: number; label: string }, part?: { label: string; current: boolean }): HTMLElement {
    const skipped = isSkippedGuided(r);
    const row = this.el('div', `dwqp-step${sub ? ' dwqp-sub' : ''} dwqp-${skipped ? 'skipped' : r.mark}`);
    if (sub) row.dataset.sub = String(sub.subIndex); else row.dataset.step = String(index);
    // A v6 sub-row is marked through its own page (the wrapped step's index and the sub-step's); the server decides whether it accepts it.
    const markPage = sub ? subStepPage(index, sub.subIndex) : index;
    row.append(this.stepText(sub ? `${sub.label} ` : `${n}. `, r.text));
    if (r.earnsStamp && r.mark !== 'done') row.appendChild(this.stampIcon());
    if (r.optional) row.appendChild(this.el('span', 'dwqp-tag', 'optional'));
    if (skipped) row.appendChild(this.el('span', 'dwqp-tag', 'skipped'));
    if (r.manual) row.appendChild(this.el('span', 'dwqp-tag', 'manual'));
    if (r.counterText) row.appendChild(this.el('span', 'dwqp-count', r.counterText));
    if (dirs) row.appendChild(this.buildDirectionsButton(index, questId, pinText, sub ? sub.subIndex : -1, part));
    // Markable and Marked are never set on a hidden row (the model clears them), a complete quest offers neither, and a marked step is not also offered Mark done.
    if (!complete && (r.marked || r.markable)) {
      const b = this.btn(r.marked ? (r.guided ? TRACKER_UNSKIP_STEP_TEXT : TRACKER_UNMARK_STEP_TEXT) : (r.guided ? TRACKER_SKIP_STEP_TEXT : TRACKER_MARK_STEP_TEXT), () => this.sendStepMark(markPage, questId, !r.marked), this.stepBusy, 'dwqp-btn dwqp-step-btn');
      row.appendChild(b);
    }
    return row;
  }

  /** Directions need the nav feed on (not Disabled) and the local toggle. */
  private directionsAvailable(): boolean {
    const nav = this.deps.nav?.state();
    return !!this.deps.directions && !!nav && nav.kind !== 'disabled';
  }

  /** The signpost button on the step that has the quest pin: builds the sub-steps under it and moves the gold pin along them, or turns that off. */
  private buildDirectionsButton(index: number, questId: string, pinText: string, subIndex: number, part?: { label: string; current: boolean }): HTMLButtonElement {
    const dir = this.deps.directions!;
    const at = dir.step;
    const active = !!at && at.questId === questId && at.stepIndex === index && at.subIndex === subIndex;
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = `dwqp-dir${active ? ' dwqp-on' : ''}`;
    b.dataset.directions = subIndex >= 0 ? `${index}.${subIndex}` : String(index);
    if (part) b.dataset.part = part.label;
    const label = directionsLabel(active, part ? part.label : pinText.replace(/^Pin: /, '') || 'this step');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
    b.appendChild(this.svg(DIRECTIONS_ICON_ATTRS as Array<[string, string]>, DIRECTIONS_ICON_SHAPES as Array<[string, Array<[string, string]>]>));
    b.addEventListener('click', () => {
      if (part) dir.pressPart(questId, index, subIndex, part.current);
      else dir.toggle(questId, index, subIndex);
      this.lastSig = ''; this.redraw();
    });
    return b;
  }

  /** The route's legs under the step: "2a Take Portal to Town Network 64 m", the current one highlighted, finished ones struck; or the planning line / a no-route note. */
  private buildLegs(stepLabel: string, legStyle: 'letter' | 'number'): HTMLElement | null {
    const nav = this.deps.nav?.state();
    const box: LegBoxView | null = nav ? buildLegBox(stepLabel, nav, legStyle) : null;
    // The sub-steps and the planning line belong to a live Directions request; a no-route note is only text, so it shows regardless.
    if (!box || (box.kind !== 'note' && !this.deps.directions?.active)) return null;
    const wrap = this.el('div', `dwqp-legs${box.kind === 'route' ? '' : ' dwqp-legs-note'}`);
    wrap.dataset.legs = stepLabel;
    if (box.kind !== 'route') { wrap.textContent = box.text; return wrap; }
    for (const r of box.rows) {
      const st = this.el('div', `dwqp-leg${r.state === 'done' ? ' dwqp-leg-done' : r.state === 'current' ? ' dwqp-leg-cur' : ''}`);
      if (r.state === 'current') st.setAttribute('aria-current', 'step');
      st.title = r.title;
      const text = this.el('span', 'dwqp-leg-text', r.text);
      if (r.locked) { const lock = this.el('span', 'dwqp-leg-lock', 'Locked'); lock.title = 'Quest-gated'; text.appendChild(lock); }
      st.append(this.el('span', 'dwqp-leg-n', r.label), text, this.el('span', 'dwqp-leg-d', r.distance));
      wrap.appendChild(st);
    }
    return wrap;
  }

  /** The step's text. Map coordinates become link buttons that pin them, when the pins feed is on; text nodes only. */
  private stepText(prefix: string, text: string): HTMLElement {
    const el = this.el('span', 'dwqp-text');
    el.appendChild(this.doc.createTextNode(prefix));
    const pins = this.lastInput?.pins;
    if (!pins || !pins.enabled) { el.appendChild(this.doc.createTextNode(text)); return el; }
    for (const part of splitStepText(text)) {
      if (part.kind === 'text') { el.appendChild(this.doc.createTextNode(part.text)); continue; }
      const b = this.btn(part.text, () => this.pinCoords(part.ns, part.ew, part.label), false, 'dwqp-coord');
      b.title = `Pin ${part.text} on the map`;
      el.appendChild(b);
    }
    return el;
  }

  /** A clicked coordinate pair: a player pin in the first free slot, by the feed's map-coordinate op. */
  private pinCoords(ns: number, ew: number, label: string): void {
    const pins = this.lastInput?.pins;
    if (!pins || !pins.enabled) return;
    // A slot just asked for stays taken until the feed shows it filled (render() clears it) or PENDING_SLOT_MS passes.
    for (const [slot, until] of this.pendingSlots) if (until <= this.seenNowMs) this.pendingSlots.delete(slot);
    const free = pins.rows.find((p) => p.empty && !this.pendingSlots.has(p.slot));
    if (!free) { this.deps.say('All pin slots are in use. Clear one in the Pins window first.'); return; }
    this.pendingSlots.set(free.slot, this.seenNowMs + PENDING_SLOT_MS);
    const at = pinPlaceOfCoords(ns, ew); // the map-click path's 0.1 rounding
    this.deps.pinRequest({ op: PinOp.SetMap, slot: free.slot, northSouth: at.northSouth, eastWest: at.eastWest, label });
  }

  /** A small gold stamp icon: icon only, labelled for assistive tech and hover. */
  private stampIcon(): HTMLElement {
    const s = this.el('span', 'dwqp-stamp');
    s.title = 'Earns a quest stamp';
    s.setAttribute('role', 'img');
    s.setAttribute('aria-label', 'Earns a quest stamp');
    s.appendChild(this.stampGlyph());
    return s;
  }

  /** The stamp glyph shared by the step icon, the header pill, the folded title and the milestone pop-up. */
  private stampGlyph(size = 11): Element {
    return this.svg([['viewBox', '0 0 12 12'], ['width', String(size)], ['height', String(size)]], [
      ['rect', [['x', '1.5'], ['y', '1.5'], ['width', '9'], ['height', '9'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-dasharray', '1.6 1.2']]],
      ['circle', [['cx', '6'], ['cy', '6'], ['r', '2'], ['fill', 'currentColor']]],
    ]);
  }

  private buildFooter(view: TrackerView): HTMLElement {
    const btns: ButtonDef[] = [];
    if (view.wikiUrl) btns.push([QP_SOURCE_WIKI_TEXT, () => this.deps.openUrl(view.wikiUrl), false, view.attributionText ?? QP_SOURCE_WIKI_FALLBACK_TIP]);
    if (view.manualFinish) btns.push([TRACKER_MARK_COMPLETE_TEXT, () => this.sendDone(), this.doneBusy]);
    btns.push(['Untrack', () => this.deps.untrack()], ['List', () => this.deps.openList()], this.randomButton()); // the die is the last button on the right
    return this.buttons(btns);
  }

  private randomButton(): HTMLButtonElement {
    const b = asRandomQuestButton(this.btn('', () => { this.reveal(); this.deps.random(); }));
    b.classList.add('dwqp-die'); // never stretched, so it stays an icon when the row wraps
    return b;
  }

  private buttons(defs: ButtonDef[]): HTMLElement {
    const row = this.el('div', 'dwqp-buttons');
    for (const def of defs) {
      if (!Array.isArray(def)) { row.appendChild(def); continue; }
      const [label, fn, disabled, tip] = def;
      const b = this.btn(label, fn, disabled === true);
      if (tip) { b.title = tip; b.setAttribute('aria-label', `${label}: ${tip}`); } // a title alone is hover-only: the label reaches keyboard and screen-reader users
      row.appendChild(b);
    }
    return row;
  }

  /** One Mark complete click: sends op 5 once, then holds the button disabled until the next tracker update. */
  private sendDone(): void {
    if (this.doneBusy) return;
    this.doneBusy = true;
    this.doneRev = this.seenRevision;
    this.doneAtMs = this.seenNowMs;
    if (!this.deps.done()) this.doneBusy = false; // not sent, so no reply is coming: leave the button live
    this.redraw();
  }

  /** One Mark done / Unmark click: sends op 6 or 7 once, then holds every step control disabled until the next tracker update. */
  private sendStepMark(index: number, questId: string, mark: boolean): void {
    if (this.stepBusy) return;
    this.stepBusy = true;
    this.stepRev = this.seenRevision;
    this.stepAtMs = this.seenNowMs;
    const sent = mark ? this.deps.markStep(index, questId) : this.deps.unmarkStep(index, questId);
    if (!sent) this.stepBusy = false; // not sent, so no reply is coming: leave the control live
    this.redraw();
  }

  // ---- the pop-ups: "Quest started" and a passed stamp milestone, one at a time (toastQueue.ts)

  private removeToast(): void {
    this.toastEl?.remove();
    this.toastEl = null;
    this.toastShown = null;
  }

  private dismissToast(kind: QpToast['kind']): void {
    this.toasts.drop(kind);
    this.syncToast(this.seenNowMs);
  }

  /** Shows, replaces or removes the pop-up to match the queue. Built from textContent only. */
  private syncToast(nowMs: number): void {
    const cur = this.toasts.current(nowMs);
    if (!cur) { if (this.toastEl) this.removeToast(); return; }
    const busy = cur.kind === 'started' && this.trackBusy(nowMs);
    if (this.toastEl && cur === this.toastShown && busy === this.toastShownBusy) { this.placeToast(); return; }
    this.removeToast();
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const t = this.el('div', 'dwqp-toast');
    t.id = QUEST_TOAST_ROOT_ID;
    t.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    setRynthTier(t, 'body-docked');
    t.setAttribute('role', 'status');
    const icon = this.el('span', 'dwqp-toast-icon');
    const info = this.el('div', 'dwqp-toast-info');
    let heading: string;
    let sub: string;
    let action: HTMLElement;
    if (cur.kind === 'started') {
      const s = cur.started;
      icon.appendChild(this.strokeSvg(20, [['circle', [['cx', '12'], ['cy', '12'], ['r', '9.5']]], ['path', [['d', 'M7.5 12.5l3 3 6-6.5']]]]));
      heading = `Quest started: ${s.title}`;
      sub = busy ? TRACK_BUSY_TEXT : startedSubline(s);
      action = this.btn('Track', () => this.pressTrack(s.questId));
    } else {
      const n = cur.notice;
      icon.classList.add('dwqp-toast-stamp');
      icon.appendChild(this.stampGlyph(22));
      heading = `${groupDigits(n.threshold)} quest stamps reached`;
      sub = `${rewardList(n.rewards)} waiting at Watari Jun`;
      action = this.btn('Show', () => { this.showTab('stamps'); this.dismissToast('stamps'); });
    }
    info.appendChild(this.el('div', 'dwqp-toast-title', heading));
    if (sub) info.appendChild(this.el('div', 'dwqp-toast-sub', sub));
    const x = this.doc.createElement('button');
    x.type = 'button';
    x.className = 'dwqp-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.textContent = 'x';
    x.addEventListener('click', () => this.dismissToast(cur.kind));
    t.append(icon, info, action, x);
    this.host.appendChild(t);
    this.toastEl = t;
    this.toastShown = cur;
    this.toastShownBusy = busy;
    this.placeToast();
  }

  private trackBusy(nowMs = this.seenNowMs): boolean { return nowMs < this.trackBusyUntilMs; }

  /** A Track press from the toast or the Just started row. Dismissed only when sent; a refused press keeps both and says so. */
  private pressTrack(questId: string): void {
    if (this.deps.track(questId)) {
      this.toasts.drop('started');
    } else {
      this.trackBusyUntilMs = this.seenNowMs + TRACK_BUSY_MS;
      this.lastSig = '';
      this.redraw();
    }
    this.syncToast(this.seenNowMs);
  }

  /**
   * Keeps the toast clear of the window: top centre of the page when that is free, else centred in the space right of the window,
   * else above or below the window. Never over the window's rect.
   */
  private placeToast(): void {
    const t = this.toastEl;
    const win = this.doc.defaultView;
    if (!t || !win) return;
    const tw = t.offsetWidth;
    const th = t.offsetHeight;
    const vw = win.innerWidth;
    const top = 48;
    const rr = this.root ? this.root.getBoundingClientRect() : null;
    const hits = (l: number, tp: number): boolean => rr !== null && rr.width > 0 && l < rr.right && l + tw > rr.left && tp < rr.bottom && tp + th > rr.top;
    let left = (vw - tw) / 2;
    let tp = top;
    if (rr && hits(left, tp)) {
      const room = vw - rr.right - 8;
      if (room >= tw) { left = rr.right + 8 + (room - tw) / 2; }
      else if (rr.top - th - 8 >= 0) { tp = rr.top - th - 8; left = Math.min(Math.max(0, left), Math.max(0, vw - tw)); }
      else { tp = rr.bottom + 8; left = Math.min(Math.max(0, left), Math.max(0, vw - tw)); }
    }
    t.style.transform = 'none';
    t.style.left = `${Math.round(left)}px`;
    t.style.top = `${Math.round(tp)}px`;
  }
}
