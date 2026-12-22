/**
 * DreamWeave fork, RynthLink: what the browser says about this site reaching a program on this PC (Local Network
 * Access). Chrome asks the player once; `prompt` is "not answered yet", also after the question was closed. Where no
 * name is known (Firefox, Safari, older Chrome) or the query fails the state is `unknown`, and nothing is logged.
 */
export type RynthPermissionState = 'granted' | 'prompt' | 'denied' | 'unknown';

export interface RynthPermission {
  readonly state: RynthPermissionState;
  /** Runs `fn` each time the state changes, the first answer included. */
  watch(fn: () => void): void;
}

interface StatusLike { state: string; onchange: (() => void) | null }
export interface PermissionsLike { query(descriptor: { name: string }): Promise<StatusLike> }

/** Chrome's name for this computer first; the older name covers the whole local network. */
export const PERMISSION_NAMES: readonly string[] = ['loopback-network', 'local-network-access'];

export function createRynthPermission(
  permissions: PermissionsLike | undefined = typeof navigator === 'undefined' ? undefined : (navigator.permissions as unknown as PermissionsLike | undefined),
): RynthPermission {
  let state: RynthPermissionState = 'unknown';
  /** Kept: a status nothing holds may be collected, and its changes with it. */
  let status: StatusLike | null = null;
  const listeners: Array<() => void> = [];

  const read = (): void => {
    const said = status?.state;
    const next: RynthPermissionState = said === 'granted' || said === 'prompt' || said === 'denied' ? said : 'unknown';
    if (next === state) return;
    state = next;
    for (const fn of listeners) {
      try { fn(); } catch { /* a listener's fault is its own */ }
    }
  };

  void (async () => {
    if (!permissions) return;
    for (const name of PERMISSION_NAMES) {
      try {
        status = await permissions.query({ name });
      } catch {
        continue; // a name this browser does not know
      }
      status.onchange = read;
      read();
      return;
    }
  })();

  return {
    get state() { return state; },
    watch: (fn) => { listeners.push(fn); },
  };
}

let page: RynthPermission | null = null;

/** The page's one permission, asked about on first use. */
export function pagePermission(): RynthPermission {
  return (page ??= createRynthPermission());
}
