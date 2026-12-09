/**
 * The 3D canvas's box in client coordinates, measured on demand (initial size,
 * window resize, ResizeObserver) and read by per-frame code as plain fields.
 * A getBoundingClientRect inside a frame forces a synchronous layout whenever
 * the page was dirtied since the last read; the frame code reads this instead.
 * The object is updated in place, so a holder of the reference always sees the
 * latest box.
 */
export interface CanvasViewport {
  left: number; top: number; width: number; height: number;
  /** Re-measure the canvas now (a stable function: safe to pass as a listener). */
  refresh: () => void;
}

export function createCanvasViewport(
  element: () => { getBoundingClientRect(): { left: number; top: number; width: number; height: number } } | null,
  fallbackWidth: number,
  fallbackHeight: number,
): CanvasViewport {
  const vp: CanvasViewport = {
    left: 0, top: 0, width: fallbackWidth, height: fallbackHeight,
    refresh: () => {
      const el = element();
      if (!el) return;
      const r = el.getBoundingClientRect();
      vp.left = r.left; vp.top = r.top; vp.width = r.width; vp.height = r.height;
    },
  };
  return vp;
}

/**
 * Wires the cache to the page: one window `resize` listener that resizes the scene FIRST (the canvas gets its new CSS
 * size from renderer.setSize) and measures second, plus a ResizeObserver on the canvas as a backstop for a size change
 * with no window resize. Measures once now. Returns an uninstall function.
 */
export function installCanvasViewport(deps: {
  win: { addEventListener(t: 'resize', l: () => void): void; removeEventListener(t: 'resize', l: () => void): void };
  element: () => (Element & { getBoundingClientRect(): { left: number; top: number; width: number; height: number } }) | null;
  resizeScene: () => void;
  fallbackWidth: number;
  fallbackHeight: number;
  ResizeObserverCtor?: new (cb: () => void) => { observe(el: Element): void; disconnect(): void };
}): { viewport: CanvasViewport; uninstall: () => void } {
  const viewport = createCanvasViewport(deps.element, deps.fallbackWidth, deps.fallbackHeight);
  const onResize = (): void => { deps.resizeScene(); viewport.refresh(); };
  deps.win.addEventListener('resize', onResize);
  deps.resizeScene();
  viewport.refresh();
  const el = deps.element();
  const observer = el && deps.ResizeObserverCtor ? new deps.ResizeObserverCtor(viewport.refresh) : null;
  if (observer && el) observer.observe(el);
  return { viewport, uninstall: () => { deps.win.removeEventListener('resize', onResize); observer?.disconnect(); } };
}
