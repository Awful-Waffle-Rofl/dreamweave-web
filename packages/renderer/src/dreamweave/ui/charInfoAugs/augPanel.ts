/**
 * DreamWeave Character Information augmentation list: the DOM.
 *
 * `mountAugList` builds the list that GameUI appends under the retail text, inside the panel's own
 * scrolling viewport. Rows are real buttons (hover or keyboard focus opens the tooltip), group headers
 * are buttons that fold their group. The tooltip is a small floating box on the document body, clamped
 * to the window. Text goes through the client's AC font when GameUI hands over `renderText`, else it is
 * plain DOM text in the panel's colours.
 */
import { nearestAugNpc, type NsEw } from '../../pins/pinAugNpc.js';
import { setPinCursor } from '../../pins/pinCursor.js';
import type { AugNpc } from './augTable.js';
import {
  AUG_COLORS, buildAugSections, buildAugTooltip, findAugEntry, toggleAugGroup,
  type AugGroupView, type AugPropReader, type AugRowView, type AugSectionView, type AugTooltipView,
} from './augView.js';

export interface AugListDeps {
  doc: Document;
  prop: AugPropReader;
  /** The retail Character Information line(s) for one augmentation id (characterInfoAugLines). */
  retailLines: (id: number) => string[];
  /** AC-font text in a CSS colour (GameUI.renderACText); absent -> DOM text. */
  renderText?: (text: string, color: string) => HTMLElement;
  /** Width of a string in the AC font, to cut long names with an ellipsis; null when not measurable. */
  measureText?: (text: string) => number | null;
  /** z-index for the floating tooltip. */
  zIndex: string;
  /** Width of the panel text column (262 px). */
  width: number;
  /** World pins: a click on a row with a pinnable NPC. Absent outside DreamWeave, so rows do nothing. */
  pinNpc?: (npc: AugNpc, rowRect: DOMRect) => void;
  /** World pins: whether pinning is on right now (pins enabled). Read on hover and click. */
  isPinnable?: () => boolean;
  /** The player's map coordinates (north and east positive), to pick the nearest NPC; null when unknown. */
  viewer?: () => NsEw | null;
}

export interface AugListHandle {
  el: HTMLElement;
  /** Rebuild the rows from the current property values (scroll position is the viewport's, so it stays). */
  refresh(): void;
  dispose(): void;
}

const ROW_HEIGHT = 16;
const TIP_GAP = 14;
const TIP_MARGIN = 4;

/** Where the tooltip box goes for a pointer at (x, y): beside it, flipped or pushed back inside the window. */
export function clampTooltipPosition(
  x: number, y: number, boxW: number, boxH: number, viewW: number, viewH: number,
): { left: number; top: number } {
  let left = x + TIP_GAP;
  if (left + boxW > viewW - TIP_MARGIN) left = x - TIP_GAP - boxW;
  left = Math.max(TIP_MARGIN, Math.min(left, viewW - TIP_MARGIN - boxW));
  let top = y + TIP_GAP;
  if (top + boxH > viewH - TIP_MARGIN) top = viewH - TIP_MARGIN - boxH;
  top = Math.max(TIP_MARGIN, top);
  return { left, top };
}

/** Cut `text` to fit `maxWidth` with "..." (ASCII; the AC font has no ellipsis glyph guarantee). */
export function fitText(text: string, maxWidth: number, measure: (t: string) => number | null): string {
  const w = measure(text);
  if (w === null || w <= maxWidth) return text;
  let t = text;
  while (t.length > 1) {
    t = t.slice(0, -1);
    const m = measure(`${t.trimEnd()}...`);
    if (m === null || m <= maxWidth) return `${t.trimEnd()}...`;
  }
  return '...';
}

