/**
 * DreamWeave quest tracker: the overlay. A small draggable DOM window docked at the right edge below the radar, collapsible
 * to its title bar. It holds no quest state: main.ts hands it a TrackerView (questTrackerPanelModel.ts) and every action is
 * a callback in `deps`. Server text only ever reaches the DOM through textContent.
 */
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import {
  QUEST_TRACKER_DOCK_RIGHT, QUEST_TRACKER_WIDTH, TRACKER_COMPLETE_TEXT, TRACKER_EMPTY_HINT, TRACKER_EMPTY_TEXT, TRACKER_GUIDE_MISSING_TEXT, TRACKER_MARK_COMPLETE_TEXT, TRACKER_MARK_STEP_TEXT, TRACKER_UNMARK_STEP_TEXT, trackerAutoShows, trackerNeedsTick,
  type TrackerRowView, type TrackerUiState, type TrackerView,
} from './questTrackerPanelModel.js';

export const QUEST_TRACKER_ROOT_ID = 'dw-quest-tracker';
const STYLE_ID = 'dw-quest-tracker-style';
/** A redraw at most this often when only a cooldown line is counting down. */
export const QUEST_TRACKER_REFRESH_MS = 1000;
const WIDTH = QUEST_TRACKER_WIDTH;
/** Gap under the radar, and the right margin shared with the Pins panel. */
const DOCK_GAP = 8;
const DOCK_RIGHT = QUEST_TRACKER_DOCK_RIGHT;
/** Mark complete re-enables after this long with no tracker update, so a reply that never arrives cannot leave it greyed for good. */
export const DONE_TIMEOUT_MS = 5000;
/** The per-step Mark done / Unmark controls re-enable on the same terms. */
export const STEP_MARK_TIMEOUT_MS = DONE_TIMEOUT_MS;

export interface QuestTrackerPanelDeps {
  untrack(): void;
  /** Mark complete (op 5): the tracked guide finishes by hand. Called once per click; returns false when the request was not sent (rate limit, unsubscribed). The panel holds the button disabled until the next tracker update. */
  done(): boolean;
  /** Mark one step done (op 6). Same contract as `done`: once per click, false when not sent. */
  markStep(stepIndex: number, questId: string): boolean;
  /** Take the player's mark off one step (op 7). Same contract as `markStep`. */
  unmarkStep(stepIndex: number, questId: string): boolean;
  random(): void;
  openLog(): void;
  openUrl(url: string): void;
  /** The lowest bottom edge, in viewport pixels, of what already sits at the right edge (the radar, an open Pins panel); 0 for none. The overlay docks under it. */
  dockBottom(): number;
  loadPosition(): { x: number; y: number } | null;
  savePosition(p: { x: number; y: number }): void;
  loadUi(): TrackerUiState;
  saveUi(s: TrackerUiState): void;
  /** The player's Pin show/hide choice for this character (true: the quest pin is hidden in the world, radar and map). */
  loadPinHidden(): boolean;
  savePinHidden(hidden: boolean): void;
  /** True after the server said Disabled: nothing opens. */
  isDisabled(): boolean;
}

