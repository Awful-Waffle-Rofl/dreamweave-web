/**
 * DreamWeave Quests window, the Stamps tab: the account's quest stamps, what Deed-Counter Watari Jun holds and the
 * milestone ladder. The model is stampRewards.ts; the window owns the frame and the scroll box (qpTab.ts).
 */
import type { StampsState } from './questTracker.js';
import type { QpTabBody } from './qpTab.js';
import { buildStampsView, waitingRewards, type StampRow, type StampsView } from './stampRewards.js';

export interface StampsTabDeps {
  /** The latest Stamps state, or null when the server never sent one. A new message is a new object. */
  stamps(): StampsState | null;
  /** Recall to the Marketplace, where Watari Jun stands: what typing /mp does. */
  goMarketplace(): void;
}

const STYLE_ID = 'dw-stamps-style';
const GO_TITLE = 'Recall to the Marketplace, the same as typing /mp';

const CSS = `
.dwst{display:flex;flex-direction:column;gap:7px}
.dwst>*{flex:none}
.dwst-head{display:flex;align-items:baseline;gap:8px}
.dwst-total{font-size:24px;line-height:28px;font-weight:700;color:#e4cc83;font-variant-numeric:tabular-nums}
.dwst-label,.dwst-best{font-size:12px;color:#b9ae8a}
.dwst-next{display:flex;flex-direction:column;gap:4px}
.dwst-track{display:block;height:6px;border-radius:3px;background:#3a3420;overflow:hidden}
.dwst-fill{display:block;height:6px;background:#c9a04a}
.dwst-gap{font-weight:600;color:#ffd24a}
.dwst-ready{display:flex;align-items:center;gap:10px;background:#3a3010;border:1px solid #ffd24a;border-radius:6px;padding:7px 10px}
.dwst-ready-text{flex:1;min-width:0;display:flex;flex-direction:column}
.dwst-ready-title{font-weight:600;color:#ffd24a}
.dwst-go{flex:none;white-space:nowrap;font:inherit;font-size:12px;background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 6px;cursor:pointer}
.dwst-link{align-self:flex-start;background:none;border:0;padding:0;font:inherit;font-size:12px;color:#e4cc83;text-decoration:underline;cursor:pointer}
.dwst-go:focus-visible,.dwst-link:focus-visible{outline:2px solid #ffd24a;outline-offset:1px}
.dwst-list{display:flex;flex-direction:column;border-top:1px solid #2a2614}
.dwst-row{position:relative;display:grid;grid-template-columns:20px 44px minmax(0,1fr) auto;gap:6px;align-items:center;min-height:32px;padding:3px 6px 3px 0;box-sizing:border-box;color:#b9ae8a}
.dwst-spine{position:absolute;left:9px;top:0;bottom:0;width:2px;background:#3a3420}
.dwst-done .dwst-spine{background:#7fc47f}
.dwst-node{position:relative;justify-self:center;width:12px;height:12px;box-sizing:border-box;border:2px solid #8a7440;background:#0f0e07}
.dwst-circle{border-radius:50%}
.dwst-diamond{border-radius:2px;transform:rotate(45deg)}
.dwst-bar{width:14px;height:4px;border-color:#fff;background:#fff}
.dwst-n{font-weight:600;font-variant-numeric:tabular-nums}
.dwst-what{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere}
.dwst-muted{font-size:12px;color:#b9ae8a}
.dwst-tag{font-size:12px}
.dwst-t-ready{color:#ffd24a;background:#3a3010}
.dwst-t-ready .dwst-node{border-color:#ffd24a;background:#ffd24a}
.dwst-t-passed .dwst-node{border-color:#7fc47f;background:#7fc47f}
.dwst-t-passed .dwst-collected{color:#7fc47f}
.dwst-t-next{color:#e9e1c8}
.dwst-t-next .dwst-node{border-color:#c9a04a}
.dwst-t-you{color:#fff}
`;

export class StampsTab implements QpTabBody {
  private body: HTMLElement | null = null;
  private drawn: StampsState | null = null;
  private earlier = false;
  private later = false;
  /** A click or a reset drew, or must draw, outside `update`: the next one says so and the window places itself again. */
  private redrawn = false;
  private dotFor: StampsState | null = null;
  private dotValue = false;

  constructor(private readonly doc: Document, private readonly deps: StampsTabDeps) {}

  get available(): boolean {
    const s = this.deps.stamps();
    return !!s && s.enabled && s.rows.length > 0;
  }

  readonly count = 0;

  get dot(): boolean {
    const s = this.deps.stamps();
    if (s !== this.dotFor) { this.dotFor = s; this.dotValue = waitingRewards(s).length > 0; }
    return this.dotValue;
  }

