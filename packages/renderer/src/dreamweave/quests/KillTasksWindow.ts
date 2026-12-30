/**
 * DreamWeave Kill Tasks window (window id 24): the character's kill tasks, needing no managing. A DOM window on the page, docked
 * under the Quests window by default, dragged by its title bar and resized from its bottom-right corner; it does not fold.
 * It is on screen only while the player wants it (its x closes it; a HUD icon, a Track or UI Options brings it back) and there is a
 * row to show. What it shows is KillTasksModel's view; this file only draws it. Server text only ever reaches the DOM through
 * textContent and attributes.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setRynthTier } from '../ui/rynthTiers.js';
import { KILL_TASK_PIN_COLOR } from './questPin.js';
import { KILL_TASKS_WINDOW_ID, clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { placePanel, wireSnapPanelDrag } from '../ui/snap/snapPanelDrag.js';
import { capHeight } from '../ui/snap/snapHeight.js';
import { QUESTS_PINS_DEFAULT_DX, QUESTS_PINS_DEFAULT_DY } from '../ui/snap/snapModel.js';
import { hudDesignScale } from '../map/worldMapHost.js';
import { WindowOpacity, windowBackgroundAlpha } from '../ui/windowOpacity.js';
import { QP_REFRESH_MS, QP_WIDTH_DEFAULT, QP_WIDTH_MAX, QP_WIDTH_MIN, clampQpSize } from './questsPinsModel.js';
import { KT_ROWS, type KillTasksModel, type KtActiveRow, type KtNpcRow, type KtTimerRow, type KtView } from './killTasksModel.js';
import type { KillTaskStore } from './killTaskStore.js';
import type { LegBoxView } from './questDirections.js';

export const KILL_TASKS_ROOT_ID = 'dw-kill-tasks';
export const KILL_TASKS_TITLE = 'Kill Tasks';
const STYLE_ID = 'dw-kill-tasks-style';
const HEIGHT_MIN = 140;
/** A resized window holds as many rows as fit: the title, the ready line, the more line and the padding, then one pitch a row. */
export const KT_CHROME_PX = 98;
export const KT_ROW_PITCH_PX = 34;
export const rowsThatFit = (height: number): number => Math.max(1, Math.floor((height - KT_CHROME_PX) / KT_ROW_PITCH_PX));

/** Directions to a task's NPC (the nav side builds it). Absent: NPC names are plain text. */
export interface KillTaskDirectionsLike {
  /** Bumps whenever activeId() or legs() would answer differently. */
  version(): number;
  /** The task whose route is running, being planned or has just been refused. */
  activeId(): string | null;
  toggle(id: string): void;
  /** The route's legs, the planning line, or the refusal note. */
  legs(): LegBoxView | null;
  /** Ends the running route, or drops the note: the window calls it when it takes away the button that would. */
  stop(): void;
}

export interface KillTasksGeometry { x?: number; y?: number; w?: number; h?: number }

export interface KillTasksWindowDeps {
  model: KillTasksModel;
  store: Pick<KillTaskStore, 'rows' | 'supported' | 'listEpoch' | 'serverNowUnix'>;
  /** The player's choice: its x, the HUD icon, the UI Options checkbox. */
  wanted(): boolean;
  /** The x in the title bar was pressed: the owner of the choice turns the window off. */
  closePressed(): void;
  /** The clock update() is called with, for a click between two frames. */
  now(): number;
  loadGeometry(): KillTasksGeometry | null;
  saveGeometry(g: KillTasksGeometry): void;
  directions?: KillTaskDirectionsLike;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  adjustResize?(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number };
  snapHooks?(): WindowSnapHooks | null;
  /** Windows a window growing downward stops above and scrolls instead (the toolbar, the main chat). Asked at each redraw. */
  keepClear?(): ReadonlyArray<{ id?: number; x: number; y: number; w: number; h: number }>;
  windowOpacity?(): ChatOpacityOptions;
  /** The window changed its height by itself: whatever is docked to it has to follow. */
  resized?(): void;
}

