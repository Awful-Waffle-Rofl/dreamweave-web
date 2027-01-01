/**
 * DreamWeave: a layout settle puts stored sizes and docked places back, so it waits while the player holds a window drag
 * (move or resize). Every window drag and resize handler takes one hold at its press and ends it after its persist.
 * No hold outlives its drag: blur, pointer cancel and lost capture run the handler's abort and end it, a window that
 * has left the page stops counting at the next settle, and teardown aborts them all.
 */
import { watchDragAbort } from './snapDrag.js';

export interface DragHold {
  /**
   * The drag is over (call it after the persist). The last hold to end runs what is owed; a plain settle is left out when
   * the caller says its own follows. Idempotent.
   */
  end(settleFollows?: boolean): void;
}

export interface DragHolds {
  /** `element` is the window being dragged; `abort` detaches the handler's listeners and undoes the drag. */
  begin(doc: Document, element: () => Element | null, abort: () => void): DragHold;
  /** True while a drag is held, and then a settle (`screen`: a browser resize's relayout) is owed: act only on false. */
  defer(screen?: boolean): boolean;
  /** Teardown: every held drag is aborted and no settle is owed. */
  reset(): void;
}

interface Held { element: () => Element | null; abort: () => void; stop: () => void }

export function createDragHolds(settle: (screen: boolean) => void): DragHolds {
  const held = new Set<Held>();
  let owed = false;
  let screenOwed = false;
  // True during reset: the handlers' aborts ask for settles that are not wanted any more.
  let resetting = false;
  return {
    begin(doc, element, abort) {
      const h: Held = { element, abort, stop: () => {} };
      const end = (settleFollows = false): void => {
        h.stop();
        if (!held.delete(h) || held.size > 0) return;
        const screen = screenOwed;
        const run = screen || (owed && !settleFollows);
        owed = false;
        screenOwed = false;
        if (run) settle(screen);
      };
      // The abort runs while the hold is still taken, so what it asks to settle is part of the one settle at the end.
      h.stop = watchDragAbort(doc, () => { try { abort(); } finally { end(); } });
      held.add(h);
      return { end };
    },
    defer(screen = false) {
      if (resetting) return true;
      // A window taken off the page (closed, redrawn) stops counting. Its handler stays and ends as it always did.
      for (const h of [...held]) if (h.element()?.isConnected !== true) held.delete(h);
      if (held.size === 0) { const due = screenOwed; screenOwed = false; owed = false; if (due && !screen) settle(true); return false; }
      owed = true;
      screenOwed ||= screen;
      return true;
    },
    reset() {
      resetting = true;
      try { for (const h of [...held]) { held.delete(h); h.stop(); h.abort(); } } finally { resetting = false; owed = false; screenOwed = false; }
    },
  };
}
