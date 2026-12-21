/**
 * Chat link clicks: the hit rectangles each drawn chat line keeps, the ONE delegated
 * click + mousemove listener a chat log carries, and the settable hook a coordinate click goes to.
 * Coordinates only: a player's name is the text layer's /tell span (chatTextLayer.ts). DreamWeave only - the
 * host installs nothing in another edition.
 */
import { parseGoCoords, type GoCoords } from '@ac/shared';
import { linkRectAt, type ChatLink, type LinkRect } from './chatLinks.js';
import { textCanvasCssSize } from './vectorText/canvasCss.js';

/** What a coordinate click hands the plugged-in handler. `coords` is null when the text does not parse. */
export interface ChatCoordClick {
  /** The matched coordinate text, e.g. "12.3N, 45.6E". */
  value: string;
  /** The parsed position (GoArrow units: north and east positive), or null when `value` does not parse. */
  coords: GoCoords | null;
  modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
  /** The click's position in client (viewport) pixels: where the pointer was when the link was clicked. */
  clientX: number;
  clientY: number;
  /**
   * The clicked link's bounding box in client (viewport) pixels (`left`, `top`, `width`, `height`, as
   * getBoundingClientRect reports): anchor a popover next to the link with it. It is the segment of the link under
   * the pointer - a pair that wrapped over two lines gives the line that was clicked, not both - mapped back from
   * canvas pixels through the canvas's on-screen box, so it is right on a scaled HUD too. It is not clipped to the
   * log's visible area: a link partly scrolled out of view reports its full box.
   */
  rect: { left: number; top: number; width: number; height: number };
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

let coordCursor: (() => string | null) | null = null;

/**
 * What the cursor is over a coordinate link: a CSS cursor value, or a function read on every mouse move over a link (null from
 * it, or `null` here, means the default pointer). The map-pins feature plugs in the pin cursor while pins are on.
 */
export function setChatCoordCursor(css: string | (() => string | null) | null): void {
  coordCursor = typeof css === 'string' ? () => css : css;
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
    return v.filter((l): l is ChatLink => !!l && l.kind === 'coords'
      && Number.isInteger(l.start) && Number.isInteger(l.length) && typeof l.value === 'string');
  } catch { return []; }
}

/**
 * A client point as a canvas pixel. The HUD scales uniformly, so a canvas's on-screen box (`box`, from
 * getBoundingClientRect) can differ from its pixel size: scale by pixels per screen pixel. A zero-sized box
 * (no layout) maps 1:1.
 */
export function canvasPoint(
  box: { left: number; top: number; width: number; height: number }, canvasW: number, canvasH: number, clientX: number, clientY: number,
): { x: number; y: number } {
  const sx = box.width > 0 && canvasW > 0 ? canvasW / box.width : 1;
  const sy = box.height > 0 && canvasH > 0 ? canvasH / box.height : 1;
  return { x: (clientX - box.left) * sx, y: (clientY - box.top) * sy };
}

/**
 * The inverse of canvasPoint for a rectangle: a canvas-pixel rectangle as a client-pixel one, through the
 * canvas's on-screen box (a zero-sized box maps 1:1 from its origin).
 */
export function clientRect(
  box: { left: number; top: number; width: number; height: number }, canvasW: number, canvasH: number,
  r: { x: number; y: number; w: number; h: number },
): { left: number; top: number; width: number; height: number } {
  const sx = box.width > 0 && canvasW > 0 ? canvasW / box.width : 1;
  const sy = box.height > 0 && canvasH > 0 ? canvasH / box.height : 1;
  return { left: box.left + r.x / sx, top: box.top + r.y / sy, width: r.w / sx, height: r.h / sy };
}

/**
 * The canvas that carries link rectangles for `el`: `el` itself, or - when the run sits in the selectable text
 * layer's wrapper (div.dw-chat-run, chatTextLayer.ts) - the wrapper's canvas, since the pointer then lands on the
 * transparent text spans above it, not on the canvas.
 */
function linkCanvasOf(el: HTMLElement): HTMLCanvasElement | null {
  if (rectsByCanvas.has(el)) return el as HTMLCanvasElement;
  if (el.classList?.contains('dw-chat-run')) {
    const canvas = el.querySelector('canvas');
    if (canvas && rectsByCanvas.has(canvas)) return canvas;
  }
  return null;
}

/** The link under the pointer for `ev` inside `log`, with its hit rectangle in client pixels. */
function linkUnder(log: HTMLElement, ev: MouseEvent): { link: ChatLink; rect: ChatCoordClick['rect'] } | null {
  let el = ev.target as HTMLElement | null;
  while (el && el !== log) {
    const canvas = linkCanvasOf(el);
    if (canvas) {
      const box = canvas.getBoundingClientRect();
      const css = textCanvasCssSize(canvas);
      const p = canvasPoint(box, css.width, css.height, ev.clientX, ev.clientY);
      const hit = linkRectAt(rectsByCanvas.get(canvas)!, p.x, p.y);
      return hit ? { link: hit.link, rect: clientRect(box, css.width, css.height, hit) } : null;
    }
    el = el.parentElement;
  }
  return null;
}

/** The class a log carries while the pointer is over a link: the text layer's spans (cursor: text) then show the pointer too. */
export const CHAT_LINK_HOVER_CLASS = 'dw-chat-link-hover';

const installed = new WeakSet<HTMLElement>();

/**
 * One click, one mousemove, one mouseleave and one scroll listener on `log` (not per line): over a link the cursor is the pointer, and a
 * click on a link is stopped and goes to the settable coordinate hook. A click anywhere
 * else is untouched - text selection, focus and drags keep what they do today. Idempotent per element.
 */
export function installChatLinkListeners(log: HTMLElement): void {
  if (installed.has(log)) return;
  installed.add(log);
  let cursorSet = false;
  let appliedCursor = '';
  let savedCursor = '';
  // Re-evaluated on every mousemove over a link, so a cursor source that goes null (pins turned off) reverts on the next move.
  const setCursor = (on: boolean): void => {
    const want = on ? (coordCursor?.() ?? 'pointer') : '';
    if (on === cursorSet && (!on || want === appliedCursor)) return;
    if (on) {
      if (!cursorSet) savedCursor = log.style.cursor;
      log.style.cursor = want;
      appliedCursor = want;
    } else log.style.cursor = savedCursor;
    cursorSet = on;
    log.classList.toggle(CHAT_LINK_HOVER_CLASS, on);
  };
  log.addEventListener('mousemove', (ev) => setCursor(linkUnder(log, ev) !== null));
  log.addEventListener('mouseleave', () => setCursor(false));
  // The text moves under a still pointer when the log scrolls (wheel, scrollbar, a new line): no mousemove follows, so the cursor would go stale.
  log.addEventListener('scroll', () => setCursor(false));
  log.addEventListener('click', (ev) => {
    const hit = linkUnder(log, ev);
    if (!hit) return;
    // A click that ends a text selection drag keeps the selection (the text layer makes chat text selectable).
    const sel = log.ownerDocument.getSelection?.();
    if (sel && !sel.isCollapsed && sel.toString() !== '') return;
    ev.preventDefault();
    ev.stopPropagation();
    dispatchChatCoordClick({
      value: hit.link.value,
      coords: parseGoCoords(hit.link.value),
      modifiers: { shift: ev.shiftKey, ctrl: ev.ctrlKey, alt: ev.altKey, meta: ev.metaKey },
      clientX: ev.clientX,
      clientY: ev.clientY,
      rect: hit.rect,
    });
  });
}
