/**
 * Who draws the portal tunnel right now, as one cheap read, for work that is budgeted around it (the arrival ring's pump; the loading under the tunnel).
 * The worker overlay (tunnelOverlay.ts; on by default in DreamWeave, off with `?portalworker=0` or config `"portalWorker": false`) registers itself here.
 * Null: no tunnel up, a tunnel no worker can take, or no overlay at all.
 */
export type TunnelDrawer = 'main' | 'worker' | null;

let source: (() => TunnelDrawer) | null = null;

/** Register the reader. Returns the removal, which leaves a later registration alone. */
export function setPortalTunnelDrawerSource(read: () => TunnelDrawer): () => void {
  source = read;
  return () => { if (source === read) source = null; };
}

export function portalTunnelDrawer(): TunnelDrawer {
  return source === null ? null : source();
}