export function mountAugList(deps: AugListDeps): AugListHandle {
  const { doc } = deps;
  const root = doc.createElement('div');
  root.dataset.charInfoAugs = '1';
  Object.assign(root.style, { width: `${deps.width}px`, paddingBottom: '8px', boxSizing: 'border-box' });

  let tip: HTMLElement | null = null;
  let focusKey: string | null = null;
  let disposed = false;

  const hideTip = (): void => { if (tip) { tip.remove(); tip = null; } };

  const text = (s: string, color: string, size: string): HTMLElement => {
    const span = doc.createElement('span');
    span.textContent = s;
    span.style.color = color;
    span.style.fontSize = size;
    return span;
  };

  const showTip = (entryId: number, x: number, y: number): void => {
    hideTip();
    const entry = findAugEntry(entryId);
    if (!entry) return;
    const view = buildAugTooltip(entry, deps.prop(entryId) ?? 0, deps.retailLines(entryId));
    tip = buildTooltip(doc, view, deps.zIndex);
    doc.body.appendChild(tip);
    placeTip(x, y);
  };
  const placeTip = (x: number, y: number): void => {
    if (!tip) return;
    const r = tip.getBoundingClientRect();
    const win = doc.defaultView;
    const pos = clampTooltipPosition(x, y, r.width, r.height, win?.innerWidth ?? 1024, win?.innerHeight ?? 768);
    tip.style.left = `${pos.left}px`;
    tip.style.top = `${pos.top}px`;
  };

  const label = (s: string, color: string, size: string, maxWidth?: number): HTMLElement => {
    if (deps.renderText) {
      const wrap = doc.createElement('span');
      wrap.dataset.augText = s;
      wrap.style.display = 'block';
      wrap.appendChild(deps.renderText(maxWidth !== undefined && deps.measureText ? fitText(s, maxWidth, deps.measureText) : s, color));
      return wrap;
    }
    const span = text(s, color, size);
    span.dataset.augText = s;
    return span;
  };

  const sectionHeader = (sec: AugSectionView): HTMLElement => {
    const head = doc.createElement('div');
    Object.assign(head.style, {
      marginTop: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      borderBottom: '1px solid #5c4d28', minHeight: `${ROW_HEIGHT}px`,
    });
    head.dataset.augSection = sec.title;
    head.appendChild(label(sec.title, AUG_COLORS.sectionTitle, '12.5px'));
    head.appendChild(label(sec.tally, AUG_COLORS.dim, '11px'));
    return head;
  };

  const arrow = (open: boolean): HTMLElement => {
    const a = doc.createElement('span');
    Object.assign(a.style, {
      display: 'inline-block', width: '0', height: '0', flex: 'none', marginRight: '5px',
      ...(open
        ? { borderLeft: '3px solid transparent', borderRight: '3px solid transparent', borderTop: `4px solid ${AUG_COLORS.dim}` }
        : { borderTop: '3px solid transparent', borderBottom: '3px solid transparent', borderLeft: `4px solid ${AUG_COLORS.dim}` }),
    });
    return a;
  };

  const groupHeader = (g: AugGroupView): HTMLElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.dataset.augGroup = g.key;
    b.setAttribute('aria-expanded', g.open ? 'true' : 'false');
    Object.assign(b.style, {
      boxSizing: 'border-box', width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      marginTop: '3px', minHeight: `${ROW_HEIGHT}px`, padding: '0 2px 0 0', border: '0', background: 'none',
      font: 'inherit', textAlign: 'left', cursor: 'pointer', pointerEvents: 'auto',
    });
    const left = doc.createElement('span');
    Object.assign(left.style, { display: 'flex', alignItems: 'center' });
    left.appendChild(arrow(g.open));
    left.appendChild(label(g.name.toUpperCase(), AUG_COLORS.dim, '10.5px'));
    b.appendChild(left);
    b.appendChild(label(g.tally, AUG_COLORS.dim, '10.5px'));
    b.addEventListener('click', () => {
      toggleAugGroup(g.key);
      focusKey = `group:${g.key}`;
      hideTip();
      render();
    });
    return b;
  };

  const row = (r: AugRowView): HTMLElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.dataset.augId = String(r.id);
    b.dataset.owned = r.owned ? '1' : '0';
    b.setAttribute('aria-label', r.countText ? `${r.name}, ${r.countText}` : r.name);
    Object.assign(b.style, {
      boxSizing: 'border-box', width: '100%', display: 'flex', alignItems: 'center', gap: '6px',
      height: `${ROW_HEIGHT}px`, padding: '0 2px 0 4px', border: '0', background: 'none',
      font: 'inherit', textAlign: 'left', cursor: 'default', color: r.textColor, pointerEvents: 'auto',
    });
    const dot = doc.createElement('span');
    dot.dataset.augDot = '1';
    Object.assign(dot.style, { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: r.dotColor });
    const nameBox = doc.createElement('span');
    Object.assign(nameBox.style, { flex: '1', minWidth: '0', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' });
    const countW = r.countText && deps.measureText ? (deps.measureText(r.countText) ?? 0) : 0;
    const avail = deps.width - 4 - 2 - 7 - 12 - countW;
    nameBox.appendChild(label(r.name, r.textColor, '12.5px', avail));
    const count = doc.createElement('span');
    count.style.flex = 'none';
    if (r.countText) count.appendChild(label(r.countText, AUG_COLORS.dim, '11px'));
    b.appendChild(dot);
    b.appendChild(nameBox);
    b.appendChild(count);

    // World pins: the NPC a click would pin, or null (no pin action, no pin cursor).
    const pinTarget = (): AugNpc | null => {
      if (!deps.pinNpc || !deps.isPinnable?.()) return null;
      const entry = findAugEntry(r.id);
      return entry ? nearestAugNpc(entry.npcs, deps.viewer?.() ?? null) : null;
    };
    b.addEventListener('mouseenter', () => setPinCursor(b, pinTarget() !== null));
    b.addEventListener('mouseleave', () => setPinCursor(b, false));
    b.addEventListener('click', () => {
      const n = pinTarget();
      if (n) deps.pinNpc!(n, b.getBoundingClientRect());
    });

    const light = (on: boolean): void => { b.style.background = on ? 'rgba(255,255,255,0.08)' : 'none'; };
    b.addEventListener('mouseenter', (e) => { light(true); showTip(r.id, (e as MouseEvent).clientX, (e as MouseEvent).clientY); });
    b.addEventListener('mousemove', (e) => placeTip((e as MouseEvent).clientX, (e as MouseEvent).clientY));
    b.addEventListener('mouseleave', () => { light(false); hideTip(); });
    b.addEventListener('focus', () => {
      light(true);
      const rect = b.getBoundingClientRect();
      showTip(r.id, rect.left + rect.width / 2, rect.top + rect.height / 2);
    });
    b.addEventListener('blur', () => { light(false); hideTip(); });
    return b;
  };

  const render = (): void => {
    if (disposed) return;
    hideTip();
    // A focused row or header keeps keyboard focus across the rebuild.
    const active = doc.activeElement as HTMLElement | null;
    if (active && root.contains(active) && focusKey === null) {
      if (active.dataset.augId) focusKey = `row:${active.dataset.augId}`;
      else if (active.dataset.augGroup) focusKey = `group:${active.dataset.augGroup}`;
    }
    root.textContent = '';
    for (const sec of buildAugSections(deps.prop)) {
      root.appendChild(sectionHeader(sec));
      for (const g of sec.groups) {
        root.appendChild(groupHeader(g));
        if (g.open) for (const r of g.rows) root.appendChild(row(r));
      }
    }
    if (focusKey !== null) {
      const [kind, key] = [focusKey.slice(0, focusKey.indexOf(':')), focusKey.slice(focusKey.indexOf(':') + 1)];
      const again = Array.from(root.querySelectorAll<HTMLElement>(kind === 'row' ? '[data-aug-id]' : '[data-aug-group]'))
        .find((el) => (kind === 'row' ? el.dataset.augId : el.dataset.augGroup) === key);
      focusKey = null;
      again?.focus();
    }
  };
  render();

  return { el: root, refresh: render, dispose: () => { disposed = true; hideTip(); } };
}

