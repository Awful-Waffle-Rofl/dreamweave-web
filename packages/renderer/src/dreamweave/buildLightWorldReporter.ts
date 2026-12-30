/**
 * TELEM.web-client-telemetry: the light world reporter the DreamWeave edition runs when config.json `"telemetry": true`
 * (dreamweave/diagnostics.ts `reporterMode()` is 'light'), and the two small pieces main.ts wires around it so light and
 * none cost the frame loop nothing. The full reporters stay behind `?diag=1` (dreamweave/buildReporters.ts).
 *
 * The light reporter sends only first_minute, to the relay (`<bridge path>/client-preworld`, telemetryEndpoint.ts), through
 * the real transport behind the world-only gate (`worldTelemetryAllowed`): the error and web-origin reports stay silent.
 */
import { WorldReporter } from '../telemetry/WorldReporter.js';
import { randomTrace } from '../telemetry/PreworldReporter.js';
import { telemetryTransport } from '../telemetry/TelemetryOutbox.js';
import { FramePhaseTimer } from '../telemetry/MainThreadCost.js';
import { worldTelemetryAllowed } from './edition.js';
import type { ReporterMode } from './diagnostics.js';
import { relayTelemetryEndpoint } from './telemetryEndpoint.js';
import { estimateZoom, zoomPctOf } from './frontdoor/zoomCheck.js';

/** What main() reads from the page; the same shape as the full builder's, minus everything the light reporter never reads. */
export interface LightReporterDeps {
  win: Window;
  doc: Document;
  canvas: HTMLCanvasElement;
  bridgeUrl: string;
  build: string;
  era: () => string;
  server: () => string | null;
  /** Tests: the reporter's clock. */
  now?: () => number;
}

/**
 * The light WorldReporter, installed. Reads dpr, canvas size, visibility and zoom, and nothing else of the page:
 * no handler meters and no battery query (main.ts keeps calling setGpu, setDevice and setSources; the reporter's allowlist
 * drops every source it does not read;
 * main.ts adds the graphics preset, the card time and the slow prompt flag). A bridge URL that is not ws(s) gives it no endpoint, so it sends nothing.
 */
export function buildLightWorldReporter(d: LightReporterDeps): WorldReporter {
  const { win, doc, canvas } = d;
  const reporter = new WorldReporter({
    endpoint: relayTelemetryEndpoint(d.bridgeUrl),
    build: d.build,
    trace: randomTrace(),
    era: d.era,
    server: d.server,
    light: true,
    allowed: worldTelemetryAllowed,
    send: (url, body) => (worldTelemetryAllowed() ? telemetryTransport(url, body) : undefined),
    now: d.now,
  });
  reporter.setSources({
    dpr: () => win.devicePixelRatio,
    canvas: () => ({ width: canvas.clientWidth, height: canvas.clientHeight }),
    hidden: () => doc.visibilityState === 'hidden',
    zoomPct: () => zoomPctOf(estimateZoom(win)),
  });
  reporter.install(win, doc, canvas);
  return reporter;
}

/**
 * main.ts's per-frame phase timer. Only the full reporter reads it, so only 'full' gets an enabled one: for light and none
 * every begin, mark and addRoutine call returns at once and no clock is read (FramePhaseTimer's `enabled`). `clock`: tests.
 */
export function framePhaseTimerFor(mode: ReporterMode, clock?: () => number): FramePhaseTimer {
  return new FramePhaseTimer(clock, mode === 'full');
}

/**
 * The reporter's drawStats source over three.js's `renderer.info.render`: one object, refreshed in place, so the per-frame
 * read allocates nothing. The reporter reads `calls` and `triangles` at once and keeps neither the object nor a reference.
 */
export function reusableDrawStats(read: () => { calls: number; triangles: number } | null | undefined): () => { calls: number; triangles: number } | null {
  const out = { calls: 0, triangles: 0 };
  return () => {
    const r = read();
    if (!r) return null;
    out.calls = r.calls;
    out.triangles = r.triangles;
    return out;
  };
}
