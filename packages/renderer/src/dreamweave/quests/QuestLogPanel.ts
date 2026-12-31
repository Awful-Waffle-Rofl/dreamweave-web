/**
 * DreamWeave quest tracker: the Quest List window (this file keeps its old name). Once the whole log has arrived
 * (`store.fullLog`) it shows one list of grouped rows with a level filter and a search box (questListModel.ts); until then
 * it shows "Loading quests...", and falls back to the old paged view (op 4, a LogView from questLogPanelModel.ts) if the
 * whole log never comes. Server text only ever reaches the DOM through textContent.
 */
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { placePanel, wireSnapPanelDrag } from '../ui/snap/snapPanelDrag.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { WindowOpacity, windowBackgroundAlpha } from '../ui/windowOpacity.js';
import { LOG_EMPTY_TEXT, LOG_LOADING_TEXT, LOG_RETRY_TEXT, type LogRowView, type LogView } from './questLogPanelModel.js';
import {
  DEFAULT_LIST_PREFS, LIST_EMPTY_TEXT, LIST_LOADING_TEXT, LIST_STALLED_TEXT, NO_REWARD_MATCH_TEXT, REWARD_GROUPS, REWARD_MASK_ALL, bitMask, buildListView, groupMask,
  hiddenMatchesText, pickFilteredRandom, rewardMaskCount, type FoldableGroupId, type ListGroupView, type ListPrefs, type ListRowView, type ListView,
} from './questListModel.js';
import { CLOCK_SHAPES } from './clockIcon.js';
import type { LogEntry } from './questTracker.js';
import { asRandomQuestButton } from './randomQuestButton.js';

export const QUEST_LOG_ROOT_ID = 'dw-quest-log';
const STYLE_ID = 'dw-quest-log-style';
export const QUEST_LOG_REFRESH_MS = 1000;
const WIDTH = 340;
const MIN_W = 300;
const MIN_H = 220;
/** How long the whole-log request may stay unanswered before the paged page (if one arrived) is shown instead. */
export const QUEST_LIST_WAIT_MS = 2500;
/** The Quest List draws its first this many rows and appends another page each time the scroll comes near the end (a catalog is 1,000+ guides). */
export const LIST_PAGE_ROWS = 60;
/** How far from the end of the list (px) the next page is appended. */
export const LIST_APPEND_MARGIN_PX = 300;
/** A search keystroke is applied after this quiet time; Enter or an emptied box applies at once. */
export const SEARCH_DEBOUNCE_MS = 120;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** The chevron of a foldable section header: right when folded, down when open. */
const CHEVRON_FOLDED = 'M9 6l6 6-6 6';
const CHEVRON_OPEN = 'M6 9l6 6 6-6';

/** What the list needs from the store: the whole log, the server clock, and the tracker's quest ('' none, undefined trust flags). */
export interface ListSource { entries: readonly LogEntry[]; serverNowUnix: number; trackedId?: string }

export interface QuestLogPanelDeps {
  /** Asks the server for a zero-based page; false when the request was not sent (rate limit, not subscribed). */
  requestPage(page: number): boolean;
  track(questId: string): void;
  random(): void;
  /** Sends a filtered Random to the server (wire v7); false when not sent, and then the pick is made here unless supportsRandomFiltered. */
  randomFiltered(search: string, rewardMask: number): boolean;
  /** Whether the session supports randomFiltered, so a refused send (rate limit) is not replaced by a local pick. */
  supportsRandomFiltered(): boolean;
  /** A system chat line (the empty-pick message of a filtered Random). Absent: the message is dropped. */
  say?(text: string): void;
  /** Uniform pick for the filtered Random, [0, 1). Absent: the model's default generator. */
  rng?(): number;
  loadPosition(): { x: number; y: number } | null;
  savePosition(p: { x: number; y: number }): void;
  isDisabled(): boolean;
  /** Asks for the whole log (the result lands in the store); false when not sent. Absent: the panel pages with requestPage. */
  requestList?(): boolean;
  playerLevel?(): number;
  loadPrefs?(): ListPrefs;
  savePrefs?(p: ListPrefs): void;
  loadSize?(): { w: number; h: number } | null;
  saveSize?(s: { w: number; h: number }): void;
  /** The snap framework's say on a resize (adjustResize); the window takes the rect it returns. */
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  /** The snap hooks for a title-bar drag (window 22); null or absent while snapping is off. */
  snapHooks?(): WindowSnapHooks | null;
  /** Where the snap layout puts this window at this size, or null when it has no layout entry. Read once, when the window opens. */
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  /** The window opened or a redraw changed its height: whatever is docked to it has to follow. */
  resized?(): void;
  /** The shared window-opacity options (the two chat opacity options, present once set). Absent: fully opaque. */
  windowOpacity?(): ChatOpacityOptions;
  /** The window closed (the x, the toggle, Disabled or the end of the session): the feed stops refreshing the v3 status. */
  onClose?(): void;
}

