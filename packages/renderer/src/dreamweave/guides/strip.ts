/**
 * Guides & news: the strip that grows out of the Help icon ("Your first town: starter quests", Watch, close). It sits to
 * the icon's right; when other icons of the row are there (Quests, say) it goes after the last of them, and when the
 * window is too narrow for that it goes under the row.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { CROSS_SVG, HELP_ICON_CLASS, HELP_JOINED_CLASS, PLAY_SVG, STRIP_ROOT_ID, ensureChromeStyle, gameButton, icon, keepKeyboard } from './chrome.js';
import { clipLength, type Clip } from './contract.js';

/** The Help icon in the HUD row (dreamweave/autoplay/AutoPlayHud.ts holds the row). */
const HELP_SELECTOR = `.${HELP_ICON_CLASS}`;
const ROW_SLOT = '.dwap-slot';
const GAP = 6;
const EDGE = 8;

export interface StripRect { left: number; top: number; right: number; bottom: number; width: number; height: number }

/** Where the strip goes, beside `help` with `others` (the row's other icons) on screen. Pure. */
export function placeStrip(help: StripRect, others: readonly StripRect[], width: number, viewportW: number): { left: number; top: number; joined: boolean } {
  let right = help.right;
  for (const o of others) {
    const sameRow = o.top < help.bottom && o.bottom > help.top;
    if (sameRow && o.width > 0 && o.right > help.right) right = Math.max(right, o.right);
  }
  const joined = right <= help.right + 0.5;
  // Joined: one pixel over the icon's edge, so the two borders read as one.
  const left = joined ? help.right - 1 : right + GAP;
  if (left + width <= viewportW - EDGE) return { left, top: help.top, joined };
  return { left: Math.max(EDGE, Math.min(help.left, viewportW - EDGE - width)), top: help.bottom + GAP, joined: false };
}

/** The Help icon's rect, or null when the row is not on screen. */
export function helpAnchor(doc: Document): { el: HTMLElement; rect: DOMRect } | null {
  const el = doc.querySelector<HTMLElement>(HELP_SELECTOR);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? { el, rect } : null;
}

export interface StripHandlers {
  onWatch(): void;
  onClose(): void;
  onHover(over: boolean): void;
}

export class GuideStrip {
  private root: HTMLElement | null = null;
  private hover = false;

  constructor(private readonly doc: Document, private readonly handlers: StripHandlers) {}

  get hovered(): boolean { return this.hover; }
  get isShown(): boolean { return this.root !== null; }

  show(clip: Clip): void {
    this.hide();
    const doc = this.doc;
    ensureChromeStyle(doc);
    const root = doc.createElement('div');
    root.id = STRIP_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.TUTORIAL);
    root.setAttribute('role', 'status');
    keepKeyboard(root);

    const lead = doc.createElement('span');
    lead.className = 'dwg-lead';
    const strong = doc.createElement('strong');
    strong.textContent = `${clip.lead}:`;
    lead.append(strong, ` ${clip.text}`);

    const watch = gameButton(doc, 'dwg-watch', () => this.handlers.onWatch());
    watch.append(icon(doc, PLAY_SVG(16)), `Watch, ${clipLength(clip.seconds)}`);
    const close = gameButton(doc, 'dwg-x', () => this.handlers.onClose());
    close.setAttribute('aria-label', 'Not now');
    close.innerHTML = CROSS_SVG;

    root.append(lead, watch, close);
    root.addEventListener('pointerenter', () => { this.hover = true; this.handlers.onHover(true); });
    root.addEventListener('pointerleave', () => { this.hover = false; this.handlers.onHover(false); });
    doc.body.appendChild(root);
    this.root = root;
    this.place();
  }

  /** Called while shown: the row's icons come and go (the Quests icon shows only while its window is closed). */
  place(): void {
    const root = this.root;
    const anchor = root ? helpAnchor(this.doc) : null;
    if (!root || !anchor) return;
    const others = Array.from(anchor.el.closest(ROW_SLOT)?.parentElement?.querySelectorAll<HTMLElement>(ROW_SLOT) ?? [])
      .map((s) => s.getBoundingClientRect());
    const viewportW = this.doc.defaultView?.innerWidth ?? 1024;
    root.style.maxWidth = `${viewportW - EDGE * 2}px`;
    const at = placeStrip(anchor.rect, others, root.offsetWidth, viewportW);
    root.style.left = `${Math.round(at.left)}px`;
    root.style.top = `${Math.round(at.top)}px`;
    root.style.height = `${Math.round(anchor.rect.height)}px`;
    root.dataset.joined = String(at.joined);
    anchor.el.classList.toggle(HELP_JOINED_CLASS, at.joined);
  }

  hide(): void {
    if (!this.root) return;
    this.root.remove();
    this.root = null;
    this.hover = false;
    this.doc.querySelector(HELP_SELECTOR)?.classList.remove(HELP_JOINED_CLASS);
  }
}
