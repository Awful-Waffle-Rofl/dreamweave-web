/**
 * Guides & news: the "?" Help icon (it replaces the "!" report icon) and its menu: "Right now" (offers not taken),
 * Guides & news, Ask on Discord, Show new-player tips again, Report an issue.
 *
 * Keyboard: nothing in the menu ever has focus. Up and Down move a highlight, Enter runs it, Escape closes; every other
 * key goes on to the game. A press outside closes it.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { HELP_ICON_CLASS, HELP_MENU_ROOT_ID, PLAY_SVG, ensureChromeStyle, gameButton, icon, keepKeyboard, sentence } from './chrome.js';
import { clipLength, type Clip } from './contract.js';

export const HELP_LABEL = 'Help';
export const HELP_COPY = {
  rightNow: 'Right now',
  guides: 'Guides & news',
  guidesSub: 'All videos and patch notes',
  discord: 'Ask on Discord',
  tipsAgain: 'Show new-player tips again',
  report: 'Report an issue',
} as const;

const line = (body: string): string =>
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const GUIDES_SVG = line('<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M10 9l5 3-5 3z"></path>');
const DISCORD_SVG = line('<path d="M4 5h16v11H9l-5 4z"></path>');
const TIPS_SVG = line('<path d="M4 12a8 8 0 1 0 2.5-5.8"></path><path d="M4 4v4h4"></path>');
const REPORT_SVG = line('<circle cx="12" cy="12" r="9"></circle><path d="M12 7.5v5"></path><path d="M12 16v.1"></path>');
/** The "?" in a circle, in the HUD icons' size. */
const HELP_SVG =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9.5"></circle><path d="M9.3 9.4a2.8 2.8 0 1 1 4 2.6c-.9.5-1.3 1-1.3 2"></path><path d="M12 17.2v.1"></path></svg>';

export function createHelpIcon(doc: Document, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = `dwap-icon ${HELP_ICON_CLASS}`;
  b.setAttribute('aria-label', HELP_LABEL);
  b.setAttribute('aria-haspopup', 'menu');
  b.setAttribute('aria-expanded', 'false');
  b.title = HELP_LABEL;
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = HELP_SVG;
  b.appendChild(art);
  // The movement keys must not stay on a focused button (the HUD's rule).
  b.addEventListener('click', () => { b.blur(); onClick(b); });
  return b;
}

export interface HelpMenuOpts {
  /** The Help icon the menu hangs from. */
  anchor: HTMLElement;
  rightNow: readonly Clip[];
  onWatch(clip: Clip): void;
  onGuides(): void;
  discordHref: string;
  openUrl(url: string): void;
  onTipsAgain(): void;
  onReport(): void;
  onClose?(): void;
}

export interface HelpMenu { close(): void }

export function openHelpMenu(doc: Document, o: HelpMenuOpts): HelpMenu {
  ensureChromeStyle(doc);
  const win = doc.defaultView;
  const root = doc.createElement('div');
  root.id = HELP_MENU_ROOT_ID;
  root.setAttribute('role', 'menu');
  root.setAttribute('aria-label', HELP_LABEL);
  root.style.zIndex = zLayer(ZLayer.TUTORIAL);
  keepKeyboard(root);
  // The wheel scrolls the menu itself; keepKeyboard only stops it going further.

  const items: HTMLButtonElement[] = [];
  let active = -1;
  const highlight = (i: number): void => {
    active = i;
    items.forEach((b, n) => b.classList.toggle('dwg-active', n === i));
  };

  const item = (iconMarkup: string, name: string, sub: string, length: string, run: () => void): HTMLButtonElement => {
    const b = gameButton(doc, 'dwg-item', () => { close(); run(); });
    b.setAttribute('role', 'menuitem');
    b.tabIndex = -1;
    const words = doc.createElement('span');
    words.className = 'dwg-words';
    const nameEl = doc.createElement('span');
    nameEl.className = 'dwg-name';
    nameEl.textContent = name;
    words.appendChild(nameEl);
    if (sub) {
      const subEl = doc.createElement('span');
      subEl.className = 'dwg-sub';
      subEl.textContent = sub;
      words.appendChild(subEl);
    }
    b.append(icon(doc, iconMarkup), words);
    if (length) {
      const len = doc.createElement('span');
      len.className = 'dwg-len';
      len.textContent = length;
      b.appendChild(len);
    }
    const at = items.push(b) - 1;
    b.addEventListener('pointerenter', () => highlight(at));
    return b;
  };

  if (o.rightNow.length) {
    const heading = doc.createElement('div');
    heading.className = 'dwg-heading';
    heading.textContent = HELP_COPY.rightNow;
    const list = doc.createElement('div');
    list.className = 'dwg-now';
    for (const c of o.rightNow) list.appendChild(item(PLAY_SVG(20), c.lead, sentence(c.text), clipLength(c.seconds), () => o.onWatch(c)));
    const sep = doc.createElement('div');
    sep.className = 'dwg-sep';
    sep.setAttribute('role', 'separator');
    root.append(heading, list, sep);
  }
  root.append(
    item(GUIDES_SVG, HELP_COPY.guides, HELP_COPY.guidesSub, '', () => o.onGuides()),
    item(DISCORD_SVG, HELP_COPY.discord, '', '', () => o.openUrl(o.discordHref)),
    item(TIPS_SVG, HELP_COPY.tipsAgain, '', '', () => o.onTipsAgain()),
    item(REPORT_SVG, HELP_COPY.report, '', '', () => o.onReport()),
  );

  // The pointer gone, nothing stays armed: Enter is the game's again.
  root.addEventListener('pointerleave', () => highlight(-1));

  const onKey = (e: Event): void => {
    const k = e as KeyboardEvent;
    if (isKeyboardField(e.target as Element | null) || k.ctrlKey || k.metaKey || k.altKey) return;
    const take = (): void => { e.preventDefault(); e.stopPropagation(); };
    if (k.key === 'Escape') { take(); close(); return; }
    if (k.key === 'ArrowDown') { take(); highlight((active + 1) % items.length); return; }
    if (k.key === 'ArrowUp') { take(); highlight(active <= 0 ? items.length - 1 : active - 1); return; }
    if (k.key === 'Enter') {
      // With nothing highlighted Enter is the game's (it opens chat): the menu just gets out of the way.
      if (active < 0) { close(); return; }
      take();
      items[active].click();
    }
  };
  const onOutside = (e: Event): void => {
    const node = e.target as Node | null;
    if (node && (root.contains(node) || o.anchor.contains(node))) return;
    close();
  };

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onOutside, true);
    root.remove();
    o.anchor.setAttribute('aria-expanded', 'false');
    o.onClose?.();
  }

  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onOutside, true);
  doc.body.appendChild(root);
  const r = o.anchor.getBoundingClientRect();
  const vw = win?.innerWidth ?? 1024;
  const vh = win?.innerHeight ?? 768;
  const top = r.bottom + 6;
  root.style.left = `${Math.round(Math.max(8, Math.min(r.left, vw - (root.offsetWidth || 316) - 8)))}px`;
  root.style.top = `${Math.round(top)}px`;
  root.style.maxHeight = `${Math.round(Math.max(160, vh - top - 8))}px`;
  o.anchor.setAttribute('aria-expanded', 'true');
  return { close };
}