function css(): string {
  const r = `#${KILL_TASKS_ROOT_ID}`;
  return `
${r}{position:fixed;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} *{box-sizing:border-box;min-width:0}
${r} .dwkt-title{flex:none;display:flex;gap:6px;cursor:move;font-weight:600;color:#e4cc83}
${r} .dwkt-title-text{flex:1}
${r} .dwkt-close{flex:none;width:22px;color:#b9ae8a;border-radius:4px;text-align:center}
${r} .dwkt-close:hover{background:#3a3010;color:#ffd24a}
${r} .dwkt-body{display:flex;flex-direction:column;gap:6px;flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:2px 4px;margin:-2px -4px}
${r} .dwkt-body>*{flex:none}
${r} .dwkt-grip{position:absolute;right:1px;bottom:1px;width:9px;height:9px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,#c9a04a 50%,#c9a04a 58%,transparent 58%,transparent 72%,#c9a04a 72%,#c9a04a 80%,transparent 80%)}
${r} .dwkt-grip::after{content:"";position:absolute;right:-6px;bottom:-6px;width:14px;height:14px}
${r} button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
${r} button:focus-visible{outline:2px solid #ffd24a;outline-offset:1px}
${r} .dwkt-cut{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwkt-row{display:grid;grid-template-columns:minmax(0,1fr) auto 22px;gap:2px 8px;align-items:center}
${r} .dwkt-row.dwkt-nocount{grid-template-columns:minmax(0,1fr) 22px}
${r} .dwkt-count{color:#cfc5a2;font-variant-numeric:tabular-nums;white-space:nowrap}
${r} .dwkt-x{width:22px;height:22px;color:#a79c78;border-radius:4px;text-align:center}
${r} .dwkt-x:hover{background:#3a3010;color:#ffd24a}
${r} .dwkt-bar{grid-column:1/-1;height:4px;border-radius:2px;background:#3a3420;overflow:hidden}
${r} .dwkt-bar i{display:block;height:100%;background:#c9a04a}
${r} .dwkt-sub{grid-column:1/-1;font-size:12px;color:#cfc5a2;overflow-wrap:anywhere}
${r} .dwkt-row .dwkt-go,${r} .dwkt-row .dwkt-npcname,${r} .dwkt-row .dwkt-legs{grid-column:1/-1}
${r} .dwkt-filled .dwkt-name,${r} .dwkt-filled .dwkt-count{color:#ffd24a;font-weight:600}
${r} .dwkt-filled .dwkt-bar i{background:#ffd24a}
${r} .dwkt-strip{display:flex;gap:8px;align-items:center;width:100%;text-align:left;color:#ffd24a;font-weight:600;border-top:1px solid #3a3420;padding-top:7px;min-height:30px}
${r} button.dwkt-strip{color:#ffd24a;border-top:1px solid #3a3420;padding-top:7px}
${r} .dwkt-strip>span:first-child{flex:1}
${r} .dwkt-npc{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 8px;align-items:center}
${r} .dwkt-npc>.dwkt-go,${r} .dwkt-npc>.dwkt-npcname,${r} .dwkt-npc>.dwkt-sub,${r} .dwkt-npc>.dwkt-legs{grid-column:1/-1}
${r} .dwkt-go{color:#ffd24a;text-decoration:underline;text-align:left;font-size:12px;min-height:24px;max-width:100%;justify-self:start}
${r} button.dwkt-go{color:#ffd24a}
${r} .dwkt-npcname{font-size:12px;color:#cfc5a2}
${r} .dwkt-done>span{color:#8fd08f}
${r} .dwkt-note{white-space:nowrap}
${r} .dwkt-on{background:#2c2611;box-shadow:0 0 0 4px #2c2611;border-radius:2px}
${r} .dwkt-more{color:#e4cc83;text-align:left;font-size:12px;min-height:24px}
${r} button.dwkt-more{color:#e4cc83;font-size:12px}
${r} .dwkt-head{font-size:12px;color:#b9ae8a;border-top:1px solid #3a3420;padding-top:6px}
${r} .dwkt-line{display:flex;gap:8px;align-items:center;min-height:22px}
${r} .dwkt-line>:first-child{flex:1}
${r} .dwkt-line .dwkt-count,${r} .dwkt-line button{flex:none}
${r} button.dwkt-show{border:1px solid #c9a04a;border-radius:6px;padding:1px 8px;color:#e4cc83;font-size:12px}
${r} .dwkt-ok{color:#8fd08f}
${r} .dwkt-wait{color:#b9ae8a}
${r} .dwkt-legs{margin:0 0 2px 6px;border-left:2px solid ${KILL_TASK_PIN_COLOR};padding:2px 0 2px 8px;font-size:12px}
${r} .dwkt-legs-note{border-color:#7a5d2a;color:#e9d58e}
${r} .dwkt-leg{display:grid;grid-template-columns:2.4em minmax(0,1fr) auto;gap:6px;align-items:baseline;padding:1px 0;color:#e9e1c8}
${r} .dwkt-leg-n{color:#b9ae8a;text-align:right}
${r} .dwkt-leg-text{overflow-wrap:anywhere}
${r} .dwkt-leg-d{color:#b9ae8a;white-space:nowrap}
${r} .dwkt-leg-done{color:#8a8266;text-decoration:line-through}
${r} .dwkt-leg-cur{color:${KILL_TASK_PIN_COLOR};font-weight:600}
`;
}

