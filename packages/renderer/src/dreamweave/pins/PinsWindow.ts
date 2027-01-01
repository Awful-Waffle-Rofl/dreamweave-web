/**
 * DreamWeave Pins window (window id 23): the player's pin management, split out of the Quests window so each does one job. One
 * row per used pin (and the tracked quest's pin) with its eye, rename and clear, Hide all / Show all, Clear all, Pin target, and the
 * route button and route list of a player pin (Nav-to). A DOM window in the HUD layer (the game's panels draw over it), snap-managed: it docks
 * under the radar by default and is closed until the player opens it (the radar's pin button, or the Pins keybind). It holds no pin state:
 * main.ts hands it the pin rows and every action is a callback in `deps`. Pin labels only ever reach the DOM through textContent / input.value.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setRynthTier } from '../ui/rynthTiers.js';
import { PINS_WINDOW_ID, TOOLBAR_WIDTH, clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { PinOp, type PinRequestArgs } from './pinWire.js';
import { PINS_OFF_TEXT, pinSelectedTarget, type PinsPanelRow } from './pinsPanelModel.js';
import type { NavState } from '../nav/navStore.js';
import type { WindowSnapHooks } from '../ui/snap/snapController.js';
import { QUESTS_PINS_DEFAULT_DY } from '../ui/snap/snapModel.js';
import { placePanel, wireSnapPanelDrag } from '../ui/snap/snapPanelDrag.js';
import { capHeight } from '../ui/snap/snapHeight.js';
import type { DragHold } from '../ui/snap/dragHold.js';
import { hudDesignScale } from '../map/worldMapHost.js';
import { RADAR_SIZE_DEFAULT } from '../../ui/radar/RadarView.js';
import { WindowOpacity } from '../ui/windowOpacity.js';
import type { TrackerView } from '../quests/questTrackerPanelModel.js';
import { DIRECTIONS_ICON_ATTRS, DIRECTIONS_ICON_SHAPES } from '../quests/directionsIcon.js';
import {
  NAV_STOP_TEXT, QP_REFRESH_MS, buildIndicators, buildNavBox, indicatorActions, navButtonView, navIndicatorOf, pinSlotsToToggle, questsPinsBackgroundAlpha,
  type IndicatorRow, type IndicatorsView, type NavBoxView,
} from '../quests/questsPinsModel.js';

export { PINS_WINDOW_ID };
export const PINS_WINDOW_ROOT_ID = 'dw-pins-window';
export const PINS_WINDOW_TITLE = 'Pins';
export const PINS_WINDOW_WIDTH = TOOLBAR_WIDTH;
const STYLE_ID = 'dw-pins-window-style';
const LABEL_MAX = 32;
/** The smallest height the window is capped to. */
const HEIGHT_MIN = 120;
/** The size the layout assumes for a Pins window that has never been open: a dock is judged by it. */
export const PINS_WINDOW_DEFAULT_SIZE = { w: PINS_WINDOW_WIDTH, h: HEIGHT_MIN };
const SVG_NS = 'http://www.w3.org/2000/svg';

/** What main.ts builds for each redraw: the same input the Quests window gets (its pin rows and the tracked quest's pin line). */
export interface PinsWindowInput {
  tracker: Pick<TrackerView, 'mode' | 'title' | 'pinLine'>;
  pins: { rows: PinsPanelRow[]; enabled: boolean };
}

export interface PinsWindowDeps {
  pinRequest(req: PinRequestArgs): void;
  selectedGuid(): number;
  say(text: string): void;
  /** The quest pin's saved show/hide choice (true: hidden in the world, radar and map), and the setter. It lives with the Quests window. */
  questPinHidden(): boolean;
  setQuestPinHidden(hidden: boolean): void;
  /** The player's choice to have the window open (default false: closed until opened). */
  loadOpen(): boolean;
  saveOpen(open: boolean): void;
  /** The window's saved position (the snap framework's fallback), or null. */
  loadPosition(): { x: number; y: number } | null;
  savePosition(p: { x: number; y: number }): void;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  /** After an open, close or drag: fit, docks and the screen clamp. */
  settled?(): void;
  /** A move drag begins: layout settles wait for it (dragHold.ts). */
  holdDrag?(element: () => Element | null, abort: () => void): DragHold | null;
  snapHooks?(): WindowSnapHooks | null;
  /** Windows a window growing downward stops above and scrolls instead (the toolbar, the main chat, the panels). Asked at each redraw. */
  keepClear?(): ReadonlyArray<{ id?: number; x: number; y: number; w: number; h: number }>;
  /** The window changed its height by itself: whatever is docked to it has to follow. */
  resized?(): void;
  /** The window opened or closed, by whatever means. */
  onOpenChanged?(open: boolean): void;
  windowOpacity?(): ChatOpacityOptions;
  /** Nav-to for player pins: the route state, its change counter and the two requests. Absent: no route buttons. */
  nav?: { state(): NavState; version(): number; start(indicator: number): void; stop(): void };
}

