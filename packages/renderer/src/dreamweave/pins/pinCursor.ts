/**
 * DreamWeave world pins: the pin cursor. Web-client art: the dat UICURSOR table has no pin cursor (see CursorManager.ts),
 * so this is an SVG data URL in a CSS cursor value, hotspot at the pin's tip. Callers show it only over pinnable things,
 * only in DreamWeave, and only while the pin store is enabled.
 */

const PIN_SVG = '<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'22\' height=\'30\' viewBox=\'0 0 22 30\'>'
  + '<path d=\'M11 29 C11 29 2 17 2 11 A9 9 0 0 1 20 11 C20 17 11 29 11 29 Z\' fill=\'#f3d58e\' stroke=\'#3a2e1a\' stroke-width=\'2\'/>'
  + '<circle cx=\'11\' cy=\'11\' r=\'3.5\' fill=\'#3a2e1a\'/></svg>';

/** A CSS cursor value; the hotspot (11, 29) is the pin's tip. */
export const PIN_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(PIN_SVG)}") 11 29, pointer`;

const previous = new WeakMap<HTMLElement, string>();

/** Shows or restores the pin cursor on `el`. Turning it on twice keeps the first previous cursor. */
export function setPinCursor(el: HTMLElement, on: boolean): void {
  if (on) {
    if (!previous.has(el)) previous.set(el, el.style.cursor);
    el.style.cursor = PIN_CURSOR;
  } else if (previous.has(el)) {
    el.style.cursor = previous.get(el) ?? '';
    previous.delete(el);
  }
}

/**
 * The cursor of a pannable map canvas. While the map is zoomed in (a drag pans it) it shows the grab hand, and grabbing
 * during a drag; the pin cursor shows only when the map is not zoomed and `pin` is true. `base` is the cursor otherwise.
 * A click that is not a drag opens the popover in every state: this only picks the cursor.
 */
export function applyMapCursor(canvas: HTMLElement, o: { zoomed: boolean; dragging: boolean; pin: boolean; base: string }): void {
  setPinCursor(canvas, false);
  // Grabbing only where a drag pans (zoomed); an unzoomed drag moves nothing, so the pin cursor stays through it.
  canvas.style.cursor = o.zoomed ? (o.dragging ? 'grabbing' : 'grab') : o.base;
  if (o.pin && !o.zoomed) setPinCursor(canvas, true);
}