function css(): string {
  const r = `#${QUEST_LOG_ROOT_ID}`;
  return `
${r}{position:fixed;left:50%;top:120px;margin-left:-${WIDTH / 2}px;width:${WIDTH}px;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwql-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between}
${r} .dwql-x{cursor:pointer;color:#b9ae8a}
${r} .dwql-head{display:flex;gap:6px;align-items:center;justify-content:space-between}
${r} .dwql-page,${r} .dwql-level-head{color:#b9ae8a;font-size:12px}
${r} .dwql-list,${r} .dwql-body{display:flex;flex-direction:column;gap:4px;max-height:60vh;overflow-y:auto}
${r}.dwql-sized .dwql-body{max-height:none;flex:1;min-height:0}
${r} .dwql-row{display:flex;gap:6px;align-items:center;border-bottom:1px solid #2a2614;padding-bottom:4px}
${r} .dwql-row.dwql-dim{opacity:.55}
${r} .dwql-info{flex:1;min-width:0}
${r} .dwql-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwql-name.dwql-tracked{color:#e4cc83}
${r} .dwql-sub{display:flex;gap:4px;flex-wrap:wrap;align-items:center;color:#b9ae8a;font-size:11px}
${r} .dwql-badge,${r} .dwql-chip{border:1px solid #c9a04a;border-radius:4px;padding:0 4px;color:#e4cc83}
${r} .dwql-pill{border:1px solid #2a2614;border-radius:10px;padding:0 6px;font-size:11px;color:#b9ae8a;white-space:nowrap}
${r} .dwql-pill.dwql-red{border-color:#8a3a30;background:rgba(138,58,48,.25);color:#e0958a}
${r} .dwql-pills{display:flex;flex-direction:column;align-items:flex-end;gap:2px;line-height:1.2}
${r} .dwql-tracking{color:#e4cc83;font-size:12px;white-space:nowrap}
${r} .dwql-btn{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 8px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwql-btn:disabled{opacity:.4;cursor:default}
${r} .dwql-rewards{margin-top:2px;color:#b9ae8a;font-size:11px}
${r} .dwql-reward{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:8px}
${r} .dwql-reward-note,${r} .dwql-reward-hint{font-style:italic;padding-left:8px}
${r} .dwql-note{color:#b9ae8a;padding:6px 0}
${r} .dwql-controls{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center}
${r} .dwql-search{flex:1 1 100%;min-width:0;background:#0f0e07;color:#e9e1c8;border:1px solid #2a2614;border-radius:4px;padding:2px 6px;font:inherit;font-size:12px;user-select:text}
${r} .dwql-check{display:flex;gap:4px;align-items:center;color:#b9ae8a;font-size:12px;white-space:nowrap;cursor:pointer}
${r} .dwql-btn.dwql-on{background:#2a2614;color:#f1dc9a}
${r} .dwql-pop{position:absolute;left:8px;right:8px;z-index:2;box-sizing:border-box;max-height:min(70vh,360px);overflow-y:auto;padding:6px 8px;background:#16140a;border:1px solid #c9a04a;border-radius:6px;
  box-shadow:0 6px 18px rgba(0,0,0,.7);display:flex;flex-direction:column;gap:4px}
${r} .dwql-pop[hidden]{display:none}
${r} .dwql-pop-head{display:flex;justify-content:space-between;align-items:center;color:#b9ae8a;font-size:12px}
${r} .dwql-pop-group{display:flex;flex-direction:column;gap:2px}
${r} .dwql-pop-title{align-self:flex-start;background:none;border:0;padding:0;color:#b9ae8a;font:inherit;font-size:11px;letter-spacing:.06em;text-transform:uppercase;cursor:pointer}
${r} .dwql-pop-chips{display:flex;flex-wrap:wrap;gap:3px}
${r} .dwql-rchip{background:#16140a;color:#b9ae8a;border:1px solid #2a2614;border-radius:10px;padding:1px 7px;font:inherit;font-size:11px;cursor:pointer}
${r} .dwql-rchip[aria-pressed="true"]{border-color:#c9a04a;color:#e4cc83;background:#2a2614}
${r} .dwql-pop button:focus-visible,${r} .dwql-rewards-btn:focus-visible{outline:1px solid #e4cc83;outline-offset:1px}
${r} .dwql-group{margin-top:4px;color:#b9ae8a;font-size:11px;letter-spacing:.06em;text-transform:uppercase}
${r} .dwql-fold{display:flex;gap:4px;align-items:center;width:100%;background:none;border:0;padding:0;font-family:inherit;line-height:inherit;text-align:left;cursor:pointer}
${r} .dwql-fold:focus-visible{outline:1px solid #e4cc83;outline-offset:1px}
${r} .dwql-fold svg{flex:none}
${r} .dwql-next{margin-left:auto;display:flex;gap:4px;align-items:center;letter-spacing:0;text-transform:none;font-variant-numeric:tabular-nums;white-space:nowrap}
${r} .dwql-time{display:flex;gap:4px;align-items:center;color:#b9ae8a;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
${r} .dwql-time.dwql-soon{color:#e4cc83}
${r} .dwql-grip{position:absolute;right:1px;bottom:1px;width:14px;height:14px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,#c9a04a 50%,#c9a04a 58%,transparent 58%,transparent 72%,#c9a04a 72%,#c9a04a 80%,transparent 80%)}
`;
}

type Mode = 'list' | 'loading' | 'paged';
interface Shell { level: HTMLElement; search: HTMLInputElement; hide: HTMLInputElement; hideLocked: HTMLInputElement; hideOutOfSeason: HTMLInputElement; body: HTMLElement; rewardsBtn: HTMLButtonElement; pop: HTMLElement; chips: Map<number, HTMLButtonElement>; titles: HTMLButtonElement[] }