function css(): string {
  const r = `#${QUEST_TRACKER_ROOT_ID}`;
  return `
${r}{position:fixed;right:${DOCK_RIGHT}px;top:150px;width:${WIDTH}px;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwqt-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between;gap:6px}
${r} .dwqt-title-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwqt-fold,${r} .dwqt-x{flex:none;cursor:pointer;color:#b9ae8a;width:16px;text-align:center}
${r} .dwqt-badge{display:inline-block;border:1px solid #c9a04a;border-radius:4px;padding:0 5px;font-size:11px;color:#e4cc83;align-self:flex-start}
${r} .dwqt-steps{display:flex;flex-direction:column;gap:3px;max-height:50vh;overflow-y:auto}
${r} .dwqt-step{display:flex;gap:6px;align-items:flex-start}
${r} .dwqt-mark{flex:none;width:16px;text-align:center;color:#b9ae8a}
${r} .dwqt-text{flex:1;min-width:0;user-select:text}
${r} .dwqt-count{flex:none;color:#b9ae8a;font-size:12px}
${r} .dwqt-step.dwqt-done .dwqt-text{opacity:.55;text-decoration:line-through}
${r} .dwqt-step.dwqt-done .dwqt-mark{color:#7fc47f}
${r} .dwqt-step.dwqt-current .dwqt-text{color:#e4cc83;font-weight:600}
${r} .dwqt-step.dwqt-current .dwqt-mark{color:#e4cc83}
${r} .dwqt-stamp{flex:none;color:#e4cc83;font-size:.9em;line-height:inherit}
${r} .dwqt-step.dwqt-hidden .dwqt-text{opacity:.5}
${r} .dwqt-tag{color:#b9ae8a;font-size:11px}
${r} .dwqt-note{color:#b9ae8a;font-size:12px}
${r} .dwqt-status{color:#7fc47f;font-weight:600}
${r} .dwqt-buttons{display:flex;flex-wrap:wrap;gap:5px;justify-content:flex-end;margin-top:2px}
${r} .dwqt-pin{display:flex;gap:6px;align-items:center;justify-content:space-between;min-width:0}
${r} .dwqt-pin-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e4cc83;font-size:12px}
${r} .dwqt-pin-text.dwqt-unreachable{color:#d98b6a}
${r} .dwqt-btn:disabled{opacity:.5;cursor:default}
${r} .dwqt-btn{white-space:nowrap;flex:none;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 7px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwqt-step-btn{flex:none;padding:0 5px;font-size:11px}
`;
}

