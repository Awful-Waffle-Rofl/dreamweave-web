/**
 * Item hover popover: the DOM view.
 *
 * Draws a `PopoverModel` (the view model of `popoverModel.ts`) into a 300 px card, following the approved canvas. Every
 * text node is a substring of a model row, one of the small approved labels in `LABELS`, or a parenthesis or slash
 * the card puts between two model values; nothing else is written. Model text reaches the DOM through `textContent`
 * only. Icons are the constant SVG strings of `icons.ts`.
 *
 * The root is `pointer-events: none` and `position: fixed` (the caller places it with `left`/`top` and applies the HUD
 * scale). It carries `ac-dat-tooltip` so the HUD's MutationObserver ignores it (DatTooltip.ts).
 *
 * Height cap: with `maxHeight` set, the body clips under a fade and the footer stays; call `refreshItemPopoverFade`
 * after the card is attached (`updateItemPopover` does it itself when the card is already attached).
 */
import { ART_PIXEL } from '../art/artRendering.js';
import { ZLayer, zLayer } from '../../../ui/ZIndexRegistry.js';
import {
  CANTRIP_COLOR, CHECK_COLOR, CROSS_COLOR, DOWN_COLOR, UP_COLOR, VALUE_COLOR,
  checkSvg, crossSvg, diamondSvg, iconSvg, shieldSvg, stopwatchSvg, triangleSvg, type IconName,
} from './icons.js';
import type {
  BuffMark, Headline, HeadlineRow, PopoverModel, ProtectionRow, RequirementRow, SpellNameRow, TagRow, TextRow,
} from './popoverModel.js';

export interface PopoverViewOptions {
  /** Shift held: spell descriptions and the full item description show. */
  expanded: boolean;
  /** Footer hint line (owner-approved wording, supplied by the wiring). */
  hint?: string;
  /** Pixel cap on the card's height; the body clips under a fade, header and footer stay. */
  maxHeight?: number;
  /** The item's icon as a data or object URL, from the existing item-icon renderer. Empty slot when absent. */
  iconUrl?: string | null;
  /** The item's name for the loading and failed states, which have no model. */
  title?: string;
}

/** The only words the card adds to the model's text. */
export const LABELS = {
  appraising: 'Appraising...',
  protection: 'Protection',
  spells: 'Spells',
  spellsUnknown: 'Spells: unknown',
  requires: 'Requires',
  vsMonsters: 'vs. Monsters',
  vsPlayers: 'vs. Players',
  itemLevel: 'Item Level',
} as const;

export const ROOT_CLASS = 'ac-dat-tooltip dw-item-popover';
const STYLE_ID = 'dw-item-popover-style';
export const POPOVER_WIDTH_PX = 300;

const NEUTRAL = '#f5ecda';
const BASE = '#ebe3d3';
const MUTED = '#ab9f88';
const ADJ_COLOR: Readonly<Record<string, string>> = {
  No: '#c58b6e', Poor: '#c58b6e', 'Below Average': '#c9ad78', Average: '#c9bea9',
  'Above Average': '#9fcf8c', Excellent: '#7fd3b2', Unparalleled: '#93bff5',
};
const SPELL_COLOR = '#a9c6f5';

