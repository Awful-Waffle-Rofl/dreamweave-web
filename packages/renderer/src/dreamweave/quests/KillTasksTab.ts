/**
 * DreamWeave Quests window, Kill tasks tab: the character's kill tasks, needing no managing. What it shows is KillTasksModel's
 * view; this file only draws it, into the element the window gives it (qpTab.ts). The window owns the frame, the size and the
 * scroll box. Server text only ever reaches the DOM through textContent and attributes.
 */
import { KILL_TASK_PIN_COLOR } from './questPin.js';
import { KT_ROWS, type KillTasksModel, type KtActiveRow, type KtNpcRow, type KtTimerRow, type KtView } from './killTasksModel.js';
import type { KillTaskStore } from './killTaskStore.js';
import type { LegBoxView } from './questDirections.js';
import type { QpTabBody } from './qpTab.js';

export const KT_EMPTY_TEXT = 'No kill tasks yet.';
const STYLE_ID = 'dw-kill-tasks-style';
/** A taller window holds more rows: the window's frame and tab row, the ready line and the more line, then one pitch a row. */
export const KT_CHROME_PX = 130;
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
  /** Ends the running route, or drops the note: called when the button that would is taken away. */
  stop(): void;
}

export interface KillTasksTabDeps {
  model: KillTasksModel;
  store: Pick<KillTaskStore, 'rows' | 'supported' | 'listEpoch' | 'serverNowUnix'>;
  /** The clock update() is called with, for a click between two frames. */
  now(): number;
  directions?: KillTaskDirectionsLike;
  /** The window's height as the player sized it, null while it fits its content: a taller window lists more hunts. */
  sizedHeight(): number | null;
}

function css(): string {
  const r = '.dwkt-body';
  return `
${r}{padding:2px 4px;margin:-2px -4px}
${r} *{box-sizing:border-box;min-width:0}
${r} button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
${r} button:focus-visible{outline:2px solid #ffd24a;outline-offset:1px}
${r} .dwkt-empty{color:#b9ae8a;font-size:12px}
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

export class KillTasksTab implements QpTabBody {
  /** The window's element while the tab is on screen. */
  private body: HTMLElement | null = null;
  /** The model's last view, on screen or not. */
  private view: KtView | null = null;
  private drawn: KtView | null = null;
  private drawnRoute = -1;
  /** A draw since the last update() said so. */
  private redrawn = false;
  private hunts = 0;
  /** The control that takes the focus at the next draw, when the focused one is about to go. */
  private focusNext: string | null = null;
  /** A mouse button is down in the body: a redraw now would take the pressed control away and lose its click. */
  private pressed = false;
  private release: (() => void) | null = null;
  /** The task whose row the next update scrolls into the list's view. */
  private revealId: string | null = null;
  /** The height of the row the last x was pressed on: the Undo line takes its room, so nothing below moves up. */
  private undoHeight = 0;

  constructor(private readonly doc: Document, private readonly deps: KillTasksTabDeps) {}

  get available(): boolean { return this.deps.store.supported; }
  /** The hunts in progress, those under "more" included; hidden ones and ones ready to turn in are not. */
  get count(): number { return this.hunts; }
  get dot(): boolean { return (this.view?.ready.count ?? 0) > 0; }

  mount(body: HTMLElement): void {
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    body.classList.add('dwkt-body');
    body.tabIndex = -1; // takes the focus when the last control goes
    body.addEventListener('mousedown', () => this.holdWhilePressed());
    this.body = body;
    this.drawn = null;
    this.refresh(this.deps.now());
  }

  unmount(): void {
    this.release?.();
    this.body = null;
    this.drawn = null;
    this.focusNext = null;
    this.revealId = null;
  }

  /** The per-frame hook. The model is asked even while the tab is off screen, so it has seen what happened when it comes back. */
  update(nowMs: number): boolean {
    this.refresh(nowMs);
    // Under a press nothing is redrawn, so the asked row may not be there yet: wait for the release.
    if (this.revealId !== null && !this.pressed) this.showRevealed();
    const redrawn = this.redrawn;
    this.redrawn = false;
    return redrawn;
  }

  /** Asks for this task's row to be brought into the list's view, once, when the tab is next on screen. */
  reveal(id: string): void { this.revealId = id; }

  /** The session or the character ended. */
  endSession(): void {
    this.view = null;
    this.drawn = null;
    this.hunts = 0;
    this.revealId = null;
    this.focusNext = null;
  }

  private refresh(nowMs: number): void {
    const model = this.deps.model;
    model.holdFor(this.deps.directions?.activeId() ?? null);
    const view = model.view(this.deps.store, nowMs, this.rowCap());
    if (view !== this.view) {
      this.view = view;
      this.hunts = view.active.filter((r) => r.tone !== 'filled').length + (view.more?.active.length ?? 0);
    }
    if (!this.body || this.pressed) return;
    const route = this.deps.directions?.version() ?? 0;
    if (view === this.drawn && route === this.drawnRoute) return;
    this.drawn = view;
    this.drawnRoute = route;
    this.draw(view);
    this.redrawn = true;
  }

  /** 5, or more while the player's window is tall enough for them. A shorter window still lists 5 and scrolls. */
  private rowCap(): number {
    if (!this.deps.store.supported) return KT_ROWS; // the saved height is the character's: not asked before its list is in
    const h = this.deps.sizedHeight();
    return h === null ? KT_ROWS : Math.max(KT_ROWS, rowsThatFit(h));
  }

  /** By the body's own scroll: scrollIntoView could scroll the page under the game. */
  private showRevealed(): void {
    const body = this.body;
    if (!body) return;
    const row = (Array.from(body.children) as HTMLElement[]).find((e) => e.dataset.task === this.revealId);
    if (row) body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top;
    this.revealId = null;
  }

  /** mouseup comes before click, and the redraw waits for the next frame, so the click lands. */
  private holdWhilePressed(): void {
    const w = this.doc.defaultView;
    if (!w) return;
    this.release?.();
    this.pressed = true;
    const release = (): void => {
      this.pressed = false;
      this.release = null;
      w.removeEventListener('mouseup', release, true);
      w.removeEventListener('blur', release);
    };
    this.release = release;
    w.addEventListener('mouseup', release, true);
    w.addEventListener('blur', release); // not in capture: that would hear every control's own blur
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
    this.refresh(this.deps.now());
  }

  private draw(view: KtView): void {
    const body = this.body!;
    const focused = this.doc.activeElement as HTMLElement | null;
    const key = focused && body.contains(focused) ? focused.dataset.key ?? null : null;
    const index = key === null ? -1 : this.controls().indexOf(focused!);
    const scroll = body.scrollTop;
    const rows = this.rows(view);
    body.replaceChildren(...(rows.length ? rows : [this.el('div', 'dwkt-empty', KT_EMPTY_TEXT)]));
    if (scroll > 0) body.scrollTop = scroll;
    if (key !== null) this.refocus(key, index);
    this.focusNext = null;
  }

  /** The same control; else another of the same task; else whatever now sits where it was. */
  private refocus(key: string, index: number): void {
    const all = this.controls();
    const id = key.slice(key.indexOf(':') + 1);
    const by = (k: string | null): HTMLElement | undefined => (k === null ? undefined : all.find((c) => c.dataset.key === k));
    const next = by(this.focusNext) ?? by(key) ?? (key.includes(':') ? all.find((c) => c.dataset.key!.slice(c.dataset.key!.indexOf(':') + 1) === id) : undefined)
      ?? all[Math.min(index, all.length - 1)] ?? this.body;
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
