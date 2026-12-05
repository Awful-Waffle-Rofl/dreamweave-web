/**
 * DreamWeave world pins: the Pins panel. A small draggable DOM window (title `Pins  n/5`, five rows, three buttons).
 * It holds no pin state: main.ts hands it rows (pinsPanelModel.ts) and every action is a PinRequest through `request`.
 * Labels are typed by players, so they only ever reach the DOM through textContent / input.value.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { PinOp, type PinRequestArgs } from './pinWire.js';
import { PINS_OFF_TEXT, PIN_SLOTS, pinsPanelDefaultRight, pinSelectedTarget, pinsPanelActions, type PinsPanelRow } from './pinsPanelModel.js';

export const PINS_PANEL_ROOT_ID = 'dw-pins-panel';
const STYLE_ID = 'dw-pins-panel-style';
/** Distances change as the player moves: a redraw at most this often when nothing else changed. */
export const PINS_PANEL_REFRESH_MS = 1000;
const LABEL_MAX = 32;

export interface PinsPanelDeps {
  request(req: PinRequestArgs): void;
  selectedGuid(): number;
  say(text: string): void;
  /** The saved window position, if any (FloatyWindowModel's per-character store). */
  loadPosition(): { x: number; y: number } | null;
  savePosition(p: { x: number; y: number }): void;
}

function css(): string {
  const r = `#${PINS_PANEL_ROOT_ID}`;
  return `
${r}{position:fixed;right:24px;top:140px;width:290px;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwpn-title{cursor:move;font-weight:600;color:#e4cc83;white-space:pre;display:flex;justify-content:space-between}
${r} .dwpn-x{cursor:pointer;color:#b9ae8a}
${r} .dwpn-row{display:flex;align-items:center;gap:6px;min-height:24px}
${r} .dwpn-swatch{width:12px;height:12px;border-radius:50%;flex:none}
${r} .dwpn-row.dwpn-empty .dwpn-swatch{opacity:.25}
${r} .dwpn-row.dwpn-hiddenpin .dwpn-label,${r} .dwpn-row.dwpn-hiddenpin .dwpn-where{opacity:.5}
${r} .dwpn-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text}
${r} .dwpn-row.dwpn-quest .dwpn-label{cursor:default}
${r} .dwpn-where{flex:none;color:#b9ae8a;font-size:12px}
${r} .dwpn-rename{flex:1;min-width:0;background:#0e0d06;color:#e9e1c8;border:1px solid #c9a04a;border-radius:4px;font:inherit;padding:1px 4px}
${r} .dwpn-eye,${r} .dwpn-clear,${r} .dwpn-lock{flex:none;width:20px;text-align:center;cursor:pointer;color:#e4cc83}
${r} .dwpn-lock{cursor:default;opacity:.7}
${r} .dwpn-buttons{display:flex;gap:6px;justify-content:flex-end;margin-top:2px}
${r} .dwpn-btn{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 10px;font:inherit}
${r} .dwpn-off{color:#b9ae8a;padding:6px 0}
`;
}

export class PinsPanel {
  private root: HTMLElement | null = null;
  private lastRows: PinsPanelRow[] = [];
  private lastEnabled = true;
  private renaming = false;
  private renameInput: HTMLInputElement | null = null;
  /** Ends the active rename in place (the label comes back, no redraw), so the control that was pressed stays in the DOM. */
  private cancelRename: (() => void) | null = null;
  private lastVersion = -1;
  private lastDrawMs = -Infinity;

  constructor(private readonly doc: Document, private readonly host: HTMLElement, private readonly deps: PinsPanelDeps) {}

  get isOpen(): boolean { return this.root !== null; }

