/**
 * Item hover popover dwell machine: pure state, no DOM. The clock and the scheduler are injected, so the view layer
 * feeds it enter/leave events and gets show(cellKey) / hide() callbacks back.
 *
 * Host contract: call enter(cellKey) on EVERY pointer move that is over an item cell. enter is idempotent for the
 * cell already hovered, and it is what re-arms the machine after drag, blur or window-leave cleared it; move() carries
 * no key and cannot do that.
 *
 * - The dwell runs from ENTRY into a cell; moving inside the cell does not restart it.
 * - After a popover was shown, entering another item cell within INSTANT_SWAP_MS of leaving the last shows at once.
 * - Leaving item cells hides. Drag start, window blur and the mouse leaving the window hide too and forget the hovered
 *   cell, so the next enter(cellKey) over it (any pointer move) shows it again after the normal dwell.
 * - examineOpened() hides the current popover and keeps that cell hidden until left and re-entered (owner decision
 *   2026-12-06; the only event that latches). Hovering a DIFFERENT item while Examine is open still shows a popover after the normal dwell.
 */
export const INSTANT_SWAP_MS = 300;

export interface HoverMachineDeps {
  /** Milliseconds, monotonic (performance.now in the view, a fake in tests). */
  now: () => number;
  /** Run `fn` after `ms`; returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** Initial dwell in ms (settings keep it current through setDwell). */
  dwellMs: number;
  show: (cellKey: string) => void;
  hide: () => void;
}

export interface HoverMachine {
  enter(cellKey: string): void;
  /** Pointer moved inside the current cell: deliberately does not restart the dwell (the host also calls enter, see above). */
  move(): void;
  leave(): void;
  dragStart(): void;
  examineOpened(): void;
  windowBlur(): void;
  mouseLeftWindow(): void;
  setDwell(ms: number): void;
  /** The cell the pointer is over (null when none) and the cell whose popover is up (null when none). */
  state(): { hovered: string | null; shown: string | null };
}

export function createHoverMachine(deps: HoverMachineDeps): HoverMachine {
  let dwellMs = Number.isFinite(deps.dwellMs) ? Math.max(0, deps.dwellMs) : 250;
  let hovered: string | null = null;
  let shown: string | null = null;
  /** The cell kept hidden until it is left and re-entered (examine, drag, blur). */
  let suppressed: string | null = null;
  /** When the last shown popover went away by leaving its cell; null when no instant swap is owed. */
  let lastHiddenAt: number | null = null;
  let cancelTimer: (() => void) | null = null;
  let timerStartedAt = 0;

  const clearTimer = (): void => { cancelTimer?.(); cancelTimer = null; };

  const showNow = (cell: string): void => {
    clearTimer();
    shown = cell;
    lastHiddenAt = null;
    deps.show(cell);
  };

  const hideNow = (): void => {
    clearTimer();
    if (shown === null) return;
    shown = null;
    deps.hide();
  };

  const startTimer = (cell: string, remaining: number): void => {
    clearTimer();
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      if (hovered === cell && shown === null && suppressed !== cell) showNow(cell);
    }, remaining);
  };

  /** Hide because the pointer stays put but the popover must not return (drag, blur, examine). */
  const hideAndSuppress = (): void => {
    hideNow();
    clearTimer();
    suppressed = hovered;
    lastHiddenAt = null;
  };

  /** Hide and forget the hovered cell, owing no instant swap: the next enter over the same cell dwells afresh. */
  const forget = (): void => {
    hideNow();
    clearTimer();
    hovered = null;
    suppressed = null;
    lastHiddenAt = null;
  };

  return {
    enter(cell) {
      if (cell === hovered) return;
      // Entering a new cell is leaving the old one, even when the host sent no leave in between.
      if (shown !== null) { hideNow(); lastHiddenAt = deps.now(); }
      clearTimer();
      suppressed = null;
      hovered = cell;
      if (lastHiddenAt !== null && deps.now() - lastHiddenAt <= INSTANT_SWAP_MS) { showNow(cell); return; }
      lastHiddenAt = null;
      timerStartedAt = deps.now();
      startTimer(cell, dwellMs);
    },
    move() { /* dwell runs from entry; nothing to do */ },
    leave() {
      const hadPopover = shown !== null;
      hideNow();
      clearTimer();
      hovered = null;
      suppressed = null;
      lastHiddenAt = hadPopover ? deps.now() : lastHiddenAt;
    },
    dragStart: forget,
    windowBlur: forget,
    examineOpened: hideAndSuppress,
    mouseLeftWindow: forget,
    setDwell(ms) {
      if (!Number.isFinite(ms)) return; // keep the current dwell
      dwellMs = Math.max(0, ms);
      ms = dwellMs;
      // A pending dwell keeps its entry time: only the remainder changes.
      if (cancelTimer !== null && hovered !== null) {
        startTimer(hovered, Math.max(0, ms - (deps.now() - timerStartedAt)));
      }
    },
    state: () => ({ hovered, shown }),
  };
}
