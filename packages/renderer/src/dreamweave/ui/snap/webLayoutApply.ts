/**
 * DreamWeave: brings the windows GameUI has built to the size the layout wants on this screen. GameUI says what each
 * window is (its element, its limits, how it draws a size); the rules live here.
 */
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
