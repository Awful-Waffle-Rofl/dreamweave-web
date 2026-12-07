/**
 * DreamWeave Quests & Pins: ONE window (window id 21) for the tracked quest and the map indicators, replacing the old quest tracker
 * overlay and the Pins panel. A DOM window on the page, docked top-left under the HUD row by default, snappable and resizable from its bottom-right
 * corner, foldable to its title bar, closable (a HUD icon reopens it). It holds no quest or pin state: main.ts hands it a TrackerView
 * and the pin rows every frame, and every action is a callback in `deps`. Server text and pin labels only ever reach the DOM
 * through textContent / input.value.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { PinOp, type PinRequestArgs } from '../pins/pinWire.js';
import { pinPlaceOfCoords } from '../pins/pinMapView.js';
import { PINS_OFF_TEXT, pinSelectedTarget, type PinsPanelRow } from '../pins/pinsPanelModel.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { QUESTS_PINS_DEFAULT_DX, QUESTS_PINS_DEFAULT_DY } from '../ui/snap/snapModel.js';
import { placePanel, wireSnapPanelDrag } from '../ui/snap/snapPanelDrag.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { WindowOpacity } from '../ui/windowOpacity.js';
import type { QuestStarted } from './questTracker.js';
import type { NavState } from '../nav/navStore.js';
import {
  TRACKER_COMPLETE_TEXT, TRACKER_EMPTY_TEXT, TRACKER_GUIDE_MISSING_TEXT, TRACKER_MARK_COMPLETE_TEXT, TRACKER_MARK_STEP_TEXT, TRACKER_UNMARK_STEP_TEXT,
  type TrackerRowView, type TrackerView,
} from './questTrackerPanelModel.js';
import {
  DEFAULT_QP_UI, QP_REFRESH_MS, QP_TITLE, QP_WIDTH_DEFAULT, QP_WIDTH_MAX, QP_WIDTH_MIN, StartedNotices,
  buildIndicators, buildStepsView, clampQpSize, collapsedTitle, indicatorActions, kindPill, levelPill, pinSlotsToToggle, questsPinsBackgroundAlpha, rewardTip, tipPosition, splitStepText, stampCount, stampPillText,
  QP_SOURCE_TEXT, QP_SOURCE_WIKI_FALLBACK_TIP, QP_SOURCE_WIKI_TEXT, NAV_STOP_TEXT, buildNavBox, navButtonView, navIndicatorOf, type NavBoxView,
  startedSubline, stepsExpanded, visibleSteps, type IndicatorRow, type IndicatorsView, type QpUiState, type StepsView,
} from './questsPinsModel.js';

const PENDING_SLOT_MS = 5000;
export const QUESTS_PINS_ROOT_ID = 'dw-quests-pins';
export const QUEST_TOAST_ROOT_ID = 'dw-quest-started-toast';
const TRACK_BUSY_TEXT = 'Busy - try again';
const TRACK_BUSY_MS = 2500;
const STYLE_ID = 'dw-quests-pins-style';
/** Mark complete re-enables after this long with no tracker update, so a reply that never arrives cannot leave it greyed for good. */
export const DONE_TIMEOUT_MS = 5000;
/** The per-step Mark done / Unmark controls re-enable on the same terms. */
export const STEP_MARK_TIMEOUT_MS = DONE_TIMEOUT_MS;
const LABEL_MAX = 32;
/** Where the window opens with no layout and no saved spot: the same top-left spot as the snap default, under the HUD button row. */
const FALLBACK_LEFT = QUESTS_PINS_DEFAULT_DX;
const FALLBACK_TOP = QUESTS_PINS_DEFAULT_DY;
const SVG_NS = 'http://www.w3.org/2000/svg';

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
  selectedGuid(): number;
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
  /** The snap framework's say on a resize; the window takes the rect it returns. */
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  /** The snap hooks for a title-bar drag. */
  snapHooks?(): WindowSnapHooks | null;
  /** The Quests HUD icon is wanted exactly while the window is closed. */
  onIconVisible?(visible: boolean): void;
  /** The shared window-opacity options (the two chat opacity options, present once set). Absent: fully opaque. */
  windowOpacity?(): ChatOpacityOptions;
  /** Nav-to: the route state, its change counter and the two requests. Absent: no Nav buttons. */
  nav?: {
    state(): NavState;
    /** Bumps on every state change; a change forces a redraw. */
    version(): number;
    start(indicator: number): void;
    stop(): void;
  };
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
${r} .dwqp-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between;gap:6px;padding-right:12px}
${r} .dwqp-title-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwqp-fold,${r} .dwqp-x{flex:none;cursor:pointer;color:#b9ae8a;width:16px;text-align:center}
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
${r} .dwqp-seg.dwqp-seg-opt{border:2px dashed #f4ecd0}
/* A stamp the optional step still pays: the stamp icon's gold, a small square centred in the segment, ringed dark so it reads on any fill. */
${r} .dwqp-seg-stamp{position:absolute;left:50%;top:50%;width:4px;height:4px;margin:-2px 0 0 -2px;background:#e4cc83;box-shadow:0 0 0 1px #16140a}
${r} .dwqp-steps{display:flex;flex-direction:column;gap:3px;max-height:40vh;overflow-y:auto}
${r} .dwqp-step{display:flex;gap:6px;align-items:flex-start}
${r} .dwqp-text{flex:1;min-width:0;user-select:text}
${r} .dwqp-count{flex:none;color:#b9ae8a;font-size:12px}
${r} .dwqp-step.dwqp-done .dwqp-text{opacity:.7;text-decoration:line-through;color:#7fc47f}
${r} .dwqp-step.dwqp-current .dwqp-text{color:#e4cc83;font-weight:600}
${r} .dwqp-step.dwqp-todo .dwqp-text,${r} .dwqp-step.dwqp-hidden .dwqp-text{opacity:.55}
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
${r} .dwqp-ind{border-top:1px solid #2a2614;padding-top:6px;display:flex;flex-direction:column;gap:4px}
${r} .dwqp-ind-head{display:flex;gap:6px;align-items:center}
${r} .dwqp-ind-toggle{flex:1;min-width:0;display:flex;gap:6px;align-items:center;background:none;border:0;padding:0;color:#e4cc83;font:inherit;font-weight:600;text-align:left;cursor:pointer}
${r} .dwqp-caret{width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid #b9ae8a;flex:none}
${r} .dwqp-ind.dwqp-folded .dwqp-caret{border-top:4px solid transparent;border-bottom:4px solid transparent;border-left:5px solid #b9ae8a;border-right:0}
${r} .dwqp-ind-row{display:flex;align-items:center;gap:6px;min-height:24px;border-bottom:1px solid #2a2614;padding-bottom:2px}
${r} .dwqp-swatch{width:12px;height:12px;border-radius:50%;flex:none}
${r} .dwqp-swatch.dwqp-sq{border-radius:2px}
${r} .dwqp-ind-row.dwqp-hiddenpin .dwqp-label,${r} .dwqp-ind-row.dwqp-hiddenpin .dwqp-where{opacity:.5}
${r} .dwqp-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text}
${r} .dwqp-ind-row.dwqp-fixed .dwqp-label{cursor:default}
${r} .dwqp-where{flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#b9ae8a;font-size:12px}
${r} .dwqp-where.dwqp-unreachable{color:#d98b6a}
${r} .dwqp-rename{flex:1;min-width:0;background:#0e0d06;color:#e9e1c8;border:1px solid #c9a04a;border-radius:4px;font:inherit;padding:1px 4px;user-select:text}
${r} .dwqp-icon-btn{flex:none;width:22px;height:22px;display:flex;align-items:center;justify-content:center;padding:0;background:none;border:0;color:#e4cc83;cursor:pointer}
${r} .dwqp-nav{flex:none;width:22px;height:22px;display:flex;align-items:center;justify-content:center;padding:0;background:#1a170e;border:1px solid #5a4a24;border-radius:4px;color:#b4a983;cursor:pointer}
${r} .dwqp-nav.dwqp-on{border-color:#6d6d6d;background:#33332e;color:#eee}
${r} .dwqp-nav:focus-visible{outline:2px solid #e4cc83;outline-offset:1px}
${r} .dwqp-route{margin:2px 0 6px 20px;border-left:2px solid #6d6d6d;padding:4px 0 4px 10px}
${r} .dwqp-route.dwqp-route-note{border-color:#7a5d2a;color:#e9d58e;font-size:12px}
${r} .dwqp-rs{display:grid;grid-template-columns:18px 18px minmax(0,1fr) auto;gap:6px;align-items:center;padding:2px 0;font-size:13px;color:#e9e1c8}
${r} .dwqp-rs-n{color:#8a8266;text-align:right}
${r} .dwqp-rs-tag{border:1px solid #555;border-radius:3px;padding:0 4px;font-size:11px;color:#b4a983;text-align:center}
${r} .dwqp-rs-text{min-width:0;overflow-wrap:anywhere}
${r} .dwqp-rs-lock{margin-left:4px;font-size:11px;color:#d98b6a}
${r} .dwqp-rs-d{color:#b9ae8a;font-size:12px;white-space:nowrap}
${r} .dwqp-rs.dwqp-rs-done{color:#8a8266;text-decoration:line-through}
${r} .dwqp-rs.dwqp-rs-cur{color:#fff;font-weight:600}
${r} .dwqp-rfoot{display:flex;justify-content:space-between;align-items:center;margin-top:4px;font-size:12px;color:#b9ae8a}
${r} .dwqp-lock{flex:none;width:22px;text-align:center;opacity:.7;color:#e4cc83;cursor:default}
${r} .dwqp-buttons{display:flex;flex-wrap:wrap;gap:4px;justify-content:space-between;margin-top:2px}
${r} .dwqp-buttons .dwqp-btn{flex:1 1 auto}
${r} .dwqp-btn{white-space:nowrap;flex:none;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 6px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwqp-btn:disabled{opacity:.5;cursor:default}
${r} .dwqp-step-btn{padding:0 5px;font-size:11px}
${t}{position:fixed;left:50%;top:48px;transform:translateX(-50%);box-sizing:border-box;max-width:min(420px,92vw);display:flex;gap:8px;align-items:center;padding:8px 10px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${t} .dwqp-toast-icon{flex:none;color:#7fc47f;display:flex}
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
  private toastKey = '';
  private ui: QpUiState = { ...DEFAULT_QP_UI };
  private uiLoaded = false;
  private pinHiddenNow = false;
  private readonly notices = new StartedNotices();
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
  /** Pin slots a coordinate click asked for that the feed has not shown filled yet: slot -> local clock ms it expires. */
  private readonly pendingSlots = new Map<number, number>();
  private lastDrawMs = -Infinity;
  /** What the window currently shows: an identical redraw is skipped, so scroll, selection and focus survive a tick. */
  private lastSig = '';
  private lastIcon: boolean | null = null;
  private renaming = false;
  private renameInput: HTMLInputElement | null = null;
  /** Ends the active rename in place (the label comes back, no redraw), so the control that was pressed stays in the DOM. */
  private cancelRename: (() => void) | null = null;
  private lastHeight = -1;
  /** Until this clock time the toast and the Just started row say the request limiter refused a Track press. */
  private trackBusyUntilMs = 0;
  /** The Clear all pins confirm step is showing. */
  private confirmClearAll = false;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: QuestsPinsDeps) {}

  get isOpen(): boolean { return this.root !== null; }
  /** True when the player hid the quest pin (world, radar, map). Saved per character. */
  get pinHidden(): boolean { this.loadUiOnce(); return this.pinHiddenNow; }
  get uiState(): QpUiState { this.loadUiOnce(); return { ...this.ui }; }

  setPinHidden(hidden: boolean): void {
    this.loadUiOnce();
    if (hidden === this.pinHiddenNow) return;
    this.pinHiddenNow = hidden;
    this.deps.savePinHidden(hidden);
    this.redraw();
  }

  private loadUiOnce(): void {
    if (this.uiLoaded) return;
    this.uiLoaded = true;
    this.ui = { ...DEFAULT_QP_UI, ...this.deps.loadUi() };
    this.pinHiddenNow = this.deps.loadPinHidden();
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
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', QP_TITLE);
    const w = this.doc.defaultView;
    const vw = w?.innerWidth ?? 1024;
    const vh = w?.innerHeight ?? 768;
    const g = this.deps.loadGeometry();
    const size = clampQpSize(g?.w ?? QP_WIDTH_DEFAULT, g?.h ?? 0, vw, vh);
    root.style.width = `${size.w}px`;
    if (g && typeof g.h === 'number' && !this.ui.collapsed) { root.style.height = `${size.h}px`; root.classList.add('dwqp-sized'); }
    if (g && typeof g.x === 'number' && typeof g.y === 'number') {
      const c = clampWindowPosition(g.x, g.y, size.w, 120, vw, vh);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`;
    } else {
      root.style.left = `${FALLBACK_LEFT}px`; root.style.top = `${FALLBACK_TOP}px`;
    }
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
  }

  /** Removes the window without touching the player's choice (teardown). */
  close(): void {
    this.root?.remove();
    this.root = null;
    this.opacity = null;
    this.renaming = false;
    this.renameInput = null;
    this.cancelRename = null;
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
    if (this.lastIcon !== false) { this.lastIcon = false; this.deps.onIconVisible?.(false); }
  }

  /** The window's own close control: the player closed it, so it stays closed until the HUD icon or the keybind opens it. */
  userClose(): void {
    this.setUi({ closed: true });
    this.close();
  }

  /** The keybind and the HUD icon: closes an open window as the player's choice, or opens it. */
  toggle(): void {
    if (this.root) { this.userClose(); return; }
    this.setUi({ closed: false });
    this.open();
  }

  /** The HUD icon: opens the window (it is only on screen while the window is closed). */
  reopen(): void {
    if (this.root) return;
    this.setUi({ closed: false });
    this.open();
  }

  /** Track or Random was pressed from anywhere: the player wants to see the result. */
  reveal(): void {
    if (this.uiState.closed) this.reopen();
  }

  // ---- frame hook

  /** A kind 3 QuestStarted update arrived (main.ts forwards the store's event). Never announced for the tracked quest. */
  onQuestStarted(s: QuestStarted): void {
    const tracked = this.lastInput?.tracker.mode === 'quest' ? this.lastInput.tracker.questId : '';
    this.notices.onStarted(s, tracked, this.seenNowMs);
    this.lastSig = '';
    this.redraw();
    this.syncToast(this.seenNowMs);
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
    this.syncToast(nowMs);
    const navVersion = this.deps.nav?.version() ?? 0;
    const changed = revision !== this.lastRevision || pinVersion !== this.lastPinVersion || navVersion !== this.lastNavVersion;
    this.lastNavVersion = navVersion;
    if (!changed && !(this.root && nowMs - this.lastDrawMs >= QP_REFRESH_MS)) return;
    const input = build();
    this.lastInput = input;
    this.notices.sync(input.tracker.mode === 'quest' ? input.tracker.questId : '');
    if (!this.root && !this.ui.closed) this.open();
    if (this.root) this.render(input);
    // After open(), which resets all three so a keybind open redraws on the next frame.
    this.lastRevision = revision;
    this.lastPinVersion = pinVersion;
    this.lastDrawMs = nowMs;
    this.syncToast(nowMs);
  }

  // ---- render

  render(input: QuestsPinsInput): void {
    this.lastInput = input;
    for (const r of input.pins.rows) if (!r.empty) this.pendingSlots.delete(r.slot);
    const root = this.root;
    if (!root) return;
    this.loadUiOnce();
    this.opacity?.apply(); // a redraw can remove the focused child: re-read hover and focus
    if (this.renaming) return; // a pin label is being typed: nothing redraws under the cursor
    const view = this.effectiveView(input.tracker);
    const just = this.justStarted(view);
    const sig = JSON.stringify([this.ui, this.pinHiddenNow, this.doneBusy, input, just, this.trackBusy(), this.confirmClearAll, this.deps.nav?.state() ?? null]);
    if (sig === this.lastSig) { this.syncStepButtons(); return; } // the busy flag is not in the sig of the buttons: flip disabled in place
    this.lastSig = sig;
    const parts: HTMLElement[] = [this.buildTitle(view)];
    let prevSteps = 0;
    let prevBody = 0;
    if (!this.ui.collapsed) {
      prevSteps = (root.querySelector('.dwqp-steps') as HTMLElement | null)?.scrollTop ?? 0;
      prevBody = (root.querySelector('.dwqp-body') as HTMLElement | null)?.scrollTop ?? 0;
      const body = this.el('div', 'dwqp-body');
      if (just) body.appendChild(this.buildJust(just));
      if (view.mode === 'empty') body.append(...this.buildEmpty());
      else if (view.mode === 'quest') body.append(...this.buildQuest(view));
      body.appendChild(this.buildIndicators(buildIndicators(view, this.pinHiddenNow, input.pins.rows, input.pins.enabled)));
      if (view.mode === 'quest') body.appendChild(this.buildFooter(view));
      parts.push(body);
    }
    if (!this.ui.collapsed) parts.push(this.buildGrip()); // a collapsed window is its title bar: nothing to resize
    root.classList.toggle('dwqp-sized', !this.ui.collapsed && root.style.height !== '');
    const focusKey = this.focusKeyOf(this.doc.activeElement);
    root.replaceChildren(...parts);
    if (focusKey) this.restoreFocus(focusKey);
    const list = root.querySelector('.dwqp-steps') as HTMLElement | null;
    if (list && prevSteps > 0) list.scrollTop = prevSteps;
    const body = root.querySelector('.dwqp-body') as HTMLElement | null;
    if (body && prevBody > 0) body.scrollTop = prevBody;
    this.syncStepButtons();
    this.place();
  }

  /** A stable identity for a focused control inside the window (its pin slot, class and label), so a rebuild can focus its twin. */
  private focusKeyOf(el: Element | null): string | null {
    const root = this.root;
    if (!root || !el || el === this.doc.body || !root.contains(el) || !(el instanceof (this.doc.defaultView as any).HTMLElement)) return null;
    const h = el as HTMLElement;
    if (h.tagName === 'INPUT') return null;
    const slot = (h.closest('[data-slot]') as HTMLElement | null)?.dataset.slot ?? '';
    // A Nav button's label flips between Route and Stop on a press: its identity is the indicator, not the words.
    if (h.dataset.nav !== undefined) return `nav|${h.dataset.nav}`;
    return `${slot}|${h.className}|${h.getAttribute('aria-label') ?? ''}|${h.textContent ?? ''}`;
  }

  private restoreFocus(key: string): void {
    const root = this.root;
    if (!root) return;
    for (const c of Array.from(root.querySelectorAll<HTMLElement>('button'))) {
      if (this.focusKeyOf(c) === key) { c.focus(); return; }
    }
  }

  /** The quest part of the window is gone while the server says Disabled; the pins stay. */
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
    const h = root.offsetHeight;
    // At the CSS height cap the body scrolls (otherwise it never does when unsized, so the reward tooltip is not clipped by a scroll box).
    root.classList.toggle('dwqp-capped', h >= (this.doc.defaultView?.innerHeight ?? 768) - QUESTS_PINS_DEFAULT_DY - 1);
    if (h === this.lastHeight) return;
    this.lastHeight = h;
    const p = this.deps.placeFor?.(w, h);
    if (p) placePanel(root, p.x, p.y);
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

  /**
   * A control that must work while a rename field has focus: the press must not move focus out of the field (a blur-driven redraw
   * between mousedown and mouseup would drop the click), and the click first cancels the rename, then runs.
   */
  private press(el: HTMLElement, fn: () => void): void {
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => { this.cancelRename?.(); fn(); });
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
    title.append(fold, text, x);
    title.title = 'Drag to move';
    wireSnapPanelDrag({
      doc: this.doc, handle: title, root: () => this.root, windowId: 21, hooks: () => this.deps.snapHooks?.() ?? null,
      ignore: (t) => t.classList.contains('dwqp-x') || t.classList.contains('dwqp-fold'),
      moved: (r) => this.deps.saveGeometry({ ...this.deps.loadGeometry(), x: r.x, y: r.y, w: r.w }),
    });
    return title;
  }

  private toggleCollapsed(): void {
    const collapsed = !this.ui.collapsed;
    this.setUi({ collapsed });
    if (this.root) {
      // A saved height is for the unfolded window; folded, the window is just its title bar.
      if (collapsed) this.root.style.height = '';
      else { const g = this.deps.loadGeometry(); if (g && typeof g.h === 'number') this.root.style.height = `${clampQpSize(g.w ?? QP_WIDTH_DEFAULT, g.h, this.doc.defaultView?.innerWidth ?? 1024, this.doc.defaultView?.innerHeight ?? 768).h}px`; }
    }
    this.lastHeight = -1;
    this.redraw();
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
      let last = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      const move = (m: MouseEvent): void => {
        const maxW = Math.max(QP_WIDTH_MIN, Math.min(QP_WIDTH_MAX, w.innerWidth - r.left));
        const nw = Math.min(Math.max(QP_WIDTH_MIN, r.width + m.clientX - startX), maxW);
        const nh = Math.min(Math.max(140, r.height + (m.clientY - startY)), Math.max(140, Math.min(w.innerHeight - r.top, w.innerHeight - QUESTS_PINS_DEFAULT_DY)));
        const at = this.deps.adjustResize?.({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(nw), h: Math.round(nh) })
          ?? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(nw), h: Math.round(nh) };
        last = { x: Math.round(at.x), y: Math.round(at.y), w: Math.round(at.w), h: Math.round(at.h) };
        placePanel(root, last.x, last.y);
        root.style.width = `${last.w}px`;
        root.style.height = `${last.h}px`;
        root.classList.add('dwqp-sized');
      };
      const up = (): void => {
        w.removeEventListener('mousemove', move);
        w.removeEventListener('mouseup', up);
        this.lastHeight = root.offsetHeight;
        if (!this.ui.collapsed) this.deps.saveGeometry({ x: last.x, y: last.y, w: last.w, h: last.h });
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
      this.buttons([['Random', () => { this.reveal(); this.deps.random(); }], ['List', () => this.deps.openList()]]),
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
    if (view.rows.length > 0) out.push(...this.buildSteps(view));
    if (view.cooldownText && view.cooldownBrief) out.push(this.buildCooldown(view.cooldownText, view.cooldownBrief));
    // The credit text lives on the Source wiki button's tooltip; with no link to hang it on it sits on a bare "Source" label.
    if (view.attributionText && !view.wikiUrl) {
      const src = this.el('span', 'dwqp-note dwqp-source', QP_SOURCE_TEXT);
      src.title = view.attributionText;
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
    row.append(this.strokeSvg(14, [['circle', [['cx', '12'], ['cy', '12'], ['r', '9.5']]], ['path', [['d', 'M12 6.5V12l3.5 2']]]]), this.el('span', 'dwqp-cooldown-text', brief));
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
      for (const v of shown) list.appendChild(this.buildStep(v.row, v.index, v.number, view.questId, view.complete));
      out.push(list);
    }
    if (s.total > 1 || expanded) {
      out.push(this.btn(s.toggleText, () => { this.setUi({ stepsFor: expanded ? '' : view.questId }); this.redraw(); }, false, 'dwqp-link'));
    }
    return out;
  }

  private buildStep(r: TrackerRowView, index: number, n: number, questId: string, complete: boolean): HTMLElement {
    const row = this.el('div', `dwqp-step dwqp-${r.mark}`);
    row.dataset.step = String(index);
    row.append(this.stepText(`${n}. `, r.text));
    if (r.earnsStamp && r.mark !== 'done') row.appendChild(this.stampIcon());
    if (r.optional) row.appendChild(this.el('span', 'dwqp-tag', 'optional'));
    if (r.manual) row.appendChild(this.el('span', 'dwqp-tag', 'manual'));
    if (r.counterText) row.appendChild(this.el('span', 'dwqp-count', r.counterText));
    // Markable and Marked are never set on a hidden row (the model clears them), a complete quest offers neither, and a marked step is not also offered Mark done.
    if (!complete && (r.marked || r.markable)) {
      const b = this.btn(r.marked ? TRACKER_UNMARK_STEP_TEXT : TRACKER_MARK_STEP_TEXT, () => this.sendStepMark(index, questId, !r.marked), this.stepBusy, 'dwqp-btn dwqp-step-btn');
      row.appendChild(b);
    }
    return row;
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
    if (!free) { this.deps.say('All pin slots are in use. Clear one in the Indicators list first.'); return; }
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

  /** The stamp glyph shared by the step icon and the header pill. */
  private stampGlyph(): Element {
    return this.svg([['viewBox', '0 0 12 12'], ['width', '11'], ['height', '11']], [
      ['rect', [['x', '1.5'], ['y', '1.5'], ['width', '9'], ['height', '9'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-dasharray', '1.6 1.2']]],
      ['circle', [['cx', '6'], ['cy', '6'], ['r', '2'], ['fill', 'currentColor']]],
    ]);
  }

  private buildFooter(view: TrackerView): HTMLElement {
    const btns: Array<[string, () => void, boolean?, string?]> = [];
    if (view.wikiUrl) btns.push([QP_SOURCE_WIKI_TEXT, () => this.deps.openUrl(view.wikiUrl), false, view.attributionText ?? QP_SOURCE_WIKI_FALLBACK_TIP]);
    if (view.manualFinish) btns.push([TRACKER_MARK_COMPLETE_TEXT, () => this.sendDone(), this.doneBusy]);
    btns.push(['Untrack', () => this.deps.untrack()], ['Random', () => { this.reveal(); this.deps.random(); }], ['List', () => this.deps.openList()]);
    return this.buttons(btns);
  }

  private buttons(defs: Array<[string, () => void, boolean?, string?]>): HTMLElement {
    const row = this.el('div', 'dwqp-buttons');
    for (const [label, fn, disabled, tip] of defs) {
      const b = this.btn(label, fn, disabled === true);
      if (tip) b.title = tip;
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

  // ---- indicators

  private buildIndicators(ind: IndicatorsView): HTMLElement {
    const sec = this.el('div', `dwqp-ind${this.ui.indicatorsOpen ? '' : ' dwqp-folded'}`);
    const head = this.el('div', 'dwqp-ind-head');
    const toggle = this.doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'dwqp-ind-toggle';
    toggle.setAttribute('aria-expanded', this.ui.indicatorsOpen ? 'true' : 'false');
    toggle.title = ind.headerLabel;
    toggle.setAttribute('aria-label', ind.headerLabel);
    toggle.append(this.el('span', 'dwqp-caret'), this.el('span', 'dwqp-ind-title', ind.headerText));
    this.press(toggle, () => { this.setUi({ indicatorsOpen: !this.ui.indicatorsOpen }); this.lastSig = ''; this.redraw(); });
    head.appendChild(toggle);
    if (ind.allText) {
      const hide = ind.allText === 'Hide all';
      const b = this.btn(ind.allText, () => { this.cancelRename?.(); this.setAll(ind.rows, hide); }, false, 'dwqp-btn dwqp-all');
      b.addEventListener('mousedown', (e) => e.preventDefault());
      head.appendChild(b);
    }
    if (ind.hasPlayerPins && !ind.pinsOff) {
      if (this.confirmClearAll) {
        const ask = this.el('span', 'dwqp-confirm-ask', 'Clear all pins?');
        const yes = this.btn('Yes', () => { this.confirmClearAll = false; this.deps.pinRequest({ op: PinOp.ClearAllPlayer }); this.lastSig = ''; this.redraw(); }, false, 'dwqp-btn dwqp-clear-yes');
        const no = this.btn('No', () => { this.confirmClearAll = false; this.lastSig = ''; this.redraw(); }, false, 'dwqp-btn dwqp-clear-no');
        for (const b of [yes, no]) b.addEventListener('mousedown', (e) => e.preventDefault());
        head.append(ask, yes, no);
      } else {
        const ca = this.btn('Clear all', () => { this.cancelRename?.(); this.confirmClearAll = true; this.lastSig = ''; this.redraw(); }, false, 'dwqp-btn dwqp-clear-all');
        ca.addEventListener('mousedown', (e) => e.preventDefault());
        head.appendChild(ca);
      }
    }
    const target = this.btn('Pin target', () => { this.cancelRename?.(); this.pinTarget(); }, ind.pinsOff, 'dwqp-btn dwqp-pin-target');
    target.addEventListener('mousedown', (e) => e.preventDefault());
    head.appendChild(target);
    sec.appendChild(head);
    if (this.ui.indicatorsOpen) {
      if (ind.pinsOff) sec.appendChild(this.el('div', 'dwqp-note dwqp-pins-off', PINS_OFF_TEXT));
      const navState = this.deps.nav?.state();
      for (const row of ind.rows) {
        sec.appendChild(this.buildIndicatorRow(row));
        const box = navState && !row.noMarker ? buildNavBox(navIndicatorOf(row), navState) : null;
        if (box) sec.appendChild(this.buildNavBox(box, navIndicatorOf(row)));
      }
      if (ind.rows.length === 0 && !ind.pinsOff) sec.appendChild(this.el('div', 'dwqp-note', 'Nothing pinned.'));
    }
    return sec;
  }

  private pinTarget(): void {
    pinSelectedTarget({ selectedGuid: this.deps.selectedGuid, request: this.deps.pinRequest, say: this.deps.say });
  }

  /** Hide all / Show all: the quest pin's saved choice and one op per player pin whose state differs. */
  private setAll(rows: readonly IndicatorRow[], hide: boolean): void {
    const q = rows.find((r) => r.kind === 'quest' && !r.noMarker);
    if (q && q.hidden !== hide) this.setPinHidden(hide);
    for (const slot of pinSlotsToToggle(rows, hide)) this.deps.pinRequest({ op: hide ? PinOp.Hide : PinOp.Unhide, slot });
  }

  private buildIndicatorRow(row: IndicatorRow): HTMLElement {
    const el = this.el('div', `dwqp-ind-row${row.hidden ? ' dwqp-hiddenpin' : ''}${row.serverOwned ? ' dwqp-fixed' : ''}${row.kind === 'quest' ? ' dwqp-questrow' : ''}`);
    if (row.kind === 'pin') el.dataset.slot = String(row.slot);
    const swatch = this.el('span', row.kind === 'quest' ? 'dwqp-swatch dwqp-sq' : 'dwqp-swatch');
    swatch.style.background = row.colour;
    const label = this.el('span', 'dwqp-label', row.label);
    label.title = row.label;
    const where = this.el('span', `dwqp-where${row.unreachable ? ' dwqp-unreachable' : ''}`, row.where);
    where.title = row.where;
    el.append(swatch, label, where);
    const acts = indicatorActions(row);
    if (acts.includes('rename')) label.addEventListener('click', () => this.beginRename(row, label));
    const navState = this.deps.nav?.state();
    const navView = navState ? navButtonView(row, navState) : null;
    if (navView && navView.visible) el.appendChild(this.buildNavButton(row, navView.active, navView.ariaLabel));
    if (acts.includes('eye')) {
      const b = this.doc.createElement('button');
      b.type = 'button';
      b.className = 'dwqp-icon-btn dwqp-eye';
      const word = row.hidden ? 'Show' : 'Hide';
      b.title = row.kind === 'quest' ? `${word} the quest pin in the world, radar and map` : word;
      b.setAttribute('aria-label', b.title);
      b.setAttribute('aria-pressed', row.hidden ? 'true' : 'false');
      b.appendChild(this.eyeIcon(row.hidden));
      this.press(b, () => {
        if (row.kind === 'quest') this.setPinHidden(!row.hidden);
        else this.deps.pinRequest({ op: row.hidden ? PinOp.Unhide : PinOp.Hide, slot: row.slot });
      });
      el.appendChild(b);
    }
    if (acts.includes('clear')) {
      const b = this.doc.createElement('button');
      b.type = 'button';
      b.className = 'dwqp-icon-btn dwqp-clear';
      b.title = 'Clear';
      b.setAttribute('aria-label', 'Clear pin');
      b.textContent = 'x';
      this.press(b, () => this.deps.pinRequest({ op: PinOp.Clear, slot: row.slot }));
      el.appendChild(b);
    }
    if (acts.includes('lock')) {
      const b = this.el('span', 'dwqp-lock', '#');
      b.title = 'Set by a quest';
      el.appendChild(b);
    }
    return el;
  }

  /** The compass button between the distance and the eye: starts a route to the row, or stops the one it already has. */
  private buildNavButton(row: IndicatorRow, active: boolean, label: string): HTMLButtonElement {
    const indicator = navIndicatorOf(row);
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = `dwqp-nav${active ? ' dwqp-on' : ''}`;
    b.dataset.nav = String(indicator);
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
    b.appendChild(this.svg(
      [['viewBox', '0 0 16 16'], ['width', '14'], ['height', '14']],
      [['circle', [['cx', '8'], ['cy', '8'], ['r', '6.5'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.3']]],
        ['path', [['d', 'M8 3 L10.2 9 L8 7.8 L5.8 9 Z'], ['fill', 'currentColor']]]],
    ));
    this.press(b, () => { if (active) this.deps.nav?.stop(); else this.deps.nav?.start(indicator); });
    return b;
  }

  /** The route box under an indicator row: the steps, the planning line, or the reason there is no route. */
  private buildNavBox(box: NavBoxView, indicator: number): HTMLElement {
    const wrap = this.el('div', `dwqp-route${box.kind === 'route' ? '' : ' dwqp-route-note'}`);
    wrap.dataset.navBox = String(indicator);
    if (box.kind !== 'route') { wrap.textContent = box.text; return wrap; }
    for (const r of box.rows) {
      const st = this.el('div', `dwqp-rs${r.state === 'done' ? ' dwqp-rs-done' : r.state === 'current' ? ' dwqp-rs-cur' : ''}`);
      if (r.state === 'current') st.setAttribute('aria-current', 'step');
      st.title = r.line;
      const text = this.el('span', 'dwqp-rs-text', r.text);
      if (r.locked) { const lock = this.el('span', 'dwqp-rs-lock', 'Locked'); lock.title = 'Quest-gated'; text.appendChild(lock); }
      const tag = this.el('span', 'dwqp-rs-tag', r.tag);
      tag.title = r.tagName;
      st.append(this.el('span', 'dwqp-rs-n', String(r.number)), tag, text, this.el('span', 'dwqp-rs-d', r.distance));
      wrap.appendChild(st);
    }
    const foot = this.el('div', 'dwqp-rfoot');
    const stop = this.btn(NAV_STOP_TEXT, () => { this.cancelRename?.(); this.deps.nav?.stop(); }, false, 'dwqp-btn dwqp-nav-stop');
    stop.addEventListener('mousedown', (e) => e.preventDefault());
    foot.append(this.el('span', 'dwqp-rfoot-text', box.footer), stop);
    wrap.appendChild(foot);
    return wrap;
  }

  private eyeIcon(hidden: boolean): SVGElement {
    const shapes: Array<[string, Array<[string, string]>]> = [
      ['path', [['d', 'M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z']]],
      ['circle', [['cx', '12'], ['cy', '12'], ['r', '3']]],
    ];
    if (hidden) shapes.push(['path', [['d', 'M4 4l16 16']]]);
    return this.strokeSvg(16, shapes);
  }

  private beginRename(row: IndicatorRow, label: HTMLElement): void {
    if (this.renaming) return;
    this.renaming = true;
    const input = this.doc.createElement('input');
    input.className = 'dwqp-rename';
    input.type = 'text';
    input.maxLength = LABEL_MAX;
    input.value = row.label;
    this.renameInput = input;
    this.cancelRename = () => {
      if (this.renameInput !== input) return;
      this.renaming = false; this.renameInput = null; this.cancelRename = null;
      input.replaceWith(label);
    };
    const finish = (send: boolean): void => {
      if (!this.renaming || this.renameInput !== input) return;
      this.renaming = false;
      this.renameInput = null;
      this.cancelRename = null;
      const v = input.value.trim();
      if (send && v && v !== row.label) this.deps.pinRequest({ op: PinOp.Rename, slot: row.slot, label: v });
      this.lastSig = '';
      this.redraw();
    };
    input.addEventListener('keydown', (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === 'Enter') { e.preventDefault(); finish(true); } else if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    // Focus leaving by other means (Tab, a click outside the window) cancels. The window's controls never take focus (press()). Deferred so a click landing in the same turn is never lost to a redraw.
    input.addEventListener('blur', () => { setTimeout(() => finish(false), 0); });
    label.replaceWith(input);
    input.focus();
  }

  // ---- the "Quest started" toast

  private removeToast(): void {
    this.toastEl?.remove();
    this.toastEl = null;
    this.toastKey = '';
  }

  /** Shows, replaces or removes the toast to match the notices. Built from textContent only. */
  private syncToast(nowMs: number): void {
    const s = this.notices.toast(nowMs);
    if (!s) { if (this.toastEl) this.removeToast(); return; }
    const key = `${s.questId}\n${s.title}\n${s.levelMin}\n${s.kind}\n${this.trackBusy(nowMs)}`;
    if (this.toastEl && key === this.toastKey) { this.placeToast(); return; }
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
    t.setAttribute('role', 'status');
    const icon = this.el('span', 'dwqp-toast-icon');
    icon.appendChild(this.strokeSvg(20, [['circle', [['cx', '12'], ['cy', '12'], ['r', '9.5']]], ['path', [['d', 'M7.5 12.5l3 3 6-6.5']]]]));
    const info = this.el('div', 'dwqp-toast-info');
    info.appendChild(this.el('div', 'dwqp-toast-title', `Quest started: ${s.title}`));
    const sub = this.trackBusy() ? TRACK_BUSY_TEXT : startedSubline(s);
    if (sub) info.appendChild(this.el('div', 'dwqp-toast-sub', sub));
    const x = this.doc.createElement('button');
    x.type = 'button';
    x.className = 'dwqp-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.textContent = 'x';
    x.addEventListener('click', () => { this.notices.dismissToast(); this.syncToast(this.seenNowMs); });
    t.append(icon, info, this.btn('Track', () => this.pressTrack(s.questId)), x);
    this.host.appendChild(t);
    this.toastEl = t;
    this.toastKey = key;
    this.placeToast();
  }

  private trackBusy(nowMs = this.seenNowMs): boolean { return nowMs < this.trackBusyUntilMs; }

  /** A Track press from the toast or the Just started row. Dismissed only when sent; a refused press keeps both and says so. */
  private pressTrack(questId: string): void {
    if (this.deps.track(questId)) {
      this.notices.dismissToast();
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
