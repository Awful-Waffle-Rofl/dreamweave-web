/**
 * Web client telemetry, relay half: the zoomPct / entryIndex first_minute fields and the
 * /relay/client-preworld route alias (the stage vhost sends only /relay and /relay/* to the relay).
 */
import { describe, it, expect } from 'vitest';
import { sanitizeClientWorld, type ClientFirstMinuteEvent } from '../services/ws-tcp-bridge/src/clientWorld';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';

const fm = (b: Record<string, unknown>): ClientFirstMinuteEvent => sanitizeClientWorld(b) as ClientFirstMinuteEvent;
const base = { outcome: 'first_minute', exit: 'still_in', eid: '0123456789ab' };

describe('web telemetry relay fields', () => {
  it('zoomPct and entryIndex', () => {
    expect(sanitizeClientWorld({ ...base, zoomPct: 110, entryIndex: 1 })).toMatchObject({ zoomPct: 110, entryIndex: 1 });
    expect(fm({ ...base, zoomPct: 25 }).zoomPct).toBe(25);
    expect(fm({ ...base, zoomPct: 500 }).zoomPct).toBe(500);
    for (const z of [24, 501, 110.5, '110', true, null]) expect(fm({ ...base, zoomPct: z }).zoomPct).toBeNull();
    for (const e of [0, -1, 1.5, '1', 100_001, true, null]) expect(fm({ ...base, entryIndex: e }).entryIndex).toBeNull();
    expect(fm({ ...base, entryIndex: 100_000 }).entryIndex).toBe(100_000);
    expect(sanitizeClientWorld(base)).not.toHaveProperty('zoomPct');
    expect(sanitizeClientWorld(base)).not.toHaveProperty('entryIndex');
    expect(sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', zoomPct: 110, entryIndex: 2 })).not.toHaveProperty('zoomPct');
    expect(sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', zoomPct: 110, entryIndex: 2 })).not.toHaveProperty('entryIndex');
  });

  it('/relay/client-preworld is the same route as /client-preworld', async () => {
    const logs: Array<[string, string, Record<string, unknown>]> = [];
    const c = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    c.wsPort = 0;
    const bridge = createBridgeServer(c, { log: (level, event, fields) => { logs.push([level, event, fields ?? {}]); } });
    const port = await bridge.listen();
    try {
      const url = (p: string) => `http://127.0.0.1:${port}${p}`;
      for (const [i, p] of ['/client-preworld', '/relay/client-preworld'].entries()) {
        // Distinct eids: the relay drops a repeated event id.
        const body = JSON.stringify({ ...base, eid: `0123456789a${i}`, zoomPct: 110, entryIndex: 3 });
        const before = logs.filter(l => l[1] === 'client_world').length;
        expect((await fetch(url(p), { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status).toBe(204);
        expect(logs.filter(l => l[1] === 'client_world').length).toBe(before + 1);
      }
      expect(logs.filter(l => l[1] === 'client_world')[1][2]).toMatchObject({ zoomPct: 110, entryIndex: 3 });
      expect((await fetch(url('/relay/client-preworld'))).status).toBe(405);
      expect((await fetch(url('/relay/client-preworldx'), { method: 'POST', body: '{}' })).status).toBe(405); // any non-GET on an unknown path is 405 (existing behaviour), never a logged event
      expect(logs.filter(l => l[1] === 'client_world').length).toBe(2);
    } finally { await bridge.shutdown(); }
  });
});