const CSS = `
.dw-item-popover{position:fixed;left:0;top:0;width:${POPOVER_WIDTH_PX}px;box-sizing:border-box;display:flex;flex-direction:column;background:#16130f;
  border:1px solid #5e4d31;border-radius:6px;box-shadow:0 12px 30px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,236,200,.06);
  font-family:Inter,system-ui,sans-serif;color:${BASE};overflow:hidden;font-variant-numeric:tabular-nums;pointer-events:none;user-select:none;text-align:left}
.dw-item-popover *{box-sizing:border-box}
.dw-item-popover svg{display:block;flex:none}
.dwip-head{display:flex;gap:10px;align-items:center;padding:11px 12px 10px;flex:none}
.dwip-icon{width:38px;height:38px;flex:none;border:1px solid #6b5a3e;border-radius:4px;background:#241e16;overflow:hidden}
.dwip-icon img{width:100%;height:100%;display:block;image-rendering:${ART_PIXEL}}
.dwip-titles{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.dwip-title{font-family:Spectral,Georgia,serif;font-size:16px;font-weight:600;line-height:1.2;color:${NEUTRAL}}
.dwip-sub{font-size:11.5px;line-height:1.35;color:${MUTED}}
.dwip-body{position:relative;flex:1 1 auto;min-height:0;overflow:hidden}
.dwip-fade{position:absolute;left:0;right:0;bottom:0;height:34px;background:linear-gradient(to bottom,rgba(22,19,15,0),#16130f);display:none}
.dwip-sec{border-top:1px solid #332b20;padding:9px 12px 10px;display:flex;flex-direction:column;gap:3px}
.dwip-skel{display:flex;flex-direction:column;gap:7px;padding:12px 12px 14px;border-top:1px solid #332b20}
.dwip-skel i{display:block;height:10px;border-radius:3px;background:#241e16}
.dwip-hero{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-top:1px solid #332b20}
.dwip-line{display:flex;align-items:center;flex-wrap:nowrap;white-space:nowrap;column-gap:6px}
.dwip-big{font-family:Spectral,Georgia,serif;font-size:23px;font-weight:600;line-height:1.1}
.dwip-group{display:flex;align-items:center;gap:1px}
.dwip-side{display:flex;flex-direction:column;gap:1px;align-items:flex-end;text-align:right;flex:none}
.dwip-sideline{display:flex;align-items:center;gap:3px;white-space:nowrap;font-size:13.5px;font-weight:600}
.dwip-kv{display:flex;justify-content:space-between;gap:10px;font-size:12.5px;line-height:18px}
.dwip-kv.sm{font-size:12px;line-height:17px}
.dwip-k{color:${MUTED}}
.dwip-v{font-weight:500;text-align:right;display:flex;align-items:center;gap:4px}
.dwip-h{font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:#a8946c}
.dwip-prot{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:14px;row-gap:2px}
.dwip-prow{display:flex;align-items:center;gap:5px;font-size:11.5px;line-height:18px;min-width:0}
.dwip-adj{flex:1;min-width:0}
.dwip-pv{font-weight:600;font-size:12px;display:flex;align-items:center;gap:2px}
.dwip-chips{display:flex;flex-wrap:wrap;gap:4px}
.dwip-chip{font-size:11px;line-height:16px;padding:1px 7px;border:1px solid #4d412e;border-radius:3px;background:#1f1a13;color:#e4c98f}
.dwip-text{font-size:11.5px;line-height:16px;color:#d6cbb6}
.dwip-bullet{display:flex;gap:6px;font-size:11.5px;line-height:16px;color:#d6cbb6}
.dwip-bullet b{color:#6b5a3e;flex:none;font-weight:400}
.dwip-spell{display:flex;align-items:center;gap:6px;font-size:12.5px;line-height:17px}
.dwip-spell-d{font-size:11px;line-height:15px;color:#9d927e;padding:0 0 3px 15px}
.dwip-mana{display:flex;flex-direction:column;gap:3px;padding-top:3px}
.dwip-bar{height:4px;border-radius:2px;background:#2e271d;overflow:hidden}
.dwip-bar i{display:block;height:4px;background:#5f8fd6}
.dwip-req{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:12px;line-height:17px}
.dwip-req-l{display:flex;align-items:center;gap:6px}
.dwip-req-m{width:11px;height:11px;flex:none;display:flex;align-items:center}
.dwip-req-k{color:#8f8471;font-size:11px}
.dwip-note{font-size:12px;line-height:16px;color:#e4c98f}
.dwip-desc{font-family:Spectral,Georgia,serif;font-style:italic;font-size:13px;line-height:17px;color:#b9ad97}
.dwip-desc.clamp{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.dwip-foot{display:flex;flex-direction:column;gap:2px;padding:8px 12px 9px;border-top:1px solid #332b20;background:#100e0b;flex:none}
.dwip-craft{font-size:11px;line-height:15px;color:${MUTED}}
.dwip-vb{display:flex;justify-content:space-between;font-size:11.5px;line-height:16px;color:#c9bea9}
.dwip-vb b{color:${BASE};font-weight:600}
.dwip-hint{font-size:10.5px;line-height:14px;color:#7f7563;padding-top:3px}
`;

// --- tiny DOM helpers -------------------------------------------------------------------------------------------------

type El = HTMLElement;
const mk = (doc: Document, tag: string, cls?: string, style?: string, text?: string): El => {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (style) e.setAttribute('style', style);
  if (text !== undefined) e.textContent = text;
  return e;
};
const add = (parent: El, ...kids: Array<El | null | undefined>): El => { for (const k of kids) if (k) parent.appendChild(k); return parent; };
/** A span holding one constant SVG string. */
const svg = (doc: Document, markup: string, cls?: string): El => { const s = mk(doc, 'span', cls, 'display:inline-flex'); s.innerHTML = markup; return s; };

