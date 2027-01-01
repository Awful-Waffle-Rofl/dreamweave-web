/**
 * DreamWeave UI window snapping: the title-bar drag of a standalone DOM panel (the Quests window, the Quest List).
 * GameUI's own floaty windows have their drag inside GameUI; these panels live on the page body, so they bring the same
 * contract here: a drag that reaches the snap hooks ends with exactly one of drop or cancelDrag (snapDrag.ts).
 * Positions are page px, which equal the HUD's design px whenever the viewport meets the 800x600 minimum. A panel that sits
 * inside the HUD layer, which is scaled down below that, passes `scale` and everything here is then in its design px.
 */
import { clampWindowPosition } from '../../../ui/FloatyWindowModel.js';
import type { WindowSnapHooks } from './snapController.js';
import { beginSnapDrag, watchDragAbort } from './snapDrag.js';
import type { DragHold } from './dragHold.js';

export interface SnapPanelDragOpts {
  doc: Document;
  /** The element the press starts on (the title bar). */
  handle: HTMLElement;
  root(): HTMLElement | null;
  windowId: number;
  /** Page px per px of the panel's own layer, read once at each press; without it, 1. */
  scale?(): { x: number; y: number };
  /** The snap hooks, or null while snapping is off (the drag then just moves and clamps). */
  hooks(): WindowSnapHooks | null;
  /** True for a press that must not start a drag (the close and fold buttons). */
  ignore(target: HTMLElement): boolean;
  /** The drag ended with the window moved: persist its position. */
  moved(rect: { x: number; y: number; w: number; h: number }): void;
  /** The drag begins: layout settles wait for it (dragHold.ts). Null where nothing is held. */
  hold?(element: () => Element | null, abort: () => void): DragHold | null;
}

/** Puts the panel at `x`,`y` with left/top only (drops the right/bottom anchors and the centring margin a default placement may use). */
export function placePanel(root: HTMLElement, x: number, y: number): void {
  root.style.right = '';
  root.style.bottom = '';
  root.style.marginLeft = '0';
  root.style.left = `${Math.round(x)}px`;
  root.style.top = `${Math.round(y)}px`;
}

export function wireSnapPanelDrag(o: SnapPanelDragOpts): void {
  o.handle.addEventListener('mousedown', (ev) => {
    const root = o.root();
    const w = o.doc.defaultView;
    if (!root || !w || o.ignore(ev.target as HTMLElement)) return;
    const k = o.scale?.() ?? { x: 1, y: 1 };
    const b = root.getBoundingClientRect();
    const r = { left: b.left / k.x, top: b.top / k.y, width: b.width / k.x, height: b.height / k.y };
    const offX = ev.clientX / k.x - r.left;
    const offY = ev.clientY / k.y - r.top;
    const start = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    const before = { left: root.style.left, top: root.style.top, right: root.style.right, bottom: root.style.bottom, marginLeft: root.style.marginLeft };
    const snap = beginSnapDrag(o.hooks(), o.windowId);
    let at = { x: start.x, y: start.y };
    const move = (m: MouseEvent): void => {
      const c = clampWindowPosition(m.clientX / k.x - offX, m.clientY / k.y - offY, start.w, start.h, w.innerWidth / k.x, w.innerHeight / k.y);
      at = c;
      placePanel(root, c.x, c.y);
      snap?.move({ x: c.x, y: c.y, w: start.w, h: start.h }, m.altKey);
    };
    const finish = (): void => {
      w.removeEventListener('mousemove', move);
      w.removeEventListener('mouseup', up);
      stopWatching?.();
    };
    // Blur or pointer cancel: no drop, the window goes back to where the press found it.
    const abort = (): void => {
      finish();
      snap?.cancel();
      Object.assign(root.style, before);
    };
    const hold = o.hold?.(() => root, abort) ?? null;
    // With a hold, the hold watches for the abort.
    const stopWatching = !hold && snap ? watchDragAbort(o.doc, () => abort()) : null;
    const up = (ue: MouseEvent): void => {
      finish();
      if (snap && !root.isConnected) { snap.cancel(); hold?.end(); return; }
      const moved = at.x !== start.x || at.y !== start.y;
      const dropped = snap?.end({ x: at.x, y: at.y, w: start.w, h: start.h }, ue.altKey, moved);
      if (dropped) { placePanel(root, dropped.x, dropped.y); at = { x: dropped.x, y: dropped.y }; }
      if (moved) o.moved({ x: Math.round(at.x), y: Math.round(at.y), w: start.w, h: start.h });
      hold?.end();
    };
    w.addEventListener('mousemove', move);
    w.addEventListener('mouseup', up);
    ev.preventDefault();
  });
}
