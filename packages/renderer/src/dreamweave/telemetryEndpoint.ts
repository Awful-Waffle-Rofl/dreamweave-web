/**
 * Where the web client posts its world telemetry. The upstream reporter drops the bridge path, which would send the
 * event to the web origin instead of the relay, so this keeps it: `<bridge path>/client-preworld` over http(s).
 */

/** Maps a bridge ws(s) URL to its http(s) telemetry endpoint, or null for anything that is not ws or wss. */
export function relayTelemetryEndpoint(bridgeUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(bridgeUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
  const scheme = u.protocol === 'ws:' ? 'http:' : 'https:';
  const path = u.pathname.replace(/\/+$/, '');
  return `${scheme}//${u.host}${path}/client-preworld`;
}
