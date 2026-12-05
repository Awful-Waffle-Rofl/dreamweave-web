/**
 * Chat link clicks (chat-tabs T5): the hit rectangles each drawn chat line keeps, the ONE delegated
 * click + mousemove listener a chat log carries, and the settable hook a coordinate click goes to.
 * No GameUI import: the host passes what a name click does. DreamWeave only - the host installs nothing in
 * another edition.
 */
import { parseGoCoords, type GoCoords } from '@ac/shared';
import { linkAt, type ChatLink, type LinkRect } from './chatLinks.js';

/** What a coordinate click hands the plugged-in handler. `coords` is null when the text does not parse. */
export interface ChatCoordClick {
  /** The matched coordinate text, e.g. "12.3N, 45.6E". */
  value: string;
  /** The parsed position (GoArrow units: north and east positive), or null when `value` does not parse. */
  coords: GoCoords | null;
  modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
}

let coordHandler: ((click: ChatCoordClick) => void) | null = null;

/**
 * Plug in what clicking a coordinate in chat does (the map-pins feature). `null` unplugs it. Until a handler
 * is set a coordinate click does nothing at all: the link still draws and shows the pointer cursor, and the
 * click is still swallowed (it is a link), but nothing runs.
 */
export function setChatCoordClickHandler(fn: ((click: ChatCoordClick) => void) | null): void {
  coordHandler = fn;
}

/** Route one coordinate click to the handler (no-op without one). A throwing handler does not break the click path. */
export function dispatchChatCoordClick(click: ChatCoordClick): void {
  if (!coordHandler) return;
  try { coordHandler(click); } catch (e) { console.warn('[chat-links] coordinate click handler threw:', e); }
}

/** The hit rectangles of each drawn link line's canvas, from the same layout pass that drew it. */
const rectsByCanvas = new WeakMap<HTMLElement, ReadonlyArray<LinkRect>>();

export function setChatLinkRects(canvas: HTMLElement, rects: ReadonlyArray<LinkRect> | null): void {
  if (rects && rects.length) rectsByCanvas.set(canvas, rects);
  else rectsByCanvas.delete(canvas);
}

export function chatLinkRects(canvas: HTMLElement): ReadonlyArray<LinkRect> | undefined {
  return rectsByCanvas.get(canvas);
}

/** A link line's links as stored on its canvas (`data-ac-links`); bad JSON reads as none. */
export function parseChatLinks(json: string | undefined): ChatLink[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v.filter((l): l is ChatLink => !!l && (l.kind === 'name' || l.kind === 'coords')
      && Number.isInteger(l.start) && Number.isInteger(l.length) && typeof l.value === 'string');
  } catch { return []; }
}

/** The link under the pointer for `ev` inside `log`, with the canvas it is on. */
function linkUnder(log: HTMLElement, ev: MouseEvent): ChatLink | null {
  let el = ev.target as HTMLElement | null;
  while (el && el !== log) {
    const rects = rectsByCanvas.get(el);
    if (rects) {
      const box = el.getBoundingClientRect();
      const canvas = el as HTMLCanvasElement;
      // The HUD scales uniformly, so a canvas's on-screen size can differ from its pixel size.
      const sx = box.width > 0 && canvas.width > 0 ? canvas.width / box.width : 1;
      const sy = box.height > 0 && canvas.height > 0 ? canvas.height / box.height : 1;
      return linkAt(rects, (ev.clientX - box.left) * sx, (ev.clientY - box.top) * sy);
    }
    el = el.parentElement;
  }
  return null;
}

const installed = new WeakSet<HTMLElement>();

/**
 * One click, one mousemove and one mouseleave listener on `log` (not per line): over a link the cursor is the pointer, and a
 * click on a link is stopped (a name goes to `onName`, a coordinate to the settable hook). A click anywhere
 * else is untouched - text selection, focus and drags keep what they do today. Idempotent per element.
 */
export function installChatLinkListeners(log: HTMLElement, onName: (name: string, log: HTMLElement) => void): void {
  if (installed.has(log)) return;
  installed.add(log);
  let cursorSet = false;
  let savedCursor = '';
  const setCursor = (on: boolean): void => {
    if (on === cursorSet) return;
    cursorSet = on;
    if (on) { savedCursor = log.style.cursor; log.style.cursor = 'pointer'; } else log.style.cursor = savedCursor;
  };
  log.addEventListener('mousemove', (ev) => setCursor(linkUnder(log, ev) !== null));
  log.addEventListener('mouseleave', () => setCursor(false));
  log.addEventListener('click', (ev) => {
    const link = linkUnder(log, ev);
    if (!link) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (link.kind === 'name') onName(link.value, log);
    else dispatchChatCoordClick({
      value: link.value,
      coords: parseGoCoords(link.value),
      modifiers: { shift: ev.shiftKey, ctrl: ev.ctrlKey, alt: ev.altKey, meta: ev.metaKey },
    });
  });
}