  mount(body: HTMLElement): void {
    this.body = body;
    this.addStyle();
    this.draw();
    this.redrawn = false;
  }

  unmount(): void { this.body = null; }

  update(_nowMs: number): boolean {
    if (!this.body) return false;
    if (this.deps.stamps() !== this.drawn) this.draw();
    else if (!this.redrawn) return false;
    this.redrawn = false;
    return true;
  }

  /** The session ended: both ends of the ladder fold again. */
  reset(): void {
    if (!this.earlier && !this.later) return;
    this.earlier = this.later = false;
    if (this.body) { this.draw(); this.redrawn = true; }
  }

  private addStyle(): void {
    if (this.doc.getElementById(STYLE_ID)) return;
    const style = this.doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    this.doc.head.appendChild(style);
  }

  private draw(): void {
    const body = this.body;
    if (!body) return;
    const s = this.deps.stamps();
    this.drawn = s;
    const active = this.doc.activeElement as HTMLElement | null;
    const focused = active && body.contains(active) ? active.dataset.key : undefined;
    body.textContent = '';
    if (!s || !s.enabled || s.rows.length === 0) return;
    body.appendChild(this.view(buildStampsView(s, { earlier: this.earlier, later: this.later })));
    if (focused) body.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
  }

  private el(tag: string, cls: string, text?: string): HTMLElement {
    const e = this.doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private button(key: string, cls: string, text: string, fn: () => void): HTMLButtonElement {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    b.dataset.key = key;
    b.addEventListener('click', (ev) => {
      // A pointer click leaves no focus behind (Enter opens chat in the game); a keyboard press (detail 0) keeps it.
      if (ev.detail > 0) b.blur();
      fn();
    });
    return b;
  }

  private toggle(change: () => void): void {
    change();
    this.draw();
    this.redrawn = true;
  }

  private view(v: StampsView): HTMLElement {
    const root = this.el('div', 'dwst');
    const head = this.el('div', 'dwst-head');
    head.append(this.el('span', 'dwst-total', v.total), this.el('span', 'dwst-label', v.totalLabel));
    root.appendChild(head);

    const next = this.el('div', 'dwst-next');
    const track = this.el('span', 'dwst-track');
    const fill = this.el('span', 'dwst-fill');
    fill.style.width = `${v.barPct}%`;
    track.appendChild(fill);
    const pay = this.el('span', 'dwst-pay');
    pay.append(this.el('span', 'dwst-gap', v.payGap), v.payWhat ? ` ${v.payWhat}` : '');
    next.append(track, pay);
    root.appendChild(next);
    if (v.bestNote) root.appendChild(this.el('div', 'dwst-best', v.bestNote));

    if (v.ready) {
      const box = this.el('div', 'dwst-ready');
      const text = this.el('span', 'dwst-ready-text');
      text.append(this.el('span', 'dwst-ready-title', 'Ready at Watari Jun'), this.el('span', 'dwst-ready-what', v.ready));
      const go = this.button('go', 'dwst-go', 'Go (/mp)', () => this.deps.goMarketplace());
      go.title = GO_TITLE;
      box.append(text, go);
      root.appendChild(box);
    }
    if (v.earlierText) {
      root.appendChild(this.button('earlier', 'dwst-link', v.earlierText, () => this.toggle(() => { this.earlier = !this.earlier; })));
    }
    const list = this.el('div', 'dwst-list');
    // Green down to the player; past the last milestone the player's own row is green too.
    const you = v.rows.findIndex((r) => r.tone === 'you');
    const allReached = you === v.rows.length - 1;
    v.rows.forEach((r, i) => list.appendChild(this.row(r, i < you || allReached)));
    root.appendChild(list);
    if (v.laterText) {
      root.appendChild(this.button('later', 'dwst-link', v.laterText, () => this.toggle(() => { this.later = !this.later; })));
    }
    return root;
  }

  private row(r: StampRow, done: boolean): HTMLElement {
    const row = this.el('div', `dwst-row dwst-t-${r.tone}${done ? ' dwst-done' : ''}`);
    const what = this.el('span', 'dwst-what');
    what.appendChild(this.el('span', 'dwst-main', r.what));
    if (r.muted) what.appendChild(this.el('span', 'dwst-muted', r.muted));
    row.append(
      this.el('span', 'dwst-spine'),
      this.el('span', `dwst-node dwst-${r.shape}`),
      this.el('span', 'dwst-n', r.n),
      what,
      this.el('span', r.tag === 'Collected' ? 'dwst-tag dwst-collected' : 'dwst-tag', r.tag),
    );
    return row;
  }
}