export class QuestLogPanel {
  private root: HTMLElement | null = null;
  private lastView: LogView | null = null;
  private lastRevision = -1;
  private lastDrawMs = -Infinity;
  /** A request (page or whole log) that was dropped (rate limit, not subscribed yet); retried from update() until one is sent. */
  private pending: { kind: 'page'; page: number } | { kind: 'list' } | null = null;
  private lastRetryMs = -Infinity;
  /** What the window currently shows: an identical redraw is skipped, so the list's scroll, focus and hover survive a tick. */
  private lastSig = '';
  private openedMs: number | null = null;
  private mode: Mode | null = null;
  private shell: Shell | null = null;
  private lastSrc: ListSource | null = null;
  private lastLevel = 0;
  private prefs: ListPrefs = { ...DEFAULT_LIST_PREFS };
  /** Complete starts folded every time the window opens (On cooldown's fold is saved in the prefs). */
  private completeFolded = true;
  /** Sections folded by a header click during the current search text; a search otherwise shows them open. */
  private readonly searchFolded = new Set<FoldableGroupId>();
  private search = '';
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Rows drawn so far (the first page, grown by scrolling); reset by a new search or filter. */
  private renderLimit = LIST_PAGE_ROWS;
  /** Row elements by quest id with the signature they were built from: a redraw reuses an element whose row did not change. */
  private rowCache = new Map<string, { sig: string; el: HTMLElement }>();
  private listView: ListView | null = null;
  private grip: HTMLElement | null = null;
  private opacity: WindowOpacity | null = null;
  /** Removes the outside-click and Escape listeners of an open Rewards popover. */
  private popCleanup: (() => void) | null = null;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: QuestLogPanelDeps) {}

  get isOpen(): boolean { return this.root !== null; }

  /** The window-opacity options changed (a slider moved): repaint the background in place. */
  refreshOpacity(): void { this.opacity?.apply(); }

  open(): void {
    if (this.root || this.deps.isDisabled()) return;
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.doc.createElement('div');
    root.id = QUEST_LOG_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Quest List');
    const w = this.doc.defaultView;
    const vw = w?.innerWidth ?? 1024;
    const vh = w?.innerHeight ?? 768;
    const size = this.deps.loadSize?.() ?? null;
    let width = WIDTH;
    if (size && Number.isFinite(size.w) && Number.isFinite(size.h)) {
      width = Math.min(Math.max(MIN_W, size.w), vw);
      root.style.width = `${width}px`;
      root.style.height = `${Math.min(Math.max(MIN_H, size.h), vh)}px`;
      root.classList.add('dwql-sized');
      root.style.marginLeft = `-${Math.round(width / 2)}px`;
    }
    const pos = this.deps.loadPosition();
    if (pos) {
      const c = clampWindowPosition(pos.x, pos.y, width, 200, vw, vh);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.marginLeft = '0';
    }
    this.prefs = { ...DEFAULT_LIST_PREFS, ...this.deps.loadPrefs?.() };
    this.completeFolded = true;
    this.searchFolded.clear();
    this.search = '';
    this.renderLimit = LIST_PAGE_ROWS;
    this.rowCache.clear();
    this.host.appendChild(root);
    this.root = root;
    // Background alpha only (text, buttons and borders stay opaque); hover and focus pick the active value.
    this.opacity = new WindowOpacity(root, (engaged) => windowBackgroundAlpha(this.deps.windowOpacity?.() ?? {}, engaged));
    this.lastRevision = -1;
    this.lastDrawMs = -Infinity;
    this.lastSig = '';
    this.mode = null;
    this.shell = null;
    this.openedMs = null;
    this.waitedOut = false;
    this.stalled = false;
    this.lastSrc = null;
    this.listView = null;
    this.requestInitial();
    this.lastHeight = -1;
    this.render(this.lastView ?? { loaded: false, page: 0, pages: 0, pageText: '', hasPrev: false, hasNext: false, rows: [] });
    const at = this.deps.placeFor?.(root.offsetWidth || width, root.offsetHeight);
    if (at) placePanel(root, at.x, at.y);
    this.lastHeight = root.offsetHeight;
    this.deps.resized?.();
  }

  /** A redraw changed the window's height: whatever is docked to it has to follow. */
  private syncHeight(): void {
    const h = this.root?.offsetHeight;
    if (h === undefined || this.lastHeight < 0 || h === this.lastHeight) return;
    this.lastHeight = h;
    this.deps.resized?.();
  }

  close(): void {
    if (this.root) this.deps.onClose?.();
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    this.closeRewards(false);
    this.rowCache.clear(); // detached row trees would otherwise stay referenced until the next open
    this.root?.remove();
    this.root = null;
    this.opacity = null;
    this.pending = null;
    this.shell = null;
    this.mode = null;
    this.grip = null;
  }

  /** The stored position was forgotten: an open window goes back to the stylesheet's centred place. */
  forgetPosition(): void {
    if (!this.root) return;
    this.root.style.left = this.root.style.top = this.root.style.marginLeft = '';
  }

  /** The stored size was forgotten: an open window takes the default width and sizes to its content. */
  resetSize(): void {
    if (!this.root) return;
    this.root.style.width = this.root.style.height = '';
    this.root.classList.remove('dwql-sized');
    // A window never dragged is centred by the stylesheet's own margin, which a restored size had replaced.
    if (this.root.style.left === '') this.root.style.marginLeft = '';
  }

  /** The world session ended: the window goes and the previous character's page is forgotten. */
  endSession(): void {
    this.close();
    this.lastView = null;
    this.lastSrc = null;
    this.listView = null;
    this.lastSig = '';
    this.lastRevision = -1;
  }

  private requestInitial(): void {
    if (this.deps.requestList) {
      const sent = this.deps.requestList();
      this.pending = sent ? null : { kind: 'list' };
    } else this.request(0);
    if (this.pending === null) this.lastRetryMs = -Infinity;
  }

  /** Sends a page request; a dropped one is remembered and retried. */
  private request(page: number): void {
    const sent = this.deps.requestPage(page);
    this.pending = sent ? null : { kind: 'page', page };
    if (sent) this.lastRetryMs = -Infinity;
  }

  toggle(): void { if (this.root) this.close(); else this.open(); }

  /**
   * The per-frame hook: redraws when the store changed or a cooldown line is due its once-a-second refresh. Disabled closes it.
   * `source` yields the whole log once it has arrived (null before); without it the window is the old paged one.
   * `stalled` is the store's listStalled: the whole-log request is stuck behind the rate limit.
   */
  update(nowMs: number, revision: number, build: () => LogView, disabled: boolean, source?: () => ListSource | null, stalled = false): void {
    if (disabled) { this.close(); return; }
    if (!this.root) return;
    if (this.openedMs === null) this.openedMs = nowMs;
    if (this.pending !== null) {
      if (this.lastRetryMs === -Infinity) this.lastRetryMs = nowMs; // the drop just happened: the first retry is a second away
      else if (nowMs - this.lastRetryMs >= QUEST_LOG_REFRESH_MS) {
        this.lastRetryMs = nowMs;
        if (this.pending.kind === 'list') this.requestInitial(); else this.request(this.pending.page);
        this.lastRevision = -1; // redraw: the retry line goes away once a request is out
      }
    }
    const src = source ? source() : null;
    const level = this.deps.playerLevel?.() ?? 0;
    const levelMoved = level !== this.lastLevel;
    const cooling = this.listView
      ? this.listView.groups.some((g) => g.rows.some((r) => r.onCooldown))
      : this.lastView?.rows.some((r) => r.cooldownText !== null) === true;
    const tick = cooling && nowMs - this.lastDrawMs >= QUEST_LOG_REFRESH_MS;
    // The wait runs out once: that one frame redraws (the paged page may now show), later frames only on a state change.
    const waitedNow = nowMs - this.openedMs >= QUEST_LIST_WAIT_MS;
    const waitFlip = this.mode === 'loading' && waitedNow && !this.waitedOut;
    const stallFlip = stalled !== this.stalled;
    // Kept on every frame, drawn or not: Random judges cooldowns by this clock, and the a click can fall between two redraws.
    this.lastSrc = src;
    if (revision === this.lastRevision && !tick && !levelMoved && !waitFlip && !stallFlip) return;
    this.lastRevision = revision;
    this.lastDrawMs = nowMs;
    this.lastLevel = level;
    this.waitedOut = waitedNow;
    this.stalled = stalled;
    this.render(build());
  }

  private renderedRows = 0;
  /** The height the followers were last told about; -1 until the window is placed. */
  private lastHeight = -1;
  private waitedOut = false;
  private stalled = false;

  render(view: LogView): void {
    this.lastView = view;
    const root = this.root;
    if (!root) return;
    this.opacity?.apply(); // a redraw can remove the focused child: re-read hover and focus
    const src = this.lastSrc;
    const mode: Mode = src ? 'list' : (this.deps.requestList && !(this.waitedOut && view.loaded)) ? 'loading' : 'paged';
    if (mode !== this.mode) { this.closeRewards(false); this.mode = mode; this.shell = null; this.lastSig = ''; }
    if (mode === 'list') this.renderList(root, src!);
    else this.renderPaged(root, view, mode);
    this.syncHeight();
  }

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private btn(label: string, fn: () => void, disabled = false): HTMLButtonElement {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = 'dwql-btn';
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener('click', fn);
    return b;
  }

  private titleBar(): HTMLElement {
    const title = this.el('div', 'dwql-title');
    const x = this.el('span', 'dwql-x', 'x');
    x.title = 'Close';
    x.addEventListener('click', () => this.close());
    title.append(this.el('span', 'dwql-title-text', 'Quest List'), x);
    title.title = 'Drag to move';
    this.wireDrag(title);
    return title;
  }

  private gripEl(): HTMLElement {
    if (!this.grip) {
      this.grip = this.el('div', 'dwql-grip');
      this.grip.title = 'Drag to resize';
      this.wireResize(this.grip);
    }
    return this.grip;
  }

  private renderPaged(root: HTMLElement, view: LogView, mode: Mode): void {
    const sig = `${this.pending !== null ? 1 : 0}${this.stalled ? 1 : 0}${mode}${JSON.stringify(view)}`;
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    const head = this.el('div', 'dwql-head');
    const go = (page: number): void => { this.request(page); };
    const parts: HTMLElement[] = [this.titleBar(), head];
    if (mode === 'loading') {
      head.append(this.el('span', ''), asRandomQuestButton(this.btn('', () => this.deps.random()))); // the empty span keeps the die on the right, as in the other views
      if (this.stalled) {
        parts.push(this.el('div', 'dwql-note', LIST_STALLED_TEXT));
        const retry = this.btn('Retry', () => this.retryList());
        retry.classList.add('dwql-retry');
        parts.push(retry);
      } else parts.push(this.el('div', 'dwql-note', this.pending !== null ? LOG_RETRY_TEXT : LIST_LOADING_TEXT));
    } else {
      head.append(
        this.btn('Prev', () => go(Math.max(0, view.page - 1)), !view.loaded || !view.hasPrev),
        this.el('span', 'dwql-page', view.pageText),
        this.btn('Next', () => go(view.page + 1), !view.loaded || !view.hasNext),
        asRandomQuestButton(this.btn('', () => this.deps.random())),
      );
      if (!view.loaded) parts.push(this.el('div', 'dwql-note', this.pending !== null ? LOG_RETRY_TEXT : LOG_LOADING_TEXT));
      else if (view.rows.length === 0) parts.push(this.el('div', 'dwql-note', LOG_EMPTY_TEXT));
      else {
        const list = this.el('div', 'dwql-list');
        for (const r of view.rows) list.appendChild(this.buildRow(r));
        parts.push(list);
      }
    }
    parts.push(this.gripEl());
    root.replaceChildren(...parts);
  }

  /** The Retry button: asks for the whole log again; a dropped request goes onto the one-second retry path. */
  private retryList(): void {
    this.requestInitial();
    this.lastRevision = -1;
  }

  private buildRow(r: LogRowView): HTMLElement {
    const row = this.el('div', 'dwql-row');
    row.dataset.questId = r.questId;
    const info = this.el('div', 'dwql-info');
    info.appendChild(this.el('div', 'dwql-name', r.title));
    const sub = this.el('div', 'dwql-sub');
    if (r.levelText) sub.appendChild(this.el('span', 'dwql-level', r.levelText));
    for (const b of r.badges) sub.appendChild(this.el('span', 'dwql-badge', b));
    if (r.cooldownText) sub.appendChild(this.el('span', 'dwql-cooldown', r.cooldownText));
    info.appendChild(sub);
    row.append(info, this.btn(r.canTrack ? 'Track' : 'Tracking', () => this.trackRow(r.questId), !r.canTrack));
    return row;
  }

  // ---- the list

  private buildShell(root: HTMLElement): Shell {
    const level = this.el('span', 'dwql-level-head');
    const head = this.el('div', 'dwql-head');
    head.append(level, asRandomQuestButton(this.btn('', () => this.randomClick())));
    const search = this.doc.createElement('input');
    search.type = 'text';
    search.className = 'dwql-search';
    search.placeholder = 'Search quests';
    const applySearch = (): void => {
      if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null; }
      if (this.search === search.value) return;
      this.search = search.value;
      this.searchFolded.clear();
      this.renderLimit = LIST_PAGE_ROWS;
      this.redrawList();
    };
    // Typing waits for a pause (a rebuild per keystroke is wasted work); emptying the box or pressing Enter applies at once.
    search.addEventListener('input', () => {
      if (this.searchTimer !== null) clearTimeout(this.searchTimer);
      if (search.value === '') { applySearch(); return; }
      this.searchTimer = setTimeout(applySearch, SEARCH_DEBOUNCE_MS);
    });
    search.addEventListener('keydown', (ev) => { if ((ev as KeyboardEvent).key === 'Enter') applySearch(); });
    const hide = this.doc.createElement('input');
    hide.type = 'checkbox';
    hide.addEventListener('change', () => {
      this.prefs = { ...this.prefs, hideAbove: hide.checked };
      this.deps.savePrefs?.({ ...this.prefs });
      this.renderLimit = LIST_PAGE_ROWS;
      this.redrawList();
    });
    const check = this.el('label', 'dwql-check');
    check.append(hide, this.doc.createTextNode('Hide above my level'));
    const hideLocked = this.doc.createElement('input');
    hideLocked.type = 'checkbox';
    hideLocked.addEventListener('change', () => {
      this.prefs = { ...this.prefs, hideLocked: hideLocked.checked };
      this.deps.savePrefs?.({ ...this.prefs });
      this.renderLimit = LIST_PAGE_ROWS;
      this.redrawList();
    });
    const checkLocked = this.el('label', 'dwql-check');
    checkLocked.append(hideLocked, this.doc.createTextNode('Hide locked'));
    const hideOutOfSeason = this.doc.createElement('input');
    hideOutOfSeason.type = 'checkbox';
    hideOutOfSeason.addEventListener('change', () => {
      this.prefs = { ...this.prefs, hideOutOfSeason: hideOutOfSeason.checked };
      this.deps.savePrefs?.({ ...this.prefs });
      this.renderLimit = LIST_PAGE_ROWS;
      this.redrawList();
    });
    const checkOutOfSeason = this.el('label', 'dwql-check');
    checkOutOfSeason.append(hideOutOfSeason, this.doc.createTextNode('Hide out of season'));
    const rewardsBtn = this.btn('Rewards', () => this.toggleRewards());
    rewardsBtn.classList.add('dwql-rewards-btn');
    rewardsBtn.setAttribute('aria-haspopup', 'true');
    rewardsBtn.setAttribute('aria-expanded', 'false');
    const controls = this.el('div', 'dwql-controls');
    controls.append(search, check, checkLocked, checkOutOfSeason, rewardsBtn);
    const { pop, chips, titles } = this.buildRewardsPopover();
    const body = this.el('div', 'dwql-body');
    // Near the end of the drawn rows: draw the next page (the rows already drawn are reused, so this only adds).
    body.addEventListener('scroll', () => {
      if (this.renderedRows >= this.totalRows()) return;
      if (body.scrollTop + body.clientHeight < body.scrollHeight - LIST_APPEND_MARGIN_PX) return;
      this.renderLimit += LIST_PAGE_ROWS;
      this.redrawList();
    });
    // End jumps to the last match: draw every remaining page first, then scroll to the bottom.
    body.addEventListener('keydown', (ev) => {
      if ((ev as KeyboardEvent).key !== 'End' || (ev.target as HTMLElement).tagName === 'INPUT') return;
      ev.preventDefault();
      this.renderLimit = Math.max(this.renderLimit, this.totalRows());
      this.redrawList();
      body.scrollTop = body.scrollHeight;
    });
    root.replaceChildren(this.titleBar(), head, controls, pop, body, this.gripEl());
    return { level, search, hide, hideLocked, hideOutOfSeason, body, rewardsBtn, pop, chips, titles };
  }

  // ---- the reward-type filter

  private setRewardMask(mask: number): void {
    const next = (mask & REWARD_MASK_ALL) >>> 0;
    if (next === this.prefs.rewardMask) return;
    this.prefs = { ...this.prefs, rewardMask: next };
    this.deps.savePrefs?.({ ...this.prefs });
    this.renderLimit = LIST_PAGE_ROWS;
    this.redrawList();
  }

  private buildRewardsPopover(): { pop: HTMLElement; chips: Map<number, HTMLButtonElement>; titles: HTMLButtonElement[] } {
    const pop = this.el('div', 'dwql-pop');
    pop.hidden = true;
    pop.setAttribute('role', 'group');
    pop.setAttribute('aria-label', 'Reward types');
    const chips = new Map<number, HTMLButtonElement>();
    const titles: HTMLButtonElement[] = [];
    const head = this.el('div', 'dwql-pop-head');
    const clear = this.btn('Clear', () => this.setRewardMask(0));
    clear.classList.add('dwql-pop-clear');
    head.append(this.el('span', '', 'Show quests rewarding'), clear);
    pop.appendChild(head);
    for (const g of REWARD_GROUPS) {
      const box = this.el('div', 'dwql-pop-group');
      const gm = groupMask(g);
      const title = this.el('button', 'dwql-pop-title', g.label) as HTMLButtonElement;
      title.type = 'button';
      title.dataset.group = g.id;
      title.title = `Toggle all ${g.label.toLowerCase()}`;
      // All on turns the group off; otherwise every chip of the group turns on.
      title.addEventListener('click', () => this.setRewardMask(((this.prefs.rewardMask & gm) >>> 0) === gm ? (this.prefs.rewardMask & ~gm) >>> 0 : (this.prefs.rewardMask | gm) >>> 0));
      titles.push(title);
      const row = this.el('div', 'dwql-pop-chips');
      for (const c of g.chips) {
        const b = this.el('button', 'dwql-rchip', c.label) as HTMLButtonElement;
        b.type = 'button';
        b.dataset.bit = String(c.bit);
        b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => this.setRewardMask((this.prefs.rewardMask ^ bitMask(c.bit)) >>> 0));
        chips.set(c.bit, b);
        row.appendChild(b);
      }
      box.append(title, row);
      pop.appendChild(box);
    }
    return { pop, chips, titles };
  }

  private toggleRewards(): void {
    if (this.popCleanup) this.closeRewards(true); else this.openRewards();
  }

  private openRewards(): void {
    const sh = this.shell;
    const root = this.root;
    if (!sh || !root || this.popCleanup) return;
    sh.pop.hidden = false;
    sh.rewardsBtn.setAttribute('aria-expanded', 'true');
    sh.pop.style.top = `${sh.rewardsBtn.offsetTop + sh.rewardsBtn.offsetHeight + 2}px`;
    const onDown = (ev: Event): void => {
      const t = ev.target as Node | null;
      if (t && (sh.pop.contains(t) || sh.rewardsBtn.contains(t))) return;
      this.closeRewards(false);
    };
    const onKey = (ev: Event): void => {
      if ((ev as KeyboardEvent).key !== 'Escape') return;
      ev.stopPropagation();
      this.closeRewards(true);
    };
    this.doc.addEventListener('mousedown', onDown, true);
    this.doc.addEventListener('keydown', onKey, true);
    this.popCleanup = () => { this.doc.removeEventListener('mousedown', onDown, true); this.doc.removeEventListener('keydown', onKey, true); };
    this.syncRewards();
    (sh.pop.querySelector('.dwql-rchip') as HTMLElement | null)?.focus();
  }

  /** `refocus`: put focus back on the Rewards button (keyboard close); an outside click leaves focus where the player put it. */
  private closeRewards(refocus: boolean): void {
    if (!this.popCleanup) return;
    this.popCleanup();
    this.popCleanup = null;
    const sh = this.shell;
    if (!sh) return;
    sh.pop.hidden = true;
    sh.rewardsBtn.setAttribute('aria-expanded', 'false');
    if (refocus) sh.rewardsBtn.focus();
  }

  /** The button label, its on state and every chip follow the saved mask. */
  private syncRewards(): void {
    const sh = this.shell;
    if (!sh) return;
    const mask = this.prefs.rewardMask;
    const n = rewardMaskCount(mask);
    sh.rewardsBtn.textContent = n > 0 ? `Rewards (${n})` : 'Rewards';
    sh.rewardsBtn.classList.toggle('dwql-on', n > 0);
    for (const [bit, b] of sh.chips) b.setAttribute('aria-pressed', ((mask & bitMask(bit)) >>> 0) !== 0 ? 'true' : 'false');
    REWARD_GROUPS.forEach((g, i) => { sh.titles[i].setAttribute('aria-pressed', ((mask & groupMask(g)) >>> 0) === groupMask(g) ? 'true' : 'false'); });
  }

  /**
   * Random in the list. With no reward filter the server picks (op 3). With one, a version 7 session asks the server too (op 11, which also carries the
   * search text); a refused send does nothing, never a local pick. Below version 7 the pick is made here among the rows that pass every active filter
   * and could be tracked, and goes through the Track button's path (deps.track also reveals the tracker, as the server's Random does).
   */
  private randomClick(): void {
    const src = this.lastSrc;
    if (!this.prefs.rewardMask || !src) { this.deps.random(); return; }
    if (this.deps.randomFiltered(this.search.trim(), this.prefs.rewardMask >>> 0)) return;
    if (this.deps.supportsRandomFiltered()) return;
    const id = pickFilteredRandom(src.entries, {
      playerLevel: this.deps.playerLevel?.() ?? 0, trackedId: src.trackedId, serverNowUnix: src.serverNowUnix,
      hideAbove: this.prefs.hideAbove, hideLocked: this.prefs.hideLocked, hideOutOfSeason: this.prefs.hideOutOfSeason, rewardMask: this.prefs.rewardMask, search: this.search,
    }, this.deps.rng);
    if (id === null) this.deps.say?.(NO_REWARD_MATCH_TEXT); else this.trackRow(id);
  }

  /** The rows the list can draw: a folded section has none. */
  private totalRows(): number { return this.listView ? this.listView.groups.reduce((n, g) => n + (g.folded ? 0 : g.rows.length), 0) : 0; }

  private redrawList(): void {
    if (this.root && this.lastSrc) { this.lastSig = ''; this.renderList(this.root, this.lastSrc); this.syncHeight(); }
  }

  private renderList(root: HTMLElement, src: ListSource): void {
    const lv = this.deps.playerLevel?.() ?? 0;
    const view = buildListView(src.entries, {
      playerLevel: lv, trackedId: src.trackedId, serverNowUnix: src.serverNowUnix,
      hideAbove: this.prefs.hideAbove, hideLocked: this.prefs.hideLocked, hideOutOfSeason: this.prefs.hideOutOfSeason, rewardMask: this.prefs.rewardMask, search: this.search,
      folded: { onCooldown: this.prefs.cooldownFolded, complete: this.completeFolded }, searchFolded: this.searchFolded,
    });
    this.listView = view;
    const sig = JSON.stringify([view, this.prefs.hideAbove, this.prefs.hideLocked, this.prefs.hideOutOfSeason, this.prefs.rewardMask, this.renderLimit]);
    if (sig === this.lastSig && this.shell) return;
    this.lastSig = sig;
    const sh = this.shell ?? (this.shell = this.buildShell(root));
    sh.level.textContent = lv > 0 ? `Level ${lv}` : '';
    sh.hide.checked = this.prefs.hideAbove;
    sh.hideLocked.checked = this.prefs.hideLocked;
    sh.hideOutOfSeason.checked = this.prefs.hideOutOfSeason;
    this.syncRewards();
    const scroll = sh.body.scrollTop;
    const nodes: HTMLElement[] = [];
    const used = new Map<string, { sig: string; el: HTMLElement }>();
    let budget = this.renderLimit;
    // Set once the page leaves out a row: what belongs after it (a folded header, the hidden-matches line) waits for the next page.
    let cut = false;
    for (const g of view.groups) {
      if (g.folded) {
        if (!cut) nodes.push(this.buildGroupHeader(g));
        continue;
      }
      let headed = false;
      for (const r of g.rows) {
        // Past the page, only the tracked quest's row is still drawn (with its group header), so the player always sees it.
        if (budget <= 0 && !r.tracked) { cut = true; continue; }
        if (!headed) { nodes.push(this.buildGroupHeader(g)); headed = true; }
        if (budget > 0) budget--;
        const rsig = JSON.stringify(r);
        const hit = this.rowCache.get(r.questId);
        const entry = hit && hit.sig === rsig ? hit : { sig: rsig, el: r.compact ? this.buildCooldownRow(r) : this.buildListRow(r) };
        used.set(r.questId, entry);
        nodes.push(entry.el);
      }
    }
    this.rowCache = used;
    this.renderedRows = this.renderLimit - budget; // rows drawn by budget; a tracked row drawn past the page is extra
    if (view.hiddenMatches > 0) {
      if (!cut) nodes.push(this.el('div', 'dwql-note dwql-hidden', hiddenMatchesText(view.hiddenMatches)));
    } else if (view.groups.length === 0) nodes.push(this.el('div', 'dwql-note', LIST_EMPTY_TEXT));
    // Moving nodes drops focus; a reused row keeps its button, so put focus back on it (keyboard navigation survives a refresh).
    const active = this.doc.activeElement as HTMLElement | null;
    const inBody = !!active && active !== this.doc.body && sh.body.contains(active);
    const activeRowId = inBody ? (active!.closest('.dwql-row') as HTMLElement | null)?.dataset.questId : undefined;
    const activeFold = inBody ? active!.dataset.fold : undefined;
    sh.body.replaceChildren(...nodes);
    if (inBody && this.doc.activeElement !== active) {
      // A reused element is focused again as it is; a rebuilt row or section header gets focus on its matching control.
      if (sh.body.contains(active!)) active!.focus();
      else if (activeRowId !== undefined) {
        const row = [...sh.body.querySelectorAll<HTMLElement>('.dwql-row')].find((r) => r.dataset.questId === activeRowId);
        row?.querySelector<HTMLElement>('button')?.focus();
      } else if (activeFold !== undefined) sh.body.querySelector<HTMLElement>(`[data-fold="${activeFold}"]`)?.focus();
    }
    sh.body.scrollTop = scroll;
    // A page that does not overflow the box by the margin can never fire a scroll event: draw the next page until it does or all rows are drawn.
    if (sh.body.clientHeight > 0 && this.renderedRows < this.totalRows() && sh.body.scrollHeight - sh.body.clientHeight < LIST_APPEND_MARGIN_PX) {
      this.renderLimit += LIST_PAGE_ROWS;
      this.redrawList();
    }
  }

  /** A stroked icon on the 24 px box, in the text's colour. */
  private strokeSvg(size: number, shapes: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]>): SVGElement {
    const svg = this.doc.createElementNS(SVG_NS, 'svg');
    const attrs = { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
    for (const [tag, list] of shapes) {
      const shape = this.doc.createElementNS(SVG_NS, tag);
      for (const [k, v] of list) shape.setAttribute(k, v);
      svg.appendChild(shape);
    }
    return svg;
  }

  private buildGroupHeader(g: ListGroupView): HTMLElement {
    const text = `${g.label}  ${g.count}`;
    if (!g.foldable) return this.el('div', 'dwql-group', text);
    const id = g.id as FoldableGroupId;
    const head = this.doc.createElement('button');
    head.type = 'button';
    head.className = 'dwql-group dwql-fold';
    head.dataset.fold = id;
    head.setAttribute('aria-expanded', g.folded ? 'false' : 'true');
    head.append(this.strokeSvg(10, [['path', [['d', g.folded ? CHEVRON_FOLDED : CHEVRON_OPEN]]]]), this.el('span', 'dwql-fold-label', text));
    if (g.soonestText) {
      const next = this.el('span', 'dwql-next');
      next.append(this.strokeSvg(11, CLOCK_SHAPES), this.doc.createTextNode(`next in ${g.soonestText}`));
      head.appendChild(next);
    }
    head.addEventListener('click', () => this.toggleFold(id));
    return head;
  }

  /** A header click. During a search it holds for that search text only and saves nothing. */
  private toggleFold(id: FoldableGroupId): void {
    if (this.search.trim() !== '') {
      if (!this.searchFolded.delete(id)) this.searchFolded.add(id);
    } else if (id === 'onCooldown') {
      this.prefs = { ...this.prefs, cooldownFolded: !this.prefs.cooldownFolded };
      this.deps.savePrefs?.({ ...this.prefs });
    } else this.completeFolded = !this.completeFolded;
    this.redrawList();
  }

  /** An On cooldown row: the name, and the time left at the right edge. */
  private buildCooldownRow(r: ListRowView): HTMLElement {
    const row = this.el('div', r.dim ? 'dwql-row dwql-cool dwql-dim' : 'dwql-row dwql-cool');
    row.dataset.questId = r.questId;
    if (r.readyAtText) row.title = r.readyAtText;
    const info = this.el('div', 'dwql-info');
    info.appendChild(this.el('div', r.tracked ? 'dwql-name dwql-tracked' : 'dwql-name', r.title));
    row.appendChild(info);
    if (r.tracked) row.appendChild(this.el('span', 'dwql-tracking', 'Tracking'));
    const time = this.el('span', r.cooldownSoon ? 'dwql-time dwql-soon' : 'dwql-time');
    time.append(this.strokeSvg(12, CLOCK_SHAPES), this.doc.createTextNode(r.cooldownBrief ?? ''));
    row.appendChild(time);
    return row;
  }

  private buildListRow(r: ListRowView): HTMLElement {
    const row = this.el('div', r.dim ? 'dwql-row dwql-dim' : 'dwql-row');
    row.dataset.questId = r.questId;
    const info = this.el('div', 'dwql-info');
    const name = this.el('div', r.tracked ? 'dwql-name dwql-tracked' : 'dwql-name');
    name.appendChild(this.doc.createTextNode(r.title));
    info.appendChild(name);
    const sub = this.el('div', 'dwql-sub');
    if (r.exclusive) sub.appendChild(this.el('span', 'dwql-chip', 'Exclusive'));
    sub.appendChild(this.el('span', 'dwql-subtext', r.subText));
    info.appendChild(sub);
    if (r.rewardLines.length > 0 || r.rewardNote) {
      const rw = this.el('div', 'dwql-rewards');
      for (const line of r.rewardLines) rw.appendChild(this.el('div', 'dwql-reward', line));
      if (r.rewardNote) rw.appendChild(this.el('div', 'dwql-reward dwql-reward-note', r.rewardNote));
      if (r.rewardHint) rw.appendChild(this.el('div', 'dwql-reward-hint', r.rewardHint));
      info.appendChild(rw);
    }
    row.appendChild(info);
    const pills: HTMLElement[] = [];
    const pill = (cls: string, text: string, tip: string): void => {
      const el = this.el('span', cls, text);
      el.title = tip;
      pills.push(el);
    };
    if (r.pillText) pill(r.pillRed ? 'dwql-pill dwql-red' : 'dwql-pill', r.pillText, 'Minimum level');
    if (r.recText) pill('dwql-pill', r.recText, 'Recommended level');
    // Two pills are stacked in one column so the title keeps its width; one alone sits in the row itself.
    if (pills.length > 1) {
      const column = this.el('div', 'dwql-pills');
      column.append(...pills);
      row.appendChild(column);
    } else if (pills.length === 1) row.appendChild(pills[0]!);
    if (r.tracked) row.appendChild(this.el('span', 'dwql-tracking', 'Tracking'));
    else if (r.canTrack) row.appendChild(this.btn('Track', () => this.trackRow(r.questId)));
    return row;
  }

  /** One request: the tracker's reply moves the Primary badge (main.ts passes the tracked quest into the view). */
  private trackRow(questId: string): void {
    this.deps.track(questId);
  }

  private wireResize(handle: HTMLElement): void {
    handle.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      if (!root || !w) return;
      const r = root.getBoundingClientRect();
      const startX = ev.clientX;
      const startY = ev.clientY;
      let last = { w: Math.round(r.width), h: Math.round(r.height) };
      const move = (m: MouseEvent): void => {
        const nw = Math.min(Math.max(MIN_W, r.width + m.clientX - startX), Math.max(MIN_W, w.innerWidth - r.left));
        const nh = Math.min(Math.max(MIN_H, r.height + m.clientY - startY), Math.max(MIN_H, w.innerHeight - r.top));
        const at = this.deps.adjustResize?.({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(nw), h: Math.round(nh) })
          ?? { x: r.left, y: r.top, w: nw, h: nh };
        last = { w: Math.round(at.w), h: Math.round(at.h) };
        root.style.left = `${r.left}px`; root.style.top = `${r.top}px`; root.style.marginLeft = '0';
        root.style.width = `${last.w}px`;
        root.style.height = `${last.h}px`;
        root.classList.add('dwql-sized');
      };
      const up = (): void => {
        w.removeEventListener('mousemove', move);
        w.removeEventListener('mouseup', up);
        this.deps.saveSize?.(last);
        const b = root.getBoundingClientRect();
        this.deps.savePosition({ x: Math.round(b.left), y: Math.round(b.top) });
      };
      w.addEventListener('mousemove', move);
      w.addEventListener('mouseup', up);
      ev.preventDefault();
      ev.stopPropagation();
    });
  }

  private wireDrag(handle: HTMLElement): void {
    wireSnapPanelDrag({
      doc: this.doc, handle, root: () => this.root, windowId: 22, hooks: () => this.deps.snapHooks?.() ?? null,
      ignore: (t) => t.classList.contains('dwql-x'),
      moved: (r) => this.deps.savePosition({ x: r.x, y: r.y }),
    });
  }
}