  open(): void {
    if (this.root) return;
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (this.doc.head ?? this.doc.body).appendChild(style);
    }
    const root = this.doc.createElement('div');
    root.id = PINS_PANEL_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Pins');
    const pos = this.deps.loadPosition();
    if (pos) {
      const w = this.doc.defaultView;
      const c = clampWindowPosition(pos.x, pos.y, 290, 200, w?.innerWidth ?? 1024, w?.innerHeight ?? 768);
      root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.right = 'auto';
    } else {
      // No saved spot: clear of the quest tracker overlay's dock column (pinsPanelDefaultRight).
      root.style.right = `${pinsPanelDefaultRight(this.doc.defaultView?.innerWidth ?? 1024)}px`;
    }
    // Keys typed in the rename field must not reach the game's key handlers.
    root.addEventListener('keydown', (e) => { if (isKeyboardField(e.target as Element | null)) e.stopPropagation(); });
    this.host.appendChild(root);
    this.root = root;
    this.lastVersion = -1;
    this.lastDrawMs = -Infinity;
    this.render(this.lastRows, this.lastEnabled);
  }

  close(): void {
    this.root?.remove();
    this.root = null;
    this.renaming = false;
    this.renameInput = null;
    this.cancelRename = null;
  }

  toggle(): void { if (this.root) this.close(); else this.open(); }

  /**
   * The per-frame hook: redraws only when the store version changed or PINS_PANEL_REFRESH_MS passed (distances), and never
   * while a rename is being typed. `build` is called only when a redraw is due.
   */
  update(nowMs: number, version: number, build: () => { rows: PinsPanelRow[]; enabled: boolean }): void {
    if (!this.root || this.renaming) return;
    if (version === this.lastVersion && nowMs - this.lastDrawMs < PINS_PANEL_REFRESH_MS) return;
    this.lastVersion = version;
    this.lastDrawMs = nowMs;
    const b = build();
    this.render(b.rows, b.enabled);
  }

  render(rows: PinsPanelRow[], enabled = true): void {
    this.lastRows = rows;
    this.lastEnabled = enabled;
    const root = this.root;
    if (!root) return;
    this.renaming = false;
    this.renameInput = null;
    this.cancelRename = null;
    const d = this.doc;
    const used = rows.filter((r) => !r.empty).length;

    const title = d.createElement('div');
    title.className = 'dwpn-title';
    const titleText = d.createElement('span');
    titleText.className = 'dwpn-title-text';
    titleText.textContent = `Pins  ${used}/${PIN_SLOTS}`;
    const x = d.createElement('span');
    x.className = 'dwpn-x';
    x.textContent = 'x';
    this.press(x, () => this.close());
    title.append(titleText, x);
    // The title text carries the count for readers of `.dwpn-title`.
    title.title = 'Drag to move';
    this.wireDrag(title);
    const parts: HTMLElement[] = [title];

    if (!enabled) {
      const off = d.createElement('div');
      off.className = 'dwpn-off';
      off.textContent = PINS_OFF_TEXT;
      parts.push(off);
    } else {
      for (const row of rows) parts.push(this.buildRow(row));
    }
    parts.push(this.buildButtons(enabled));
    root.replaceChildren(...parts);
  }

  /**
   * A control that must work while a rename field has focus: the press must not move focus out of the field (a blur-driven redraw
   * between mousedown and mouseup would drop the click), and the click first cancels the rename, then runs.
   */
  private press(el: HTMLElement, fn: () => void): void {
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => { this.cancelRename?.(); fn(); });
  }

  private buildRow(row: PinsPanelRow): HTMLElement {
    const d = this.doc;
    const el = d.createElement('div');
    el.className = `dwpn-row${row.empty ? ' dwpn-empty' : ''}${row.isQuest ? ' dwpn-quest' : ''}${row.hidden ? ' dwpn-hiddenpin' : ''}`;
    el.dataset.slot = String(row.slot);
    const swatch = d.createElement('span');
    swatch.className = 'dwpn-swatch';
    swatch.style.background = row.colour;
    const label = d.createElement('span');
    label.className = 'dwpn-label';
    label.textContent = row.empty ? '(empty)' : row.label;
    const where = d.createElement('span');
    where.className = 'dwpn-where';
    where.textContent = row.where;
    el.append(swatch, label, where);

    const acts = pinsPanelActions(row);
    if (acts.includes('rename')) label.addEventListener('click', () => this.beginRename(row, label));
    const eye = acts.includes('hide') ? 'hide' : acts.includes('show') ? 'show' : null;
    if (eye) {
      const b = d.createElement('span');
      b.className = 'dwpn-eye';
      b.title = eye === 'hide' ? 'Hide' : 'Show';
      b.textContent = eye === 'hide' ? 'o' : '-';
      this.press(b, () => this.deps.request({ op: eye === 'hide' ? PinOp.Hide : PinOp.Unhide, slot: row.slot }));
      el.appendChild(b);
    }
    if (acts.includes('clear')) {
      const b = d.createElement('span');
      b.className = 'dwpn-clear';
      b.title = 'Clear';
      b.textContent = 'x';
      this.press(b, () => this.deps.request({ op: PinOp.Clear, slot: row.slot }));
      el.appendChild(b);
    } else if (row.isQuest) {
      const b = d.createElement('span');
      b.className = 'dwpn-lock';
      b.title = 'Set by a quest';
      b.textContent = '#';
      el.appendChild(b);
    }
    return el;
  }

  private beginRename(row: PinsPanelRow, label: HTMLElement): void {
    if (this.renaming) return;
    this.renaming = true;
    const input = this.doc.createElement('input');
    input.className = 'dwpn-rename';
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
      if (send && v && v !== row.label) this.deps.request({ op: PinOp.Rename, slot: row.slot, label: v });
      this.render(this.lastRows, this.lastEnabled);
    };
    input.addEventListener('keydown', (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === 'Enter') { e.preventDefault(); finish(true); } else if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    // Focus leaving by other means (Tab, a click outside the panel) cancels. Panel controls never take focus (press()). Deferred so a click landing in the same turn is never lost to a redraw.
    input.addEventListener('blur', () => { setTimeout(() => finish(false), 0); });
    label.replaceWith(input);
    input.focus();
  }

  private buildButtons(enabled: boolean): HTMLElement {
    const d = this.doc;
    const row = d.createElement('div');
    row.className = 'dwpn-buttons';
    const mk = (text: string, fn: () => void): HTMLButtonElement => {
      const b = d.createElement('button');
      b.type = 'button';
      b.className = 'dwpn-btn';
      b.textContent = text;
      b.disabled = !enabled;
      this.press(b, fn);
      return b;
    };
    row.append(
      mk('Pin here', () => this.deps.request({ op: PinOp.SetHere })),
      mk('Pin target', () => pinSelectedTarget({ selectedGuid: this.deps.selectedGuid, request: this.deps.request, say: this.deps.say })),
      mk('Clear all', () => this.deps.request({ op: PinOp.ClearAllPlayer })),
    );
    return row;
  }

  private wireDrag(handle: HTMLElement): void {
    handle.addEventListener('mousedown', (ev) => {
      const root = this.root;
      const w = this.doc.defaultView;
      if (!root || !w || (ev.target as HTMLElement).classList.contains('dwpn-x')) return;
      const r = root.getBoundingClientRect();
      const offX = ev.clientX - r.left;
      const offY = ev.clientY - r.top;
      const move = (m: MouseEvent): void => {
        const c = clampWindowPosition(m.clientX - offX, m.clientY - offY, r.width, r.height, w.innerWidth, w.innerHeight);
        root.style.left = `${c.x}px`; root.style.top = `${c.y}px`; root.style.right = 'auto';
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