export class QuestTrackerPanel {
  private root: HTMLElement | null = null;
  private ui: TrackerUiState = { closed: false, collapsed: false };
  private uiLoaded = false;
  private pinHiddenNow = false;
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
  /** Bumped whenever the Pin show/hide choice changes, so a poller (the map) can compare cheaply. */
  pinRevision = 0;
  private lastView: TrackerView | null = null;
  private lastRevision = -1;
  private lastDrawMs = -Infinity;
  /** What the window currently shows (the view plus the collapsed flag): an identical redraw is skipped, so scroll, selection and focus survive a tick. */
  private lastSig = '';
  private lastDockTop = -1;
  /** The player dragged it (or had a saved spot): the radar dock no longer decides its top. */
  private placed = false;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: QuestTrackerPanelDeps) {}

  get isOpen(): boolean { return this.root !== null; }
  /** True when the player hid the quest pin (world, radar, map). Saved per character. */
  get pinHidden(): boolean { this.loadUiOnce(); return this.pinHiddenNow; }
  setPinHidden(hidden: boolean): void {
    this.loadUiOnce();
    if (hidden === this.pinHiddenNow) return;
    this.pinHiddenNow = hidden;
    this.pinRevision++;
    this.deps.savePinHidden(hidden);
    if (this.lastView) this.render(this.lastView);
  }
  get uiState(): TrackerUiState { this.loadUiOnce(); return { ...this.ui }; }

  private loadUiOnce(): void {
    if (this.uiLoaded) return;
    this.uiLoaded = true;
    this.ui = { ...this.deps.loadUi() };
    this.pinHiddenNow = this.deps.loadPinHidden();
  }
  private setUi(patch: Partial<TrackerUiState>): void {
    this.loadUiOnce();
    this.ui = { ...this.ui, ...patch };
    this.deps.saveUi({ ...this.ui });
  }

  /** Opens the window (no player-choice change). A Disabled server opens nothing. */
  open(): void {
    if (this.root || this.deps.isDisabled()) return;
    this.loadUiOnce();
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.doc.createElement('div');
    root.id = QUEST_TRACKER_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Quest tracker');
    const pos = this.deps.loadPosition();
    if (pos) {
      const w = this.doc.defaultView;
      const c = clampWindowPosition(pos.x, pos.y, WIDTH, 120, w?.innerWidth ?? 1024, w?.innerHeight ?? 768);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.right = 'auto';
      this.placed = true;
    } else {
      this.placed = false;
    }
    this.host.appendChild(root);
    this.root = root;
    this.lastRevision = -1;
    this.lastDrawMs = -Infinity;
    this.lastSig = '';
    this.lastDockTop = -1;
    if (this.lastView) this.render(this.lastView);
  }

  /** Removes the window without touching the player's choice (teardown, Disabled). */
  close(): void {
    this.root?.remove();
    this.root = null;
  }

  /** The world session ended: the window goes, and the next character's saved choice is read afresh. */
  endSession(): void {
    this.close();
    this.uiLoaded = false;
    this.lastView = null;
    this.lastRevision = -1;
    this.lastSig = '';
    this.doneBusy = false;
    this.stepBusy = false;
  }

  /** The window's own close control: the player closed it, so a new tracked quest does not reopen it. */
  userClose(): void {
    // Only a close of a shown quest is a choice; peeking at the empty state and closing it again must not silence later quests.
    if (this.lastView?.mode === 'quest') this.setUi({ closed: true });
    this.close();
  }

  /** The keybind: closes an open overlay as the player's choice, or opens it (and forgets an earlier close). */
  toggle(): void {
    if (this.root) { this.userClose(); return; }
    if (this.deps.isDisabled()) return;
    this.setUi({ closed: false });
    this.open();
  }

  /** Track or Random was pressed from anywhere: the player wants to see the result. */
  reveal(): void {
    if (this.deps.isDisabled()) return;
    if (this.uiState.closed) this.setUi({ closed: false });
  }

  /**
   * The per-frame hook. `build` is called only when a redraw or an auto-show decision is due: the store revision changed,
   * or a cooldown line is counting down and QUEST_TRACKER_REFRESH_MS passed.
   */
  update(nowMs: number, revision: number, build: () => TrackerView): void {
    this.applyDock(); // the radar or the Pins panel may have moved, or the window resized, with no store change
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
    const changed = revision !== this.lastRevision;
    if (!changed && !(this.root && this.lastView && trackerNeedsTick(this.lastView) && nowMs - this.lastDrawMs >= QUEST_TRACKER_REFRESH_MS)) return;
    const view = build();
    this.lastView = view;
    if (view.mode === 'disabled') { this.close(); } else {
      if (!this.root && trackerAutoShows(view, this.uiState)) this.open();
      if (this.root) this.render(view);
    }
    // After open(), which resets both so a keybind open redraws on the next frame.
    this.lastRevision = revision;
    this.lastDrawMs = nowMs;
  }

  render(view: TrackerView): void {
    this.lastView = view;
    const root = this.root;
    if (!root) return;
    this.loadUiOnce();
    const sig = `${this.ui.collapsed ? 1 : 0}${this.pinHiddenNow ? 1 : 0}${this.doneBusy ? 1 : 0}${JSON.stringify(view)}`;
    if (sig === this.lastSig) { this.syncStepButtons(); return; } // the busy flag is not in the sig: flipping disabled in place keeps the step list's scroll
    this.lastSig = sig;
    const parts: HTMLElement[] = [this.buildTitle(view)];
    if (!this.ui.collapsed) {
      if (view.mode === 'empty') parts.push(...this.buildEmpty());
      else parts.push(...this.buildQuest(view));
    }
    const prevTop = (root.querySelector('.dwqt-steps') as HTMLElement | null)?.scrollTop ?? 0;
    root.replaceChildren(...parts);
    const list = root.querySelector('.dwqt-steps') as HTMLElement | null;
    if (list && prevTop > 0) list.scrollTop = prevTop;
    this.syncStepButtons();
    this.applyDock();
  }

  /** Sets the per-step controls' disabled state from the busy flag, in place (no rebuild, so the list keeps its scroll). */
  private syncStepButtons(): void {
    this.root?.querySelectorAll<HTMLButtonElement>('.dwqt-step-btn').forEach((b) => { b.disabled = this.stepBusy; });
  }

  /** While the player has not placed the window: under the radar and under an open Pins panel, whichever is lower. */
  private applyDock(): void {
    const root = this.root;
    if (!root || this.placed) return;
    const w = this.doc.defaultView;
    const top = Math.min(Math.max(0, Math.round(this.deps.dockBottom())) + DOCK_GAP, Math.max(0, (w?.innerHeight ?? 768) - 60));
    if (top === this.lastDockTop) return;
    this.lastDockTop = top;
    root.style.top = `${top}px`;
  }

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private buildTitle(view: TrackerView): HTMLElement {
    const title = this.el('div', 'dwqt-title');
    const fold = this.el('span', 'dwqt-fold', this.ui.collapsed ? '+' : '-');
    fold.title = this.ui.collapsed ? 'Expand' : 'Collapse';
    fold.addEventListener('click', () => { this.setUi({ collapsed: !this.ui.collapsed }); if (this.lastView) this.render(this.lastView); });
    const text = this.el('span', 'dwqt-title-text', view.mode === 'quest' ? view.title : 'Quest tracker');
    const x = this.el('span', 'dwqt-x', 'x');
    x.title = 'Close';
    x.addEventListener('click', () => this.userClose());
    title.append(fold, text, x);
    title.title = 'Drag to move';
    this.wireDrag(title);
    return title;
  }

  private buildEmpty(): HTMLElement[] {
    return [
      this.el('div', 'dwqt-note', TRACKER_EMPTY_TEXT),
      this.el('div', 'dwqt-note', TRACKER_EMPTY_HINT),
      this.buttons([['Pick a random quest', () => { this.reveal(); this.deps.random(); }], ['Open quest log', () => this.deps.openLog()]]),
    ];
  }

  private buildQuest(view: TrackerView): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (view.exclusive) {
      const b = this.el('span', 'dwqt-badge', 'Exclusive');
      b.title = 'This quest is exclusive to DreamWeave.';
      out.push(b);
    }
    if (view.complete) out.push(this.el('div', 'dwqt-status', TRACKER_COMPLETE_TEXT));
    if (view.guideMissing) out.push(this.el('div', 'dwqt-note', TRACKER_GUIDE_MISSING_TEXT));
    if (view.rows.length > 0) {
      const steps = this.el('div', 'dwqt-steps');
      view.rows.forEach((r, i) => steps.appendChild(this.buildStep(r, i, view.questId, view.complete)));
      out.push(steps);
    }
    if (view.pinLine) out.push(this.buildPinRow(view.pinLine));
    if (view.cooldownText) out.push(this.el('div', 'dwqt-note dwqt-cooldown', view.cooldownText));
    if (view.attributionText) out.push(this.el('div', 'dwqt-note dwqt-attribution', view.attributionText));
    const btns: Array<[string, () => void, boolean?]> = [];
    if (view.wikiUrl) btns.push(['Open wiki', () => this.deps.openUrl(view.wikiUrl)]);
    if (view.manualFinish) btns.push([TRACKER_MARK_COMPLETE_TEXT, () => this.sendDone(), this.doneBusy]);
    btns.push(['Untrack', () => this.deps.untrack()], ['Random', () => { this.reveal(); this.deps.random(); }], ['Log', () => this.deps.openLog()]);
    out.push(this.buttons(btns));
    return out;
  }

  /** One Mark complete click: sends op 5 once, then holds the button disabled until the next tracker update. */
  private sendDone(): void {
    if (this.doneBusy) return;
    this.doneBusy = true;
    this.doneRev = this.seenRevision;
    this.doneAtMs = this.seenNowMs;
    if (!this.deps.done()) this.doneBusy = false; // not sent, so no reply is coming: leave the button live
    if (this.lastView) this.render(this.lastView);
  }

  /** One Mark done / Unmark click: sends op 6 or 7 once, then holds every step control disabled until the next tracker update. */
  private sendStepMark(index: number, questId: string, mark: boolean): void {
    if (this.stepBusy) return;
    this.stepBusy = true;
    this.stepRev = this.seenRevision;
    this.stepAtMs = this.seenNowMs;
    const sent = mark ? this.deps.markStep(index, questId) : this.deps.unmarkStep(index, questId);
    if (!sent) this.stepBusy = false; // not sent, so no reply is coming: leave the control live
    if (this.lastView) this.render(this.lastView);
  }

  /** The pin line and its Hide pin / Show pin toggle, on a row of its own so the pin line keeps a row of its own. */
  private buildPinRow(line: { text: string; unreachable: boolean }): HTMLElement {
    const row = this.el('div', 'dwqt-pin');
    const text = this.el('span', `dwqt-pin-text${line.unreachable ? ' dwqt-unreachable' : ''}`, line.text);
    text.title = line.text; // the line is cut with an ellipsis when long; the tooltip holds all of it
    row.appendChild(text);
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = 'dwqt-btn dwqt-pin-toggle';
    b.textContent = this.pinHiddenNow ? 'Show pin' : 'Hide pin';
    b.title = this.pinHiddenNow ? 'Show the quest pin in the world, radar and map' : 'Hide the quest pin in the world, radar and map';
    b.addEventListener('click', () => this.setPinHidden(!this.pinHiddenNow));
    row.appendChild(b);
    return row;
  }

  private buildStep(r: TrackerRowView, index: number, questId: string, complete: boolean): HTMLElement {
    const row = this.el('div', `dwqt-step dwqt-${r.mark}`);
    const mark = this.el('span', 'dwqt-mark', r.mark === 'done' ? 'x' : r.mark === 'current' ? '>' : r.mark === 'hidden' ? '-' : 'o');
    const text = this.el('span', 'dwqt-text', r.text);
    row.append(mark, text);
    if (r.earnsStamp && r.mark !== 'done') row.appendChild(this.stampIcon());
    if (r.optional) row.appendChild(this.el('span', 'dwqt-tag', 'optional'));
    if (r.manual) row.appendChild(this.el('span', 'dwqt-tag', 'manual'));
    if (r.counterText) row.appendChild(this.el('span', 'dwqt-count', r.counterText));
    // Markable and Marked are never set on a hidden row (the model clears them), a complete quest offers neither, and a marked step is not also offered Mark done.
    if (!complete && (r.marked || r.markable)) {
      const b = this.doc.createElement('button');
      b.type = 'button';
      b.className = 'dwqt-btn dwqt-step-btn';
      b.textContent = r.marked ? TRACKER_UNMARK_STEP_TEXT : TRACKER_MARK_STEP_TEXT;
      if (this.stepBusy) b.disabled = true;
      b.addEventListener('click', () => this.sendStepMark(index, questId, !r.marked));
      row.appendChild(b);
    }
    return row;
  }

  /** A small gold stamp icon: icon only, labelled for assistive tech and hover. */
  private stampIcon(): HTMLElement {
    const s = this.el('span', 'dwqt-stamp');
    s.title = 'Earns a quest stamp';
    s.setAttribute('role', 'img');
    s.setAttribute('aria-label', 'Earns a quest stamp');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = this.doc.createElementNS(NS, 'svg');
    for (const [k, v] of [['viewBox', '0 0 12 12'], ['width', '11'], ['height', '11'], ['aria-hidden', 'true']]) svg.setAttribute(k, v);
    const r = this.doc.createElementNS(NS, 'rect'); // a perforated postage-stamp outline
    for (const [k, v] of [['x', '1.5'], ['y', '1.5'], ['width', '9'], ['height', '9'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-dasharray', '1.6 1.2']]) r.setAttribute(k, v);
    const c = this.doc.createElementNS(NS, 'circle'); // the seal dot
    for (const [k, v] of [['cx', '6'], ['cy', '6'], ['r', '2'], ['fill', 'currentColor']]) c.setAttribute(k, v);
    svg.append(r, c);
    s.appendChild(svg);
    return s;
  }

  private buttons(defs: Array<[string, () => void, boolean?]>): HTMLElement {
    const row = this.el('div', 'dwqt-buttons');
    for (const [label, fn, disabled] of defs) {
      const b = this.doc.createElement('button');
      b.type = 'button';
      b.className = 'dwqt-btn';
      b.textContent = label;
      if (disabled) b.disabled = true;
      b.addEventListener('click', fn);
      row.appendChild(b);
    }
    return row;
  }

  private wireDrag(handle: HTMLElement): void {
    handle.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      const t = ev.target as HTMLElement;
      if (!root || !w || t.classList.contains('dwqt-x') || t.classList.contains('dwqt-fold')) return;
      const r = root.getBoundingClientRect();
      const offX = ev.clientX - r.left;
      const offY = ev.clientY - r.top;
      const move = (m: MouseEvent): void => {
        const c = clampWindowPosition(m.clientX - offX, m.clientY - offY, r.width, r.height, w.innerWidth, w.innerHeight);
        root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.right = 'auto';
        this.placed = true;
      };
      const up = (): void => {
        w.removeEventListener('mousemove', move);
        w.removeEventListener('mouseup', up);
        const b = root.getBoundingClientRect();
        this.deps.savePosition({ x: Math.round(b.left), y: Math.round(b.top) });
      };
      w.addEventListener('mousemove', move);
      w.addEventListener('mouseup', up);
      ev.preventDefault();
    });
  }
}
