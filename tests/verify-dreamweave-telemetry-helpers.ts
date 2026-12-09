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
  it('zoomPctOf snaps with a RELATIVE tolerance at the big steps (a fixed window frame skews outer/inner by about 1.3%), and the T3 edge rows', () => {
    // A 1280 px window with a 16 px frame reads 1.0127 x the zoom: 3.0375 is 300, not 305; 5.0625 is 500, not null.
    const rows: Array<[number, number | null]> = [
      [2.0254, 200], [2.5316, 250], [3.0375, 300], [4.05, 400], [5.0625, 500], [5.01, 500],
      [0.26, 25], [0.67, 67], [0.668, 67],
      // the tolerance has an end: 1.5% of the step, then the 5% rounding takes over
      [3.06, 305], [5.1, null],
    ];
    for (const [e, want] of rows) expect(zoomPctOf(e), String(e)).toBe(want);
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
