/**
 * DreamWeave quest tracker: the quest log window. A paged list (the server answers op 4 with one page of a fixed size),
 * with Random and prev/next in the header and a Track button per row. It holds no state: main.ts hands it a LogView
 * (questLogPanelModel.ts). Server text only ever reaches the DOM through textContent.
 */
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { LOG_EMPTY_TEXT, LOG_LOADING_TEXT, LOG_RETRY_TEXT, type LogRowView, type LogView } from './questLogPanelModel.js';

export const QUEST_LOG_ROOT_ID = 'dw-quest-log';
const STYLE_ID = 'dw-quest-log-style';
export const QUEST_LOG_REFRESH_MS = 1000;
const WIDTH = 340;

export interface QuestLogPanelDeps {
  /** Asks the server for a zero-based page; false when the request was not sent (rate limit, not subscribed). */
  requestPage(page: number): boolean;
  track(questId: string): void;
  random(): void;
  loadPosition(): { x: number; y: number } | null;
  savePosition(p: { x: number; y: number }): void;
  isDisabled(): boolean;
}

function css(): string {
  const r = `#${QUEST_LOG_ROOT_ID}`;
  return `
${r}{position:fixed;left:50%;top:120px;margin-left:-${WIDTH / 2}px;width:${WIDTH}px;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwql-title{cursor:move;font-weight:600;color:#e4cc83;display:flex;justify-content:space-between}
${r} .dwql-x{cursor:pointer;color:#b9ae8a}
${r} .dwql-head{display:flex;gap:6px;align-items:center;justify-content:space-between}
${r} .dwql-page{color:#b9ae8a;font-size:12px}
${r} .dwql-list{display:flex;flex-direction:column;gap:4px;max-height:60vh;overflow-y:auto}
${r} .dwql-row{display:flex;gap:6px;align-items:center;border-bottom:1px solid #2a2614;padding-bottom:4px}
${r} .dwql-info{flex:1;min-width:0}
${r} .dwql-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwql-sub{display:flex;gap:4px;flex-wrap:wrap;align-items:center;color:#b9ae8a;font-size:11px}
${r} .dwql-badge{border:1px solid #c9a04a;border-radius:4px;padding:0 4px;color:#e4cc83}
${r} .dwql-btn{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 8px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwql-btn:disabled{opacity:.4;cursor:default}
${r} .dwql-note{color:#b9ae8a;padding:6px 0}
`;
}

