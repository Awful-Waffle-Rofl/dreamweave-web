/**
 * Web client telemetry, relay half: the zoomPct / entryIndex and graphics (preset, card time, slow prompt) first_minute
 * fields and the /relay/client-preworld route alias (the stage vhost sends only /relay and /relay/* to the relay).
 */
import { describe, it, expect } from 'vitest';
import { CARD_MS_MAX, GFX_PRESETS, sanitizeClientWorld, type ClientFirstMinuteEvent } from '../services/ws-tcp-bridge/src/clientWorld';
import { CARD_MS_MAX as PAGE_CARD_MS_MAX, WorldReporter, type WorldReporterSources } from '../packages/renderer/src/telemetry/WorldReporter';
import { GFX_PRESET_ORDER } from '../packages/renderer/src/dreamweave/gfx/contract';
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

  /** The body the page's light reporter posts for a minute that ends at once, given these sources. */
  function pageEvent(src: WorldReporterSources): Record<string, unknown> {
    const sent: string[] = [];
    const r = new WorldReporter({ endpoint: 'https://h/relay/client-preworld', build: 'b1', trace: 'abcdef0123456789', era: () => 'eor', server: () => null,
      now: () => 0, send: (_u, b) => { sent.push(b); }, allowed: () => true, light: true });
    r.setSources(src);
    r.enteredWorld();
    r.left('logout');
    return JSON.parse(sent[0]) as Record<string, unknown>;
  }

  it('the page and the relay agree on the preset set and the card bound', () => {
    expect([...GFX_PRESETS]).toEqual([...GFX_PRESET_ORDER]);
    expect(CARD_MS_MAX).toBe(PAGE_CARD_MS_MAX);
  });

  it('a light event keeps its preset, card time and prompt flag through the relay', () => {
    for (const p of GFX_PRESET_ORDER) {
      const body = pageEvent({ gfxChosen: () => p, gfxActive: () => p, cardMs: () => 33.3333, slowPromptShown: () => true });
      expect(fm(body)).toMatchObject({ gfxChosen: p, gfxActive: p, cardMs: 33.3, slowPromptShown: true });
    }
    for (const c of [0, 0.1, 14.7, 1999.9, 2000]) expect(fm(pageEvent({ cardMs: () => c })).cardMs).toBe(c);
    expect(fm(pageEvent({ slowPromptShown: () => false })).slowPromptShown).toBe(false);
  });

  it('nulls stay null', () => {
    const body = pageEvent({});
    expect(body).toMatchObject({ gfxChosen: null, gfxActive: null, cardMs: null, slowPromptShown: null });
    expect(fm(body)).toMatchObject({ gfxChosen: null, gfxActive: null, cardMs: null, slowPromptShown: null });
  });

  it('bad values read as null, and absent fields stay absent', () => {
    for (const bad of ['ultra', 'High', 1, true, {}]) expect(fm({ ...base, gfxChosen: bad, gfxActive: bad })).toMatchObject({ gfxChosen: null, gfxActive: null });
    for (const bad of [-0.1, 2000.1, 12.34, '12', true, {}]) expect(fm({ ...base, cardMs: bad }).cardMs).toBeNull();
    for (const bad of [1, 0, 'true', {}]) expect(fm({ ...base, slowPromptShown: bad }).slowPromptShown).toBeNull();
    for (const k of ['gfxChosen', 'gfxActive', 'cardMs', 'slowPromptShown']) {
      expect(sanitizeClientWorld(base)).not.toHaveProperty(k);
      expect(sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', gfxChosen: 'low', gfxActive: 'low', cardMs: 1, slowPromptShown: true })).not.toHaveProperty(k);
    }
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
