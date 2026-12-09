/**
 * The outbox send gate is a constructor parameter, so one outbox (the light
 * world reporter's) can send while telemetryAllowed() is false. The default
 * gate and defaultTelemetrySend stay exactly as they were.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TelemetryOutbox, defaultTelemetrySend, telemetryTransport } from '../packages/renderer/src/telemetry/TelemetryOutbox';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition';

afterEach(() => { resetEdition(); vi.unstubAllGlobals(); });

describe('telemetry outbox gate', () => {
  it('own gate sends while telemetryAllowed() is false; default gate and a closed gate drop', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const sent: string[] = [];
    const send = (_u: string, b: string) => { sent.push(b); };
    new TelemetryOutbox(send, () => 0, true, () => true).post('https://h/relay/client-preworld', '{"outcome":"first_minute"}');
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).eid).toMatch(/^[0-9a-f]{12}$/);
    new TelemetryOutbox(send, () => 0, true).post('https://h/x', '{"outcome":"first_minute"}');
    new TelemetryOutbox(send, () => 0, true, () => false).post('https://h/x', '{"outcome":"first_minute"}');
    expect(sent).toHaveLength(1);
  });

  it('defaultTelemetrySend stays gated; telemetryTransport is not', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', f);
    defaultTelemetrySend('https://h/x', '{}');
    expect(f).not.toHaveBeenCalled();
    telemetryTransport('https://h/x', '{}');
    expect(f).toHaveBeenCalledWith('https://h/x', expect.objectContaining({ method: 'POST', keepalive: true, mode: 'no-cors' }));
  });
});