const markColor = (mark: BuffMark, base: string): string => (mark === 'up' ? UP_COLOR : mark === 'down' ? DOWN_COLOR : base);
const markIcon = (doc: Document, mark: BuffMark, size = 9): El | null => (mark ? svg(doc, triangleSvg(mark, size)) : null);
const trimDot = (s: string): string => s.replace(/\.$/, '');

/** `Label: value` -> label and value, only when the value ends the line (a trailing period aside). */
function splitLabel(text: string, value: string | null): { label: string; value: string } | null {
  if (!value) return null;
  const i = text.lastIndexOf(value);
  if (i < 0) return null;
  const after = text.slice(i + value.length).trim();
  if (after !== '' && after !== '.') return null;
  const label = text.slice(0, i).replace(/[\s:]+$/, '');
  return label === '' ? null : { label, value };
}

function section(doc: Document, body: El, ...kids: Array<El | null>): El {
  const s = mk(doc, 'div', 'dwip-sec');
  add(s, ...kids);
  body.appendChild(s);
  return s;
}

// --- sections ---------------------------------------------------------------------------------------------------------

function header(doc: Document, title: string, sub: string | null, opts: PopoverViewOptions): El {
  const head = mk(doc, 'div', 'dwip-head');
  const icon = mk(doc, 'div', 'dwip-icon');
  if (opts.iconUrl) { const img = doc.createElement('img'); img.setAttribute('src', opts.iconUrl); img.setAttribute('alt', ''); icon.appendChild(img); }
  const titles = mk(doc, 'div', 'dwip-titles');
  add(titles, mk(doc, 'div', 'dwip-title', undefined, title), sub ? mk(doc, 'div', 'dwip-sub', undefined, sub) : null);
  return add(head, icon, titles);
}

function bigValue(doc: Document, text: string, color: string, mark: BuffMark): El {
  const g = mk(doc, 'span', 'dwip-group');
  add(g, mk(doc, 'span', 'dwip-big', `color:${markColor(mark, color)}`, text));
  if (mark) add(g, add(mk(doc, 'span', undefined, 'padding-left:3px;display:inline-flex'), svg(doc, triangleSvg(mark, 10))));
  return g;
}