function buildTooltip(doc: Document, v: AugTooltipView, zIndex: string): HTMLElement {
  const box = doc.createElement('div');
  box.dataset.charInfoAugTip = '1';
  Object.assign(box.style, {
    position: 'fixed', left: '0px', top: '0px', zIndex, width: '240px', boxSizing: 'border-box',
    background: 'rgba(14,12,9,0.96)', border: '1px solid #8a7339', padding: '8px 10px',
    fontFamily: "Georgia, 'Times New Roman', serif", boxShadow: '0 4px 12px rgba(0,0,0,0.6)', pointerEvents: 'none',
  });
  const div = (css: Partial<CSSStyleDeclaration>, txt?: string): HTMLElement => {
    const d = doc.createElement('div');
    Object.assign(d.style, css);
    if (txt !== undefined) d.textContent = txt;
    return d;
  };
  const head = div({ display: 'flex', alignItems: 'center', gap: '6px' });
  const dot = doc.createElement('span');
  Object.assign(dot.style, { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: v.dotColor });
  const name = doc.createElement('span');
  name.dataset.tipName = '1';
  Object.assign(name.style, { fontSize: '14px', color: '#f3e6c4' });
  name.textContent = v.name;
  head.appendChild(dot);
  head.appendChild(name);
  box.appendChild(head);
  const status = div({ fontSize: '11px', color: v.statusColor }, v.status);
  status.dataset.tipStatus = '1';
  box.appendChild(status);
  const desc = div({ marginTop: '5px', fontSize: '12px', lineHeight: '15px', color: '#e8dcc0' }, v.desc);
  desc.dataset.tipDesc = '1';
  box.appendChild(desc);
  for (const line of v.retailLines) {
    const l = div({ marginTop: '4px', fontSize: '11px', lineHeight: '14px', fontStyle: 'italic', color: '#cfc4a6' }, line);
    l.dataset.tipRetail = '1';
    box.appendChild(l);
  }
  const foot = div({ marginTop: '6px', paddingTop: '5px', borderTop: '1px solid #5c4d28', fontSize: '11px', lineHeight: '14px', color: '#cfc4a6' });
  if (v.cost !== null) {
    const cost = div({});
    cost.dataset.tipCost = '1';
    const k = doc.createElement('span');
    k.style.color = AUG_COLORS.dim;
    k.textContent = 'Cost: ';
    cost.appendChild(k);
    cost.appendChild(doc.createTextNode(v.cost));
    foot.appendChild(cost);
  }
  for (const n of v.npcs) {
    const line = div({ marginTop: '3px' });
    line.dataset.tipNpc = n.name;
    const nm = doc.createElement('span');
    nm.style.color = '#f3e6c4';
    nm.textContent = n.name;
    line.appendChild(nm);
    if (n.note) {
      const note = doc.createElement('span');
      note.style.color = AUG_COLORS.dim;
      note.textContent = ` ${n.note}`;
      line.appendChild(note);
    }
    foot.appendChild(line);
    const where = div({ color: AUG_COLORS.dim }, n.where);
    where.dataset.tipWhere = '1';
    foot.appendChild(where);
  }
  box.appendChild(foot);
  return box;
}