export class KillTasksWindow {
  private root: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private opacity: WindowOpacity | null = null;
  private drawn: KtView | null = null;
  private drawnRoute = -1;
  private lastHeight = -1;
  /** The snap layout placed the window: its height cap is stale. */
  private stale = false;
  /** The update() clock at the last refresh: what moves outside the layout (the chat, the toolbar) is taken up once a second. */
  private refreshedMs = 0;
  /** The saved geometry, read once a session: the row cap asks for it every frame. */
  private geometry: KillTasksGeometry | null | undefined;
  /** The control that takes the focus at the next draw, when the focused one is about to go. */
  private focusNext: string | null = null;
  /** A mouse button is down in the body: a redraw now would take the pressed control away and lose its click. */
  private pressed = false;
  /** The task whose row the next update scrolls into the list's view. */
  private revealId: string | null = null;
  /** The height of the row the last x was pressed on: the Undo line takes its room, so nothing below moves up. */
  private undoHeight = 0;
  /** The last view had a row to show, whether or not the window is on. */
  private tasks = false;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: KillTasksWindowDeps) {}

  get isOpen(): boolean { return this.root !== null; }
  /** There is something to show: with the window off, the HUD icon has something to bring back. */
  get hasTasks(): boolean { return this.tasks; }

  /** The per-frame hook. The model is asked even while the window is off, so it has seen what happened when it comes back. */
  update(nowMs: number): void {
    this.deps.model.holdFor(this.deps.directions?.activeId() ?? null);
    const view = this.deps.model.view(this.deps.store, nowMs, this.rowCap());
    this.tasks = view.visible;
    if (!view.visible || !this.deps.wanted()) { this.close(); return; }
    if (this.root && !this.root.isConnected) this.close(); // the HUD was built again, and our window went with it
    if (!this.root) this.open();
    else if (this.pressed) return;
    if (this.lastHeight === 0 && this.root!.offsetHeight > 0) {
      // Built while the HUD was hidden, when its scale could not be measured either. Before the comparison below, so that a
      // row changing in the frame the HUD appears does not draw first and skip this.
      this.applyGeometry(this.root!);
      this.lastHeight = -1;
      this.drawn = null;
    }
    const route = this.deps.directions?.version() ?? 0;
    if (view !== this.drawn || route !== this.drawnRoute) {
      this.drawn = view;
      this.drawnRoute = route;
      this.draw(view);
    }
    if (this.stale || nowMs - this.refreshedMs >= QP_REFRESH_MS) {
      this.stale = false;
      this.refreshedMs = nowMs;
      this.place();
    }
    if (this.revealId !== null) this.showRevealed();
  }

  /** Asks for this task's row to be brought into the list's view, once, at the next update. */
  reveal(id: string): void { this.revealId = id; }

  /** By the body's own scroll: scrollIntoView could scroll the page under the game. */
  private showRevealed(): void {
    const body = this.body;
    if (!body) return;
    const row = (Array.from(body.children) as HTMLElement[]).find((e) => e.dataset.task === this.revealId);
    if (row) body.scrollTop += (row.getBoundingClientRect().top - body.getBoundingClientRect().top) / hudDesignScale(this.host).y;
    this.revealId = null;
  }

  close(): void {
    this.root?.remove();
    this.root = null;
    this.body = null;
    this.opacity = null;
    this.drawn = null;
    this.focusNext = null;
    this.pressed = false;
    this.revealId = null;
  }

  /** The snap layout placed the window, moved or not: the next update() caps its height again. */
  markPlaced(): void { this.stale = true; }

  /** The stored position was forgotten: an open window goes where one with none goes. */
  forgetPosition(): void {
    this.geometry = undefined;
    if (!this.root) return;
    this.applyGeometry(this.root);
    this.lastHeight = -1;
    this.place();
  }

  /** The stored size was forgotten: an open window takes the default width, and its height follows its rows again. */
  resetSize(): void {
    this.geometry = undefined;
    if (!this.root) return;
    this.root.style.width = `${QP_WIDTH_DEFAULT}px`;
    this.root.style.height = '';
    this.lastHeight = -1;
    this.drawn = null; // the row count goes back to the unresized one
    this.stale = true;
  }

  /** The session or the character ended: the window goes and the saved geometry is read afresh. */
  endSession(): void {
    this.close();
    this.tasks = false;
    this.geometry = undefined;
  }

  refreshOpacity(): void { this.opacity?.apply(); }

  private saved(): KillTasksGeometry | null {
    if (this.geometry === undefined) this.geometry = this.deps.loadGeometry();
    return this.geometry;
  }

  private save(g: KillTasksGeometry): void {
    this.geometry = { ...this.saved(), ...g };
    this.deps.saveGeometry(this.geometry);
  }

  private page(): { w: number; h: number } {
    const w = this.doc.defaultView;
    return { w: w?.innerWidth ?? 1024, h: w?.innerHeight ?? 768 };
  }

  /**
   * The screen in the HUD's design px, which everything here is in: styles, saved places and the snap layout. Below 800x600
   * the HUD is drawn scaled down, so the pointer and every measured rect are divided by the scale first.
   */
  private viewport(k = hudDesignScale(this.host)): { w: number; h: number } {
    const p = this.page();
    return { w: p.w / k.x, h: p.h / k.y };
  }

  /** 5 until the player has resized the window, then as many as its height holds. */
  private rowCap(): number {
    const h = this.saved()?.h;
    if (typeof h !== 'number') return KT_ROWS;
    // The design screen is never smaller than the page, so the HUD is measured (every frame here) only when it matters.
    return rowsThatFit(h <= this.page().h ? h : Math.min(h, this.viewport().h));
  }

  private open(): void {
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.el('div', '');
    root.id = KILL_TASKS_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE); // the floaty windows' tier: every game panel takes a higher one
    setRynthTier(root, 'docked'); // under Rynth's windows while they show
    root.style.pointerEvents = 'auto'; // the HUD layer it sits in lets the world be clicked through
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', KILL_TASKS_TITLE);
    root.tabIndex = -1;
    this.applyGeometry(root);
    const title = this.el('div', 'dwkt-title');
    title.title = 'Drag to move';
    title.append(this.el('span', 'dwkt-title-text dwkt-cut', KILL_TASKS_TITLE), this.buildClose());
    wireSnapPanelDrag({
      doc: this.doc, handle: title, root: () => this.root, windowId: KILL_TASKS_WINDOW_ID, hooks: () => this.deps.snapHooks?.() ?? null,
      ignore: (t) => t.classList.contains('dwkt-close'),
      scale: () => hudDesignScale(this.host),
      moved: (r) => { this.save({ x: r.x, y: r.y, w: r.w }); this.lastHeight = -1; this.place(); },
    });
    this.body = this.el('div', 'dwkt-body');
    this.body.addEventListener('mousedown', () => this.holdWhilePressed());
    root.append(title, this.body, this.buildGrip());
    this.host.appendChild(root);
    this.root = root;
    this.opacity = new WindowOpacity(root, (engaged) => windowBackgroundAlpha(this.deps.windowOpacity?.() ?? {}, engaged));
    this.drawn = null;
    this.lastHeight = -1;
  }

  /** The saved size and place, or the default ones, brought onto the screen. */
  private applyGeometry(root: HTMLElement): void {
    const vp = this.viewport();
    const g = this.saved();
    const size = clampQpSize(g?.w ?? QP_WIDTH_DEFAULT, g?.h ?? 0, vp.w, vp.h);
    root.style.width = `${size.w}px`;
    if (typeof g?.h === 'number') root.style.height = `${size.h}px`;
    const at = typeof g?.x === 'number' && typeof g.y === 'number'
      ? clampWindowPosition(g.x, g.y, size.w, HEIGHT_MIN, vp.w, vp.h)
      : clampWindowPosition(QUESTS_PINS_DEFAULT_DX, QUESTS_PINS_DEFAULT_DY, size.w, HEIGHT_MIN, vp.w, vp.h);
    root.style.left = `${at.x}px`;
    root.style.top = `${at.y}px`;
  }

  /** mouseup comes before click, and the redraw waits for the next frame, so the click lands. */
  private holdWhilePressed(): void {
    const w = this.doc.defaultView;
    if (!w) return;
    this.pressed = true;
    const release = (): void => {
      this.pressed = false;
      w.removeEventListener('mouseup', release, true);
      w.removeEventListener('blur', release);
    };
    w.addEventListener('mouseup', release, true);
    w.addEventListener('blur', release); // not in capture: that would hear every control's own blur
  }

  /** Outside the body, so a redraw never takes it away; with no key, so it is no neighbour the focus moves to. */
  private buildClose(): HTMLElement {
    const x = this.doc.createElement('button');
    x.type = 'button';
    x.className = 'dwkt-close';
    x.textContent = 'x';
    x.title = 'Close';
    x.setAttribute('aria-label', `Close ${KILL_TASKS_TITLE}`);
    x.addEventListener('click', () => this.deps.closePressed());
    return x;
  }

  private buildGrip(): HTMLElement {
    const grip = this.el('div', 'dwkt-grip');
    grip.title = 'Drag to resize';
    grip.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      if (!root || !w) return;
      const k = hudDesignScale(this.host);
      const b = root.getBoundingClientRect();
      const r = { left: b.left / k.x, top: b.top / k.y, width: b.width / k.x, height: b.height / k.y, bottom: b.bottom / k.y };
      const screen = this.viewport(k);
      const startX = ev.clientX;
      const startY = ev.clientY;
      // Held by its bottom edge, it grows upward: the room is above that edge, not below the top.
      const anchor = this.deps.snapHooks?.()?.heightAnchor(KILL_TASKS_WINDOW_ID);
      const most = Math.max(HEIGHT_MIN, anchor && 'bottom' in anchor ? r.bottom : screen.h - r.top);
      let last: { x: number; y: number; w: number; h: number } | null = null;
      const move = (m: MouseEvent): void => {
        const nw = Math.round(Math.min(Math.max(QP_WIDTH_MIN, r.width + (m.clientX - startX) / k.x), QP_WIDTH_MAX));
        const nh = Math.round(Math.min(Math.max(HEIGHT_MIN, r.height + (m.clientY - startY) / k.y), most));
        // Docked to the right edge, a wider window grows to the left: the snap layout says where it goes.
        const want = { x: Math.round(Math.max(0, Math.min(r.left, screen.w - nw))), y: Math.round(r.top), w: nw, h: nh };
        last = this.deps.adjustResize?.(want) ?? want;
        placePanel(root, last.x, last.y);
        root.style.width = `${last.w}px`;
        root.style.height = `${last.h}px`;
        root.style.maxHeight = '';
      };
      const up = (): void => {
        w.removeEventListener('mousemove', move);
        w.removeEventListener('mouseup', up);
        if (last) this.save({ x: Math.round(last.x), y: Math.round(last.y), w: Math.round(last.w), h: Math.round(last.h) });
      };
      w.addEventListener('mousemove', move);
      w.addEventListener('mouseup', up);
      ev.preventDefault();
      ev.stopPropagation();
    });
    return grip;
  }

  /** Keeps the window where the snap layout says, and an unsized one no taller than the room it has to grow into. */
  private place(): void {
    const root = this.root;
    if (!root || this.deps.snapHooks?.()?.isDragging(KILL_TASKS_WINDOW_ID)) return;
    const w = root.offsetWidth || parseInt(root.style.width, 10) || QP_WIDTH_DEFAULT;
    if (root.style.height) root.style.maxHeight = '';
    else {
      capHeight({
        root, windowId: KILL_TASKS_WINDOW_ID, w, minH: HEIGHT_MIN, screenH: () => this.viewport().h,
        placeFor: this.deps.placeFor, snapHooks: this.deps.snapHooks, keepClear: this.deps.keepClear,
      });
    }
    const h = root.offsetHeight;
    const resized = h !== this.lastHeight;
    if (resized) {
      this.lastHeight = h;
      const p = this.deps.placeFor?.(w, h);
      if (p) placePanel(root, p.x, p.y);
    }
    if (resized) this.deps.resized?.();
  }

  // ---- drawing

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** A line that is cut with an ellipsis; the tooltip has all of it. */
  private cut(tag: string, cls: string, text: string): HTMLElement {
    const e = this.el(tag, `${cls} dwkt-cut`, text);
    e.title = text;
    return e;
  }

  private button(key: string, cls: string, text: string, fn: () => void): HTMLButtonElement {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    b.dataset.key = key;
    b.addEventListener('click', (ev) => {
      // A pointer click leaves no focus behind: Enter opens chat in the game, and would press the button again (or its neighbour).
      // A keyboard press (detail 0) keeps the focus where the player is working.
      if (ev.detail > 0) b.blur();
      fn();
    });
    return b;
  }

  private controls(): HTMLElement[] { return Array.from(this.body?.querySelectorAll<HTMLElement>('[data-key]') ?? []); }

  /** A click changed the model: draw it now rather than at the next frame. */
  private act(change: () => void, focusNext: string | null = null): void {
    this.focusNext = focusNext;
    change();
    this.update(this.deps.now());
  }

  private draw(view: KtView): void {
    const body = this.body;
    if (!body) return;
    this.opacity?.apply();
    const focused = this.doc.activeElement as HTMLElement | null;
    const inside = !!focused && !!this.root?.contains(focused);
    const key = inside ? focused.dataset.key ?? null : null;
    const index = key === null ? -1 : this.controls().indexOf(focused!);
    const scroll = body.scrollTop;
    body.replaceChildren(...this.rows(view));
    if (scroll > 0) body.scrollTop = scroll;
    if (key !== null) this.refocus(key, index);
    this.focusNext = null;
    this.place();
  }

  /** The same control; else another of the same task; else whatever now sits where it was. */
  private refocus(key: string, index: number): void {
    const all = this.controls();
    const id = key.slice(key.indexOf(':') + 1);
    const by = (k: string | null): HTMLElement | undefined => (k === null ? undefined : all.find((c) => c.dataset.key === k));
    const next = by(this.focusNext) ?? by(key) ?? (key.includes(':') ? all.find((c) => c.dataset.key!.slice(c.dataset.key!.indexOf(':') + 1) === id) : undefined)
      ?? all[Math.min(index, all.length - 1)] ?? this.root;
    next?.focus({ preventScroll: true });
  }

  private rows(view: KtView): HTMLElement[] {
    const model = this.deps.model;
    const out: HTMLElement[] = [];
    const undo = view.undo;
    const undoLine = undo ? this.undoLine(undo.id, undo.name) : null;
    const withUndo = (rows: HTMLElement[], part: 'active' | 'more'): HTMLElement[] => {
      if (undoLine && undo!.part === part) rows.splice(undo!.index, 0, undoLine);
      return rows;
    };
    out.push(...withUndo(view.active.map((r) => this.activeRow(r)), 'active'));
    const ready = view.ready;
    if (ready.count > 0) {
      if (ready.toggles) {
        const strip = this.button('ready', 'dwkt-strip', '', () => this.act(() => model.toggleReady()));
        strip.setAttribute('aria-expanded', String(ready.open));
        strip.append(this.el('span', 'dwkt-cut', ready.label), this.el('span', '', ready.open ? 'Close' : 'Show'));
        out.push(strip);
      } else out.push(this.el('div', 'dwkt-strip', ready.label));
      if (ready.open) out.push(...ready.rows.map((r) => this.npcRow(r)));
    }
    out.push(...view.turnedIn.map((r) => this.turnedInRow(r)));
    const more = view.more;
    if (more) {
      const b = this.button('more', 'dwkt-more', more.open ? 'Show less' : more.label, () => this.act(() => model.toggleMore()));
      b.setAttribute('aria-expanded', String(more.open));
      if (!more.open && more.againLabel) {
        const [before, after] = more.label.split(more.againLabel);
        b.replaceChildren(before!, this.el('span', 'dwkt-ok', more.againLabel), after!);
      }
      out.push(b);
      if (more.open) {
        const waiting = withUndo(more.active.map((r) => this.activeRow(r)), 'more');
        if (waiting.length) out.push(this.el('div', 'dwkt-head', 'Also in progress'), ...waiting);
        if (more.hidden.length) {
          out.push(this.el('div', 'dwkt-head', 'Hidden by you'));
          for (const h of more.hidden) {
            const line = this.el('div', 'dwkt-line');
            const show = this.button(`show:${h.id}`, 'dwkt-show', 'Show', () => this.act(() => model.show(h.id), `hide:${h.id}`));
            show.setAttribute('aria-label', `Show ${h.name}`);
            line.append(this.cut('span', '', h.name), this.el('span', 'dwkt-count dwkt-wait', h.count), show);
            out.push(line);
          }
        }
        if (more.again.length) out.push(this.el('div', 'dwkt-head', 'Ready to take again'), ...more.again.map((r) => this.timerRow(r)));
        if (more.timers.length) out.push(this.el('div', 'dwkt-head', 'Timers'), ...more.timers.map((r) => this.timerRow(r)));
      }
    }
    return out;
  }

  private undoLine(id: string, name: string): HTMLElement {
    const line = this.el('div', 'dwkt-line');
    if (this.undoHeight) line.style.minHeight = `${this.undoHeight}px`;
    line.append(this.cut('span', 'dwkt-wait', `Hidden: ${name}`), this.button('undo', 'dwkt-show', 'Undo', () => this.act(() => this.deps.model.undoHide(), `hide:${id}`)));
    return line;
  }

  private activeRow(r: KtActiveRow): HTMLElement {
    const row = this.el('div', `dwkt-row${r.tone === 'filled' ? ' dwkt-filled' : ''}${r.count ? '' : ' dwkt-nocount'}`);
    row.dataset.task = r.id;
    const x = this.button(`hide:${r.id}`, 'dwkt-x', '\u00d7', () => {
      this.undoHeight = row.offsetHeight;
      this.act(() => this.deps.model.hide(r.id, this.deps.now()), 'undo');
    });
    x.setAttribute('aria-label', `Hide ${r.name}`);
    x.title = 'Hide';
    row.append(this.cut('span', 'dwkt-name', r.name));
    if (r.count) row.append(this.el('span', 'dwkt-count', r.count));
    row.append(x);
    if (r.count) {
      const bar = this.el('div', 'dwkt-bar');
      const fill = this.el('i', '');
      fill.style.width = `${Math.round(r.fraction * 100)}%`;
      bar.appendChild(fill);
      row.appendChild(bar);
    }
    if (r.sub) row.appendChild(this.el('div', 'dwkt-sub', r.sub));
    if (r.text) row.appendChild(this.el('div', 'dwkt-sub', r.text));
    // Only a task not taken yet sends the player to an NPC from this list.
    if (r.tone === 'notTaken') this.addNpc(row, r);
    return row;
  }

  /** The NPC as the Directions button (with the route under it), or as plain text when there is no way there. */
  private addNpc(row: HTMLElement, r: { id: string; npc: string; directions: boolean }): void {
    if (!r.npc) return;
    const directions = this.deps.directions;
    if (!directions || !r.directions) { row.appendChild(this.cut('span', 'dwkt-npcname', r.npc)); return; }
    const mine = directions.activeId() === r.id;
    const legs = mine ? directions.legs() : null;
    const running = mine && legs?.kind !== 'note';
    const b = this.button(`go:${r.id}`, 'dwkt-go dwkt-cut', running ? `Stop directions to ${r.npc}` : r.npc, () => this.act(() => {
      this.deps.model.keepReadyOpen(r.id);
      directions.toggle(r.id);
    }));
    b.title = b.textContent ?? '';
    row.appendChild(b);
    if (running) row.classList.add('dwkt-on');
    if (legs) row.appendChild(this.legs(legs));
  }

  private legs(box: LegBoxView): HTMLElement {
    const wrap = this.el('div', `dwkt-legs${box.kind === 'route' ? '' : ' dwkt-legs-note'}`);
    if (box.kind !== 'route') { wrap.textContent = box.text; return wrap; }
    for (const leg of box.rows) {
      const line = this.el('div', `dwkt-leg${leg.state === 'done' ? ' dwkt-leg-done' : leg.state === 'current' ? ' dwkt-leg-cur' : ''}`);
      if (leg.state === 'current') line.setAttribute('aria-current', 'step');
      line.title = leg.title;
      line.append(this.el('span', 'dwkt-leg-n', leg.label), this.el('span', 'dwkt-leg-text', leg.locked ? `${leg.text} (Locked)` : leg.text), this.el('span', 'dwkt-leg-d', leg.distance));
      wrap.appendChild(line);
    }
    return wrap;
  }

  private npcRow(r: KtNpcRow): HTMLElement {
    const row = this.el('div', 'dwkt-npc');
    row.dataset.task = r.id;
    row.append(this.cut('span', 'dwkt-name', r.name), this.el('span', ''));
    if (r.npc) this.addNpc(row, r);
    else if (r.text) row.appendChild(this.el('div', 'dwkt-sub', r.text));
    return row;
  }

  private turnedInRow(r: KtNpcRow): HTMLElement {
    const row = this.el('div', 'dwkt-npc dwkt-done');
    row.dataset.task = r.id;
    row.append(this.cut('span', 'dwkt-name', r.name), this.el('span', 'dwkt-note', r.note));
    return row;
  }

  private timerRow(r: KtTimerRow): HTMLElement {
    const row = this.el('div', 'dwkt-npc');
    row.dataset.task = r.id;
    row.append(this.cut('span', 'dwkt-name', r.name), this.el('span', `dwkt-note ${r.again ? 'dwkt-ok' : 'dwkt-wait'}`, r.note));
    // Before the NPC and apart from it: a long name is cut off, these words never are.
    if (r.say) row.appendChild(this.el('div', 'dwkt-sub', r.say));
    if (r.again) this.addNpc(row, r);
    return row;
  }
}