function heroFor(doc: Document, h: Headline, model: PopoverModel): El | null {
  const row = (role: HeadlineRow['role']) => h.rows.find((r) => r.role === role) ?? null;
  const speedStat = model.keyStats.find((k) => k.kind === 'speed') ?? null;
  const elColor = h.element ? VALUE_COLOR[h.element] : NEUTRAL;
  const main = mk(doc, 'div', 'dwip-line');
  const lead = mk(doc, 'div', 'dwip-group');
  let label: string | null = null;
  let side: El | null = null;
  const sideLine = (iconMarkup: string | null, text: string, suffix: string | null, mark: BuffMark): El => {
    const l = mk(doc, 'div', 'dwip-sideline', `color:${markColor(mark, BASE)}`);
    if (iconMarkup) add(l, svg(doc, iconMarkup));
    l.appendChild(doc.createTextNode(text));
    if (mark) add(l, svg(doc, triangleSvg(mark, 9)));
    if (suffix) add(l, mk(doc, 'span', undefined, `font-size:11.5px;font-weight:400;color:${MUTED};padding-left:4px`, suffix));
    return l;
  };
  const elementIcon = (title: string | null): El | null =>
    h.element ? svg(doc, iconSvg(h.element as IconName, 18, title ?? undefined)) : null;

  if (h.kind === 'melee') {
    const dmg = row('damage');
    if (!dmg) return null;
    add(lead, elementIcon(dmg.extra), bigValue(doc, dmg.value, elColor, dmg.mark));
    if (!h.element && dmg.extra) label = dmg.extra;
    const sp = row('speed');
    if (sp) side = add(mk(doc, 'div', 'dwip-side'), sideLine(iconSvgSpeed(), sp.value, sp.extra ? `(${sp.extra})` : null, sp.mark));
  } else if (h.kind === 'launcher') {
    const mod = row('damageModifier'); const bonus = row('damageBonus'); const eb = row('elementalBonus');
    const bigRow = mod ?? bonus;
    if (!bigRow) return null;
    add(lead, elementIcon(eb?.extra ?? null), bigValue(doc, bigRow.value, elColor, bigRow.mark));
    const extras: El[] = [];
    if (eb) extras.push(mk(doc, 'span', undefined, `font-size:14px;font-weight:600;color:${markColor(eb.mark, elColor)}`, `(${eb.value})`));
    if (mod && bonus) extras.push(mk(doc, 'span', undefined, `font-size:14px;font-weight:600;color:${markColor(bonus.mark, '#d9cfbd')}`, `(${bonus.value})`));
    add(main, lead, ...extras);
    if (speedStat) side = add(mk(doc, 'div', 'dwip-side'), sideLine(iconSvgSpeed(), speedText(speedStat), null, speedStat.mark));
  } else if (h.kind === 'caster') {
    const mon = row('vsMonsters'); const pl = row('vsPlayers'); const el = row('casterElement');
    const bigRow = mon ?? pl;
    if (!bigRow) return null;
    add(lead, elementIcon(el?.value ?? null), bigValue(doc, bigRow.value, elColor, bigRow.mark));
    label = bigRow === mon ? LABELS.vsMonsters : LABELS.vsPlayers;
    if (mon && pl) {
      const s = sideLine(null, pl.value, null, pl.mark);
      side = add(mk(doc, 'div', 'dwip-side'), s, mk(doc, 'div', undefined, `font-size:11.5px;color:${MUTED}`, LABELS.vsPlayers));
    }
  } else if (h.kind === 'shield') {
    const base = row('baseShield'); const eff = row('effectiveShield');
    if (!base) return null;
    add(lead, svg(doc, shieldSvg(18)), bigValue(doc, base.value, NEUTRAL, base.mark));
    if (eff) side = add(mk(doc, 'div', 'dwip-side'), sideLine(null, eff.value, null, eff.mark), eff.label ? mk(doc, 'div', undefined, `font-size:11.5px;color:${MUTED}`, eff.label.text) : null);
  } else if (h.kind === 'armor') {
    const a = row('armorLevel');
    if (!a) return null;
    add(lead, svg(doc, shieldSvg(18)), bigValue(doc, a.value, NEUTRAL, a.mark));
  } else {
    const il = row('itemLevel');
    if (!il) return null;
    add(lead, mk(doc, 'span', undefined, `font-size:12px;color:${MUTED};padding-right:6px`, LABELS.itemLevel), bigValue(doc, il.extra ? `${il.value} / ${il.extra}` : il.value, NEUTRAL, il.mark));
  }
  if (h.kind !== 'launcher') add(main, lead);

  const left = mk(doc, 'div', undefined, 'display:flex;flex-direction:column;gap:2px;min-width:0');
  add(left, main, label ? mk(doc, 'div', undefined, `font-size:11.5px;color:${MUTED}`, label) : null);
  const hero = mk(doc, 'div', 'dwip-hero');
  return add(hero, left, side);
}
const iconSvgSpeed = (): string => stopwatchSvg(14);
const speedText = (k: TextRow): string => k.text.replace(/^Speed:\s*/, '').replace(/\.$/, '');

function statRow(doc: Document, k: TextRow): El {
  if (k.kind === 'speed') {
    const r = mk(doc, 'div', 'dwip-kv');
    const v = mk(doc, 'span', 'dwip-v', `color:${markColor(k.mark, BASE)}`);
    add(v, svg(doc, stopwatchSvg(13)), mk(doc, 'span', undefined, undefined, speedText(k)), markIcon(doc, k.mark));
    return add(r, v);
  }
  const sp = splitLabel(k.text, k.value);
  const r = mk(doc, 'div', 'dwip-kv');
  if (!sp) return add(r, mk(doc, 'span', undefined, `color:${markColor(k.mark, BASE)}`, trimDot(k.text)));
  const v = mk(doc, 'span', 'dwip-v', `color:${markColor(k.mark, BASE)}`);
  add(v, mk(doc, 'span', undefined, undefined, sp.value), markIcon(doc, k.mark));
  return add(r, mk(doc, 'span', 'dwip-k', undefined, sp.label), v);
}