export class QuestLogPanel {
  private root: HTMLElement | null = null;
  private lastView: LogView | null = null;
  private lastRevision = -1;
  private lastDrawMs = -Infinity;
  /** The page a request for which was dropped (rate limit, not subscribed yet); retried from update() until one is sent. */
  private pendingPage: number | null = null;
  private lastRetryMs = -Infinity;
  /** What the window currently shows: an identical redraw is skipped, so the list's scroll, focus and hover survive a tick. */
  private lastSig = '';

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: QuestLogPanelDeps) {}

  get isOpen(): boolean { return this.root !== null; }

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
    root.setAttribute('aria-label', 'Quest log');
    const pos = this.deps.loadPosition();
    if (pos) {
      const w = this.doc.defaultView;
      const c = clampWindowPosition(pos.x, pos.y, WIDTH, 200, w?.innerWidth ?? 1024, w?.innerHeight ?? 768);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.marginLeft = '0';
    }
    this.host.appendChild(root);
    this.root = root;
    this.lastRevision = -1;
    this.lastDrawMs = -Infinity;
    this.lastSig = '';
    this.request(0);
    this.render(this.lastView ?? { loaded: false, page: 0, pages: 0, pageText: '', hasPrev: false, hasNext: false, rows: [] });
  }

  close(): void {
    this.root?.remove();
    this.root = null;
    this.pendingPage = null;
  }

  /** The world session ended: the window goes and the previous character's page is forgotten. */
  endSession(): void {
    this.close();
    this.lastView = null;
    this.lastSig = '';
    this.lastRevision = -1;
  }

  /** Sends a page request; a dropped one is remembered and retried. */
  private request(page: number): void {
    const sent = this.deps.requestPage(page);
    this.pendingPage = sent ? null : page;
    if (sent) this.lastRetryMs = -Infinity;
  }

  toggle(): void { if (this.root) this.close(); else this.open(); }

  /** The per-frame hook: redraws when the store changed or a cooldown line is due its once-a-second refresh. Disabled closes it. */
  update(nowMs: number, revision: number, build: () => LogView, disabled: boolean): void {
    if (disabled) { this.close(); return; }
    if (!this.root) return;
    if (this.pendingPage !== null) {
      if (this.lastRetryMs === -Infinity) this.lastRetryMs = nowMs; // the drop just happened: the first retry is a second away
      else if (nowMs - this.lastRetryMs >= QUEST_LOG_REFRESH_MS) {
        this.lastRetryMs = nowMs;
        this.request(this.pendingPage);
        this.lastRevision = -1; // redraw: the retry line goes away once a request is out
      }
    }
    const tick = this.lastView?.rows.some((r) => r.cooldownText !== null) === true && nowMs - this.lastDrawMs >= QUEST_LOG_REFRESH_MS;
    if (revision === this.lastRevision && !tick) return;
    this.lastRevision = revision;
    this.lastDrawMs = nowMs;
    this.render(build());
  }

  render(view: LogView): void {
    this.lastView = view;
    const root = this.root;
    if (!root) return;
    const sig = `${this.pendingPage !== null ? 1 : 0}${JSON.stringify(view)}`;
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    const d = this.doc;
    const el = (tag: string, cls: string, text?: string): HTMLElement => {
      const e = d.createElement(tag);
      e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const btn = (label: string, fn: () => void, disabled = false): HTMLButtonElement => {
      const b = d.createElement('button');
      b.type = 'button';
      b.className = 'dwql-btn';
      b.textContent = label;
      b.disabled = disabled;
      b.addEventListener('click', fn);
      return b;
    };

    const title = el('div', 'dwql-title');
    const x = el('span', 'dwql-x', 'x');
    x.title = 'Close';
    x.addEventListener('click', () => this.close());
    title.append(el('span', 'dwql-title-text', 'Quest log'), x);
    title.title = 'Drag to move';
    this.wireDrag(title);

    const head = el('div', 'dwql-head');
    const go = (page: number): void => { this.request(page); };
    head.append(
      btn('Random', () => this.deps.random()),
      btn('Prev', () => go(Math.max(0, view.page - 1)), !view.loaded || !view.hasPrev),
      el('span', 'dwql-page', view.pageText),
      btn('Next', () => go(view.page + 1), !view.loaded || !view.hasNext),
    );

    const parts: HTMLElement[] = [title, head];
    if (!view.loaded) parts.push(el('div', 'dwql-note', this.pendingPage !== null ? LOG_RETRY_TEXT : LOG_LOADING_TEXT));
    else if (view.rows.length === 0) parts.push(el('div', 'dwql-note', LOG_EMPTY_TEXT));
    else {
      const list = el('div', 'dwql-list');
      for (const r of view.rows) list.appendChild(this.buildRow(r, el, btn));
      parts.push(list);
    }
    root.replaceChildren(...parts);
  }

  private buildRow(
    r: LogRowView, el: (tag: string, cls: string, text?: string) => HTMLElement, btn: (label: string, fn: () => void, disabled?: boolean) => HTMLButtonElement,
  ): HTMLElement {
    const row = el('div', 'dwql-row');
    row.dataset.questId = r.questId;
    const info = el('div', 'dwql-info');
    info.appendChild(el('div', 'dwql-name', r.title));
    const sub = el('div', 'dwql-sub');
    if (r.levelText) sub.appendChild(el('span', 'dwql-level', r.levelText));
    for (const b of r.badges) sub.appendChild(el('span', 'dwql-badge', b));
    if (r.cooldownText) sub.appendChild(el('span', 'dwql-cooldown', r.cooldownText));
    info.appendChild(sub);
    row.append(info, btn(r.canTrack ? 'Track' : 'Tracking', () => this.trackRow(r.questId), !r.canTrack));
    return row;
  }

  /** One request: the tracker's reply moves the Primary badge (main.ts passes the tracked quest into the view). */
  private trackRow(questId: string): void {
    this.deps.track(questId);
  }

  private wireDrag(handle: HTMLElement): void {
    handle.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      if (!root || !w || (ev.target as HTMLElement).classList.contains('dwql-x')) return;
      const r = root.getBoundingClientRect();
      const offX = ev.clientX - r.left;
      const offY = ev.clientY - r.top;
      const move = (m: MouseEvent): void => {
        const c = clampWindowPosition(m.clientX - offX, m.clientY - offY, r.width, r.height, w.innerWidth, w.innerHeight);
        root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.marginLeft = '0';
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
