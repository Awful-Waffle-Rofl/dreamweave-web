/**
 * DreamWeave UI window snapping: one drag's hook bookkeeping, shared by every window that moves.
 * Guarantees the controller's contract: a drag that called dragMove ends with exactly one of
 * drop (the window moved) or cancelDrag (anything else). GameUI and SquareRadar create one per
 * mousedown and route every end of the drag through it.
 */
import type { WindowSnapHooks } from './snapController.ts';
import { SNAPPABLE_WINDOW_IDS, type Rect } from './snapModel.ts';

export interface SnapDrag {
  /** A mousemove placed the window at `rect` (after the site's own clamp). */
  move(rect: Rect, altKey: boolean): void;
  /** mouseup. Returns the rect to apply when the window moved, else null (cancelDrag was called if a move was seen). */
  end(rect: Rect, altKey: boolean, moved: boolean): Rect | null;
  /** Any other end (blur, pointercancel, lost capture, window removed). No-op once ended. */
  cancel(): void;
  readonly finished: boolean;
}

export function isSnappableWindow(windowId: number): boolean {
  return SNAPPABLE_WINDOW_IDS.includes(windowId);
}

/** null when snapping is off or the window is not snappable: the caller then keeps its original code path. */
export function beginSnapDrag(hooks: WindowSnapHooks | null | undefined, windowId: number): SnapDrag | null {
  if (!hooks || !isSnappableWindow(windowId)) return null;
  let sawMove = false;
  let done = false;
  return {
    move(rect, altKey) {
      if (done) return;
      sawMove = true;
      hooks.dragMove(windowId, rect, altKey);
    },
    end(rect, altKey, moved) {
      if (done) return null;
      done = true;
      if (moved) return hooks.drop(windowId, rect, altKey);
      if (sawMove) hooks.cancelDrag(windowId);
      return null;
    },
    cancel() {
      if (done) return;
      done = true;
      if (sawMove) hooks.cancelDrag(windowId);
    },
    get finished() { return done; },
  };
}

/**
 * Listens for the ways a drag can die without a mouseup: the browser window losing focus, a pointer
 * cancel and a lost pointer capture. `onAbort` runs once; it must remove the site's own listeners and
 * put the window back where the drag started. Returns the detach function (call it on every end).
 */
export function watchDragAbort(doc: Document, onAbort: () => void): () => void {
  const win = doc.defaultView;
  const onBlur = (ev: Event): void => { if (ev.target === win) onAbort(); };
  const onCancel = (): void => onAbort();
  win?.addEventListener('blur', onBlur);
  doc.addEventListener('pointercancel', onCancel);
  doc.addEventListener('lostpointercapture', onCancel);
  return () => {
    win?.removeEventListener('blur', onBlur);
    doc.removeEventListener('pointercancel', onCancel);
    doc.removeEventListener('lostpointercapture', onCancel);
  };
}