function protRow(doc: Document, p: ProtectionRow): El {
  const r = mk(doc, 'div', 'dwip-prow');
  const adj = p.adjective ?? p.sentence ?? '';
  const a = mk(doc, 'span', 'dwip-adj', `color:${ADJ_COLOR[adj] ?? BASE}`, adj);
  const v = mk(doc, 'span', 'dwip-pv', `color:${markColor(p.mark, BASE)}`);
  add(v, mk(doc, 'span', undefined, undefined, p.value), markIcon(doc, p.mark));
  // The negative-modifier sentence is long: its row spans both columns and wraps (nothing can reveal truncated text).
  if (p.sentence) r.style.gridColumn = '1 / -1';
  return add(r, svg(doc, iconSvg(p.element, 13)), a, v);
}

function tagChip(doc: Document, t: TagRow): El {
  return mk(doc, 'span', 'dwip-chip', undefined, t.number ? `${t.text} ${t.number.text}` : t.text);
}

function spellRow(doc: Document, s: SpellNameRow, desc: string | null, expanded: boolean): El {
  const wrap = mk(doc, 'div', undefined, 'display:flex;flex-direction:column;gap:1px');
  const color = s.cantrip ? CANTRIP_COLOR : SPELL_COLOR;
  const line = mk(doc, 'div', 'dwip-spell', `color:${color};font-weight:${s.cantrip ? 600 : 400}`);
  add(line, s.cantrip ? svg(doc, diamondSvg(9)) : mk(doc, 'span', undefined, 'width:9px;flex:none'), mk(doc, 'span', undefined, undefined, s.name));
  add(wrap, line);
  if (expanded && desc) add(wrap, mk(doc, 'div', 'dwip-spell-d', undefined, desc));
  return wrap;
}

function reqRow(doc: Document, q: RequirementRow): El {
  const color = q.status ? (q.status.value === 'met' ? CHECK_COLOR : CROSS_COLOR) : BASE;
  const r = mk(doc, 'div', 'dwip-req');
  const mark = mk(doc, 'span', 'dwip-req-m');
  if (q.status) mark.innerHTML = q.status.value === 'met' ? checkSvg(11) : crossSvg(11);
  const l = mk(doc, 'span', 'dwip-req-l', `color:${color}`);
  add(l, mark, mk(doc, 'span', undefined, undefined, q.text.charAt(0).toUpperCase() + q.text.slice(1)));
  return add(r, l, q.verb ? mk(doc, 'span', 'dwip-req-k', undefined, q.verb) : null);
}

function manaBlock(doc: Document, mana: TextRow, cost: TextRow | null): El {
  const wrap = mk(doc, 'div', 'dwip-mana');
  add(wrap, mk(doc, 'div', undefined, `font-size:11.5px;color:${MUTED}`, trimDot(mana.text)));
  if (cost) add(wrap, mk(doc, 'div', undefined, 'font-size:11px;color:#8f8471', trimDot(cost.text)));
  const m = /(\d[\d,]*)\s*\/\s*(\d[\d,]*)/.exec(mana.text);
  if (m) {
    const cur = Number(m[1].replace(/,/g, '')); const max = Number(m[2].replace(/,/g, ''));
    if (max > 0) {
      const bar = mk(doc, 'div', 'dwip-bar');
      add(bar, mk(doc, 'i', undefined, `width:${Math.max(0, Math.min(100, Math.round((100 * cur) / max)))}%`));
      add(wrap, bar);
    }
  }
  return wrap;
}

// --- the card ---------------------------------------------------------------------------------------------------------

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const st = doc.createElement('style');
  st.id = STYLE_ID;
  st.textContent = CSS;
  (doc.head ?? doc.documentElement).appendChild(st);
}

