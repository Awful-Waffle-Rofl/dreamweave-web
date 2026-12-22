/**
 * A press whose release is heard only by `click` (the combat bar's attack buttons): let go off the button, no click
 * follows and nothing ends the press. This reports that release.
 */

let drop: (() => void) | null = null;

/**
 * Watches for the next left-button release and calls `outside` when it is not on `button`. One watch at a time: a new
 * press, or the window losing focus, drops the last one.
 */
export function watchReleaseOutside(
  win: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>, button: { contains(node: Node | null): boolean }, outside: () => void,
): void {
  drop?.();
  const up = (e: Event): void => {
    if ((e as MouseEvent).button !== 0) return;
    stop();
    if (!button.contains(e.target as Node | null)) outside();
  };
  const stop = (): void => {
    win.removeEventListener('mouseup', up, true);
    win.removeEventListener('blur', stop);
    drop = null;
  };
  win.addEventListener('mouseup', up, true);
  win.addEventListener('blur', stop);
  drop = stop;
}
