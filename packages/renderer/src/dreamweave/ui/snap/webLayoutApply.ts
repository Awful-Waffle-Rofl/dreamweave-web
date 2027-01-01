/**
 * DreamWeave: brings the windows GameUI has built to the size the layout wants on this screen. GameUI says what each
 * window is (its element, its limits, how it draws a size); the rules live here.
 */
import { clampWindowPosition } from '../../../ui/FloatyWindowModel.ts';

export interface LayoutSize { w: number; h: number }

export interface LayoutWindow {
  id: number;
  el: HTMLElement;
  /** Resizable windows only. */
  size?: {
    /** The size drawn with nothing stored. */
    def: LayoutSize;
    min: LayoutSize;
    max: LayoutSize;
    /** The stored size, already fitted to the screen; a missing side takes the default. */
    want(): { w?: number; h?: number };
    apply(w: number, h: number): void;
  };
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(v)));

/** Redraws the size of every window that is not already at it (shrinking, and growing back to the stored size). */
export function fitWindows(windows: readonly LayoutWindow[], skip: (id: number) => boolean): void {
  for (const win of windows) {
    const s = win.size;
    if (!s || skip(win.id)) continue;
    const want = s.want();
    const w = want.w === undefined ? s.def.w : clamp(want.w, s.min.w, s.max.w);
    const h = want.h === undefined ? s.def.h : clamp(want.h, s.min.h, s.max.h);
    const drawnW = parseInt(win.el.style.width, 10) || s.def.w;
    const drawnH = parseInt(win.el.style.height, 10) || s.def.h;
    if (w !== drawnW || h !== drawnH) s.apply(w, h);
  }
}

/**
 * Puts a window at its stored place, kept on the screen; with no stored place it takes `home`, the authored CSS
 * anchoring (a window with no `home` then stays where it is).
 */
export function placeAt(
  el: HTMLElement, at: { x?: number | null; y?: number | null }, screen: { w: number; h: number },
  home?: Partial<CSSStyleDeclaration>,
): void {
  if (typeof at.x === 'number' && typeof at.y === 'number') {
    const w = parseInt(el.style.width, 10) || el.offsetWidth || 0;
    const h = parseInt(el.style.height, 10) || el.offsetHeight || 0;
    const p = clampWindowPosition(at.x, at.y, w, h, screen.w, screen.h);
    Object.assign(el.style, { left: `${p.x}px`, top: `${p.y}px`, right: '', bottom: '', marginLeft: '' });
    return;
  }
  if (home) Object.assign(el.style, { left: '', top: '', right: '', bottom: '', marginLeft: '', ...home });
}
