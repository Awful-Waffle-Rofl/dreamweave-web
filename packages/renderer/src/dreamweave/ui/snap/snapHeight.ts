/**
 * DreamWeave UI window snapping: how tall a panel that grows with its content may get. It stops above the windows it has to
 * keep clear and scrolls instead (the Quests window's tabs, Pins). Everything is in the px of the panel's own layer.
 */
import type { WindowSnapHooks } from './snapController.js';
import { maxWindowHeight } from './fitWindow.js';

/** A window a panel may have to keep clear; `id` is its WindowID. */
export interface HeightRect { id?: number; x: number; y: number; w: number; h: number }

export interface HeightCapOpts {
  root: HTMLElement;
  windowId: number;
  /** The panel's width. */
  w: number;
  /** The smallest height the cap goes to. */
  minH: number;
  /** The height of the screen. */
  screenH(): number;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  /** The snap hooks: which edge the layout holds, and which windows hang from this one. */
  snapHooks?(): Pick<WindowSnapHooks, 'heightAnchor' | 'followsChain'> | null;
  keepClear?(): ReadonlyArray<HeightRect>;
}

/** Those of `ids` that are on screen, as keepClear wants them. */
export function keepClearOf(rects: ReadonlyMap<number, HeightRect>, ids: readonly number[]): HeightRect[] {
  return ids.flatMap((id) => { const r = rects.get(id); return r ? [{ ...r, id }] : []; });
}

/**
 * `keepClearOf` for a panel in page px (a child of document.body): the HUD's rects are in its design px, scaled down on a
 * page smaller than 800x600. `scale` is page px per design px (hudDesignScale).
 */
export function keepClearOnPage(rects: ReadonlyMap<number, HeightRect>, ids: readonly number[], scale: { x: number; y: number }): HeightRect[] {
  return keepClearOf(rects, ids).map((r) => ({ ...r, x: r.x * scale.x, y: r.y * scale.y, w: r.w * scale.x, h: r.h * scale.y }));
}

/**
 * The height between `y` and the screen's bottom, or the top of a window the panel has to keep clear: none when one already
 * covers `y`. A window docked under the panel moves with it, so room for its height is left at the screen's bottom instead.
 */
function roomBelow(o: HeightCapOpts, x: number, y: number): number {
  const hooks = o.snapHooks?.();
  let floor = o.screenH();
  let under = 0;
  for (const r of o.keepClear?.() ?? []) {
    if (!(r.x < x + o.w && x < r.x + r.w && r.y + r.h > y)) continue;
    if (r.id !== undefined && hooks?.followsChain(r.id, o.windowId)) under += r.h;
    else floor = Math.min(floor, r.y);
  }
  return Math.min(floor, o.screenH() - under) - y;
}

/** Sets the panel's max-height. Never from its current height: a panel held by its bottom edge could not grow again. */
export function capHeight(o: HeightCapOpts): void {
  const anchor = o.snapHooks?.()?.heightAnchor(o.windowId) ?? null;
  let room: number;
  if (anchor && 'bottom' in anchor) room = anchor.bottom; // it grows upward, as far as the screen's top
  else {
    // The layout's own top edge, not the placed one: a panel pushed up by the screen's bottom has no room there.
    const spot = o.placeFor?.(o.w, o.minH);
    room = roomBelow(o, spot?.x ?? (parseInt(o.root.style.left, 10) || 0), anchor?.top ?? spot?.y ?? (parseInt(o.root.style.top, 10) || 0));
  }
  o.root.style.maxHeight = `${Math.max(o.minH, Math.min(room, maxWindowHeight(o.screenH())))}px`;
}