function css(): string {
  const r = `#${PINS_WINDOW_ROOT_ID}`;
  return `
${r}{position:fixed;box-sizing:border-box;width:${PINS_WINDOW_WIDTH}px;max-height:calc(100vh - ${QUESTS_PINS_DEFAULT_DY}px);padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwpw-body{display:flex;flex-direction:column;gap:4px;min-height:0;overflow-y:auto}
${r} .dwqp-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between;gap:6px}
${r} .dwqp-x{flex:none;cursor:pointer;color:#b9ae8a;width:16px;text-align:center}
${r} .dwqp-ind-head{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
${r} .dwqp-ind-title{flex:1;min-width:0;color:#e4cc83;font-weight:600}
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
${r} .dwqp-note{color:#b9ae8a;font-size:12px}
${r} .dwqp-confirm-ask{color:#e9d58e;font-size:12px}
${r} .dwqp-btn{white-space:nowrap;flex:none;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 6px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwqp-btn:disabled{opacity:.5;cursor:default}
`;
}

export class PinsWindow {
  private root: HTMLElement | null = null;
  private opacity: WindowOpacity | null = null;
  private lastInput: PinsWindowInput | null = null;
  private lastRevision = -1;
  private lastPinVersion = -1;
  private lastNavVersion = -1;
  private lastDrawMs = -Infinity;
  /** What the window currently shows: an identical redraw is skipped, so scroll, selection and focus survive a tick. */
  private lastSig = '';
  private lastHeight = -1;
  /** The snap layout placed the window: its height cap is stale. */
  private stale = false;
  private renaming = false;
  private renameInput: HTMLInputElement | null = null;
  /** Ends the active rename in place (the label comes back, no redraw), so the control that was pressed stays in the DOM. */
  private cancelRename: (() => void) | null = null;
  /** The Clear all pins confirm step is showing. */
  private confirmClearAll = false;
  /** The saved open choice, read once per session (update() asks every frame). */
  private wantOpen: boolean | null = null;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: PinsWindowDeps) {}

  get isOpen(): boolean { return this.root !== null; }
  /** The player wants the window open (saved choice). */
  get wanted(): boolean { return this.wantOpen ??= this.deps.loadOpen(); }
  /** The window-opacity options changed (a slider moved): repaint the background in place. */
  refreshOpacity(): void { this.opacity?.apply(); }

  /** The snap layout placed the window, moved or not: the next update() caps its height again. */
  markPlaced(): void { this.stale = true; }

  /** The screen or the stored layout changed: an open window takes its stored place again. */
  reloadGeometry(): void {
    if (!this.root || this.deps.snapHooks?.()?.isDragging(PINS_WINDOW_ID)) return;
    this.applyStoredPlace(this.root);
    this.lastHeight = -1;
    this.stale = true;
  }

  /** The saved place, or the right edge under a radar of the default size. */
  private applyStoredPlace(root: HTMLElement): void {
    const vp = this.viewport();
    const saved = this.deps.loadPosition() ?? { x: vp.w - PINS_WINDOW_WIDTH, y: RADAR_SIZE_DEFAULT };
    const c = clampWindowPosition(saved.x, saved.y, PINS_WINDOW_WIDTH, HEIGHT_MIN, vp.w, vp.h);
    root.style.left = `${c.x}px`; root.style.top = `${c.y}px`;
  }

  // ---- open / close

  open(): void {
    if (this.root) return;
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.doc.createElement('div');
    root.id = PINS_WINDOW_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    setRynthTier(root, 'docked'); // under Rynth's windows while they show
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', PINS_WINDOW_TITLE);
    root.style.pointerEvents = 'auto'; // the HUD layer it sits in lets the world be clicked through
    this.applyStoredPlace(root);
    // Keys typed in the rename field must not reach the game's key handlers.
    root.addEventListener('keydown', (e) => { if (isKeyboardField(e.target as Element | null)) e.stopPropagation(); });
    this.host.appendChild(root);
    this.root = root;
    this.opacity = new WindowOpacity(root, (engaged) => questsPinsBackgroundAlpha(this.deps.windowOpacity?.() ?? {}, engaged));
    this.lastRevision = -1;
    this.lastPinVersion = -1;
    this.lastDrawMs = -Infinity;
    this.lastSig = '';
    this.lastHeight = -1;
    if (this.lastInput) this.render(this.lastInput);
    this.deps.onOpenChanged?.(true);
    this.deps.settled?.();
  }

  /** The screen in the HUD's design px, which everything here is in (below 800x600 the HUD is drawn scaled down). */
  private viewport(): { w: number; h: number } {
    const k = hudDesignScale(this.host);
    const w = this.doc.defaultView;
    return { w: (w?.innerWidth ?? 1024) / k.x, h: (w?.innerHeight ?? 768) / k.y };
  }

  /** Removes the window without touching the player's choice (teardown). */
  close(): void {
    const was = this.root !== null;
    this.root?.remove();
    this.root = null;
    this.opacity = null;
    this.renaming = false;
    this.renameInput = null;
    this.cancelRename = null;
    this.confirmClearAll = false;
    if (was) { this.deps.onOpenChanged?.(false); this.deps.settled?.(); }
  }

  /** The world session ended: the window goes; the next character's saved choice is read when it next updates. */
  endSession(): void {
    this.close();
    this.lastInput = null;
    this.lastRevision = -1;
    this.lastPinVersion = -1;
    this.lastSig = '';
    this.wantOpen = null;
  }

  /** The window's own close control: the player closed it, so it stays closed until the radar's pin button or the keybind opens it. */
  userClose(): void {
    this.wantOpen = false;
    this.deps.saveOpen(false);
    this.close();
  }

  /** The radar's pin button and the keybind: closes an open window as the player's choice, or opens it. */
  toggle(): void {
    if (this.root) { this.userClose(); return; }
    this.wantOpen = true;
    this.deps.saveOpen(true);
    this.open();
  }

  /**
   * The per-frame hook. `build` is called only when a redraw is due: the store revision, the pin version or the nav version changed, or
   * QP_REFRESH_MS passed (pin distances change as the player moves). Opens the window when the saved choice says so.
   */
  update(nowMs: number, revision: number, pinVersion: number, build: () => PinsWindowInput): void {
    if (this.root && !this.root.isConnected) { this.close(); this.lastRevision = -1; } // the HUD was built again, and our window went with it
    if (!this.root && !this.wanted) return;
    if (this.root && this.stale) { this.stale = false; this.place(); }
    const navVersion = this.deps.nav?.version() ?? 0;
    const changed = revision !== this.lastRevision || pinVersion !== this.lastPinVersion || navVersion !== this.lastNavVersion;
    this.lastNavVersion = navVersion;
    if (!changed && !(this.root && nowMs - this.lastDrawMs >= QP_REFRESH_MS)) return;
    const input = build();
    this.lastInput = input;
    if (!this.root) this.open();
    if (this.root) this.render(input);
    // After open(), which resets both so a keybind open redraws on the next frame.
    this.lastRevision = revision;
    this.lastPinVersion = pinVersion;
    this.lastDrawMs = nowMs;
  }

  // ---- render

  render(input: PinsWindowInput): void {
    this.lastInput = input;
    const root = this.root;
    if (!root) return;
    this.opacity?.apply(); // a redraw can remove the focused child: re-read hover and focus
    if (this.renaming) return; // a pin label is being typed: nothing redraws under the cursor
    const sig = JSON.stringify([this.deps.questPinHidden(), input, this.confirmClearAll, this.deps.nav?.state() ?? null]);
    if (sig === this.lastSig) { this.place(); return; }
    this.lastSig = sig;
    const ind = buildIndicators(input.tracker, this.deps.questPinHidden(), input.pins.rows, input.pins.enabled);
    const prevBody = (root.querySelector('.dwpw-body') as HTMLElement | null)?.scrollTop ?? 0;
    const body = this.el('div', 'dwpw-body');
    const navState = this.deps.nav?.state();
    if (ind.pinsOff) body.appendChild(this.el('div', 'dwqp-note dwqp-pins-off', PINS_OFF_TEXT));
    for (const row of ind.rows) {
      body.appendChild(this.buildRow(row));
      const box = navState && row.kind === 'pin' && !row.noMarker ? buildNavBox(navIndicatorOf(row), navState) : null;
      if (box) body.appendChild(this.buildNavBox(box, navIndicatorOf(row)));
    }
    if (ind.rows.length === 0 && !ind.pinsOff) body.appendChild(this.el('div', 'dwqp-note', 'Nothing pinned.'));
    const focusKey = this.focusKeyOf(this.doc.activeElement);
    root.replaceChildren(this.buildTitle(), this.buildHeader(ind), body);
    if (focusKey) this.restoreFocus(focusKey);
    const b = root.querySelector('.dwpw-body') as HTMLElement | null;
    if (b && prevBody > 0) b.scrollTop = prevBody;
    this.place();
  }

  /** A stable identity for a focused control (its pin slot, class and label), so a rebuild can focus its twin. */
  private focusKeyOf(el: Element | null): string | null {
    const root = this.root;
    if (!root || !el || el === this.doc.body || !root.contains(el) || !(el instanceof (this.doc.defaultView as any).HTMLElement)) return null;
    const h = el as HTMLElement;
    if (h.tagName === 'INPUT') return null;
    const slot = (h.closest('[data-slot]') as HTMLElement | null)?.dataset.slot ?? '';
    // A route button's label flips between Route and Stop on a press: its identity is the indicator, not the words.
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

  /**
   * Keeps the window where the snap layout says (it docks under the radar), unless the layout has no entry for it, and no taller
   * than the room it has to grow into. Not while the player drags it.
   */
  private place(): void {
    const root = this.root;
    if (!root || this.deps.snapHooks?.()?.isDragging(PINS_WINDOW_ID)) return;
    const w = root.offsetWidth || PINS_WINDOW_WIDTH;
    capHeight({
      root, windowId: PINS_WINDOW_ID, w, minH: HEIGHT_MIN, screenH: () => this.viewport().h,
      placeFor: this.deps.placeFor, snapHooks: this.deps.snapHooks, keepClear: this.deps.keepClear,
    });
    const h = root.offsetHeight;
    const resized = h !== this.lastHeight;
    this.lastHeight = h;
    const p = this.deps.placeFor?.(w, h);
    if (p && (resized || `${Math.round(p.x)}px` !== root.style.left || `${Math.round(p.y)}px` !== root.style.top)) placePanel(root, p.x, p.y);
    if (resized) this.deps.resized?.();
  }

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private svg(attrs: ReadonlyArray<readonly [string, string]>, shapes: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]>): SVGElement {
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

  // ---- title bar

  private buildTitle(): HTMLElement {
    const title = this.el('div', 'dwqp-title');
    const text = this.el('span', 'dwqp-title-text', PINS_WINDOW_TITLE);
    const x = this.el('span', 'dwqp-x', 'x');
    x.title = 'Close';
    x.addEventListener('click', () => this.userClose());
    title.append(text, x);
    title.title = 'Drag to move';
    wireSnapPanelDrag({
      doc: this.doc, handle: title, root: () => this.root, windowId: PINS_WINDOW_ID, hooks: () => this.deps.snapHooks?.() ?? null,
      scale: () => hudDesignScale(this.host),
      ignore: (t) => t.classList.contains('dwqp-x'),
      hold: (element, abort) => this.deps.holdDrag?.(element, abort) ?? null,
      moved: (r) => { this.deps.savePosition({ x: r.x, y: r.y }); this.deps.settled?.(); },
    });
    return title;
  }

  // ---- the header: count, Hide all, Clear all, Pin target

  private buildHeader(ind: IndicatorsView): HTMLElement {
    const head = this.el('div', 'dwqp-ind-head');
    const count = this.el('span', 'dwqp-ind-title', ind.headerText);
    count.title = ind.headerLabel;
    head.appendChild(count);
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
    return head;
  }

  private redraw(): void { if (this.lastInput) this.render(this.lastInput); }

  private pinTarget(): void {
    pinSelectedTarget({ selectedGuid: this.deps.selectedGuid, request: this.deps.pinRequest, say: this.deps.say });
  }

  /** Hide all / Show all: the quest pin's saved choice and one op per player pin whose state differs. */
  private setAll(rows: readonly IndicatorRow[], hide: boolean): void {
    const q = rows.find((r) => r.kind === 'quest' && !r.noMarker);
    if (q && q.hidden !== hide) this.deps.setQuestPinHidden(hide);
    for (const slot of pinSlotsToToggle(rows, hide)) this.deps.pinRequest({ op: hide ? PinOp.Hide : PinOp.Unhide, slot });
    this.lastSig = '';
    this.redraw();
  }

  // ---- rows

  private buildRow(row: IndicatorRow): HTMLElement {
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
    // The quest pin's directions live on its quest step; only a player pin has a route button here.
    const navState = this.deps.nav?.state();
    const navView = navState && row.kind === 'pin' ? navButtonView(row, navState) : null;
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
        if (row.kind === 'quest') { this.deps.setQuestPinHidden(!row.hidden); this.lastSig = ''; this.redraw(); }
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

  /** The Directions button between the distance and the eye: starts a route to the pin, or stops the one it already has. */
  private buildNavButton(row: IndicatorRow, active: boolean, label: string): HTMLButtonElement {
    const indicator = navIndicatorOf(row);
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = `dwqp-nav${active ? ' dwqp-on' : ''}`;
    b.dataset.nav = String(indicator);
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
    b.appendChild(this.svg(DIRECTIONS_ICON_ATTRS, DIRECTIONS_ICON_SHAPES));
    this.press(b, () => { if (active) this.deps.nav?.stop(); else this.deps.nav?.start(indicator); });
    return b;
  }

  /** The route box under a player pin's row: the steps, the planning line, or the reason there is no route. */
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
    return this.svg([['viewBox', '0 0 24 24'], ['width', '16'], ['height', '16'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']], shapes);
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
}