function fill(el: El, doc: Document, model: PopoverModel | 'loading' | 'failed', opts: PopoverViewOptions): void {
  el.textContent = '';
  el.setAttribute('data-state', typeof model === 'string' ? model : 'ready');
  el.style.maxHeight = opts.maxHeight && opts.maxHeight > 0 ? `${opts.maxHeight}px` : '';

  if (typeof model === 'string') {
    el.appendChild(header(doc, opts.title ?? '', null, opts));
    if (model === 'loading') {
      const skel = mk(doc, 'div', 'dwip-skel');
      add(skel, mk(doc, 'div', undefined, `font-size:11.5px;color:${MUTED}`, LABELS.appraising));
      for (const w of ['70%', '52%', '61%']) add(skel, mk(doc, 'i', undefined, `width:${w}`));
      el.appendChild(skel);
    } else if (opts.hint) {
      // Failed: the header only (title, icon), plus the hint line.
      const f = mk(doc, 'div', 'dwip-foot');
      f.appendChild(mk(doc, 'div', 'dwip-hint', undefined, opts.hint));
      el.appendChild(f);
    }
    return;
  }

  const m = model;
  el.appendChild(header(doc, m.header.title.text, m.header.subline ? m.header.subline.text : null, opts));
  const body = mk(doc, 'div', 'dwip-body');
  el.appendChild(body);

  if (m.headline) { const hero = heroFor(doc, m.headline, m); if (hero) body.appendChild(hero); }

  const headlineSpeed = m.headline?.kind === 'launcher';
  const stats = m.keyStats.filter((k) => !(headlineSpeed && k.kind === 'speed'));
  if (stats.length) { const s = section(doc, body); stats.forEach((k) => s.appendChild(statRow(doc, k))); }

  if (m.protections.length) {
    const grid = mk(doc, 'div', 'dwip-prot');
    m.protections.forEach((p) => grid.appendChild(protRow(doc, p)));
    section(doc, body, mk(doc, 'div', 'dwip-h', undefined, LABELS.protection), grid);
  }

  if (m.tags.length) {
    const s = section(doc, body);
    const chips = m.tags.filter((t) => t.kind === 'tag');
    if (chips.length) { const c = mk(doc, 'div', 'dwip-chips'); chips.forEach((t) => c.appendChild(tagChip(doc, t))); s.appendChild(c); }
    m.tags.filter((t) => t.kind === 'sentence').forEach((t) => s.appendChild(mk(doc, 'div', 'dwip-text', `color:${markColor(t.mark, '#d6cbb6')}`, t.text)));
  }

  if (m.serverDetail.own.length) {
    const s = section(doc, body);
    m.serverDetail.own.forEach((r) => s.appendChild(mk(doc, 'div', 'dwip-text', `color:${markColor(r.mark, '#d6cbb6')}`, r.text)));
  }
  for (const b of m.serverDetail.blocks) {
    const s = section(doc, body, mk(doc, 'div', 'dwip-h', undefined, b.title));
    b.bullets.forEach((r) => s.appendChild(add(mk(doc, 'div', 'dwip-bullet'), mk(doc, 'b', undefined, undefined, String.fromCharCode(0x2022)), mk(doc, 'span', undefined, undefined, r.text))));
  }

  renderSpells(doc, body, m, opts.expanded);

  if (m.setRatings.length) {
    const s = section(doc, body);
    for (const r of m.setRatings) {
      const sp = r.kind === 'vitality' ? null : splitLabel(r.text, r.value);
      const row = mk(doc, 'div', 'dwip-kv sm');
      if (sp) add(row, mk(doc, 'span', 'dwip-k', undefined, sp.label), mk(doc, 'span', 'dwip-v', `color:${markColor(r.mark, '#8fd0a8')}`, sp.value));
      else add(row, mk(doc, 'span', undefined, `color:${markColor(r.mark, '#8fd0a8')}`, trimDot(r.text)));
      s.appendChild(row);
    }
  }

  if (m.requirements.length) {
    const s = section(doc, body, mk(doc, 'div', 'dwip-h', undefined, LABELS.requires));
    s.style.gap = '4px';
    m.requirements.forEach((q) => s.appendChild(reqRow(doc, q)));
  }

  if (m.notes.length) {
    const s = section(doc, body);
    s.style.gap = '4px';
    m.notes.forEach((n) => s.appendChild(mk(doc, 'div', 'dwip-note', `color:${markColor(n.mark, '#e4c98f')}`, n.text)));
  }

  if (m.description.length) {
    const s = section(doc, body);
    for (const d of m.description) {
      if (d.kind === 'description') s.appendChild(mk(doc, 'div', opts.expanded ? 'dwip-desc' : 'dwip-desc clamp', undefined, d.text));
      else s.appendChild(mk(doc, 'div', 'dwip-note', undefined, d.text));
    }
  }

  add(body, mk(doc, 'div', 'dwip-fade'));
  el.appendChild(footer(doc, m, opts));
}

