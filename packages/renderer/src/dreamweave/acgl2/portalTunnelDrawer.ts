/**
 * Who draws the portal tunnel right now, as one cheap read, for work that is budgeted around it (the arrival ring's pump; the loading under the tunnel).
 * The worker overlay (tunnelOverlay.ts, `?portalworker=1`) registers itself here. Null: no tunnel up, or no overlay at all (the switch is off).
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
