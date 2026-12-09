/** DreamWeave web telemetry: the pure helpers (browser zoom percent, relay endpoint from the bridge URL). */
import { describe, expect, it } from 'vitest';
import { zoomPctOf } from '../packages/renderer/src/dreamweave/frontdoor/zoomCheck.js';
import { relayTelemetryEndpoint } from '../packages/renderer/src/dreamweave/telemetryEndpoint.js';
import { randomTrace } from '../packages/renderer/src/telemetry/PreworldReporter.js';

describe('telemetry helpers', () => {
  it('zoomPctOf', () => {
    const cases: Array<[number | null, number | null]> = [[1, 100], [1.004, 100], [1.1, 110], [0.333, 33], [0.9, 90], [1.12, 110], [1.37, 135], [5, 500], [0.25, 25], [0.2, null], [6, null], [null, null], [Number.NaN, null]];
    for (const [e, want] of cases) expect(zoomPctOf(e), String(e)).toBe(want);
  });
  it('relayTelemetryEndpoint keeps the bridge path', () => {
    expect(relayTelemetryEndpoint('wss://web-stage.acdreamweave.com/relay')).toBe('https://web-stage.acdreamweave.com/relay/client-preworld');
    expect(relayTelemetryEndpoint('wss://play.acdreamweave.com/relay/')).toBe('https://play.acdreamweave.com/relay/client-preworld');
    expect(relayTelemetryEndpoint('ws://localhost:9090')).toBe('http://localhost:9090/client-preworld');
    expect(relayTelemetryEndpoint('ws://127.0.0.1:9090/?x=1#y')).toBe('http://127.0.0.1:9090/client-preworld');
    for (const bad of ['https://h/relay', 'nonsense', '']) expect(relayTelemetryEndpoint(bad)).toBeNull();
  });
  it('randomTrace is exported and well formed', () => {
    expect(randomTrace()).toMatch(/^[a-z0-9]{8,32}$/);
  });
});