function renderSpells(doc: Document, body: El, m: PopoverModel, expanded: boolean): void {
  const sp = m.spells;
  if (!sp.names.length && !sp.info.length) return;
  const info = (k: TextRow['kind']) => sp.info.find((r) => r.kind === k) ?? null;
  const craft = info('spellcraft'); const mana = info('mana'); const cost = info('manaCost'); const costNote = info('manaCostNote');
  const unknown = info('unknown') ?? null;
  const hasUnknown = unknown !== null || sp.names.some((n) => n.kind === 'unknown');

  const head = mk(doc, 'div', undefined, 'display:flex;justify-content:space-between;align-items:baseline');
  add(head, mk(doc, 'div', 'dwip-h', undefined, LABELS.spells), craft ? mk(doc, 'div', undefined, `font-size:11px;color:${MUTED}`, trimDot(craft.text)) : null);
  const s = section(doc, body, head);
  s.style.gap = '5px';

  // The model may carry "unknown" twice (a name row and an info row); the card shows it once.
  if (hasUnknown) s.appendChild(mk(doc, 'div', undefined, `font-size:12.5px;line-height:17px;color:${MUTED}`, unknown ? trimDot(unknown.text) : LABELS.spellsUnknown));

  const intrinsic = new Map<string, string>();
  for (const g of sp.groups) if (g.group === 'intrinsic') for (const e of g.entries) if (e.description) intrinsic.set(e.name, e.description);
  for (const n of sp.names) if (n.kind === 'spell') s.appendChild(spellRow(doc, n, intrinsic.get(n.name) ?? null, expanded));

  if (expanded) {
    for (const g of sp.groups) {
      if (g.group !== 'enchantment' || g.entries.length === 0) continue;
      if (g.header) s.appendChild(mk(doc, 'div', undefined, `font-size:11px;color:${MUTED};padding-top:3px`, g.header.text));
      for (const e of g.entries) s.appendChild(mk(doc, 'div', 'dwip-spell-d', 'padding-left:0', e.description ? `${e.name}: ${e.description}` : e.name));
    }
  }
  if (mana) s.appendChild(manaBlock(doc, mana, cost));
  if (costNote) s.appendChild(mk(doc, 'div', undefined, `font-size:11px;color:${MUTED}`, costNote.text));
}

function footer(doc: Document, m: PopoverModel, opts: PopoverViewOptions): El {
  const f = mk(doc, 'div', 'dwip-foot');
  const val = m.footer.find((r) => r.kind === 'value'); const bur = m.footer.find((r) => r.kind === 'burden');
  for (const r of m.footer) if (r.kind !== 'value' && r.kind !== 'burden') f.appendChild(mk(doc, 'div', 'dwip-craft', undefined, trimDot(r.text)));
  const cell = (r: TextRow | undefined): El => {
    const c = mk(doc, 'span');
    if (!r) return c;
    const sp = splitLabel(r.text, r.value);
    if (sp) { c.appendChild(doc.createTextNode(`${sp.label} `)); c.appendChild(mk(doc, 'b', undefined, undefined, sp.value)); } else c.textContent = r.text;
    return c;
  };
  if (val || bur) f.appendChild(add(mk(doc, 'div', 'dwip-vb'), cell(val), cell(bur)));
  if (opts.hint) f.appendChild(mk(doc, 'div', 'dwip-hint', undefined, opts.hint));
  return f;
}

/** Shows the fade under a clipped body and hides it when everything fits. Needs the card attached (layout). */
export function refreshItemPopoverFade(el: HTMLElement): void {
  const body = el.querySelector('.dwip-body') as HTMLElement | null;
  const fade = el.querySelector('.dwip-fade') as HTMLElement | null;
  if (!body || !fade) return;
  fade.style.display = body.scrollHeight > body.clientHeight + 1 ? 'block' : 'none';
}

/** Redraws a card made by `renderItemPopover` in place (keeps its position and class). */
export function updateItemPopover(el: HTMLElement, model: PopoverModel | 'loading' | 'failed', opts: PopoverViewOptions): void {
  const doc = el.ownerDocument;
  ensureStyle(doc);
  fill(el, doc, model, opts);
  if (el.isConnected) refreshItemPopoverFade(el);
}

/** Builds a detached card; the caller attaches it, positions it (`left`/`top`) and calls `refreshItemPopoverFade`. */
export function renderItemPopover(
  model: PopoverModel | 'loading' | 'failed',
  opts: PopoverViewOptions,
  doc: Document = document,
): HTMLElement {
  ensureStyle(doc);
  const el = doc.createElement('div');
  el.className = ROOT_CLASS;
  el.style.zIndex = zLayer(ZLayer.TOOLTIP);
  fill(el, doc, model, opts);
  return el;
}
