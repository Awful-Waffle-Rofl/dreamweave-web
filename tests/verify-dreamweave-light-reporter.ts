// @vitest-environment happy-dom
/**
 * TELEM.web-client-telemetry (task 6): the DreamWeave light world reporter and the wiring main.ts uses to pick it.
 * Built on a real page with the real transport and the real gates. main.ts itself is never read as text: the
 * functions it calls (buildLightWorldReporter, framePhaseTimerFor, reusableDrawStats) are held here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition, worldTelemetryAllowed } from '../packages/renderer/src/dreamweave/edition.js';
import { reporterMode, resetDiagnosticsParam, setDiagnosticLineSink } from '../packages/renderer/src/dreamweave/diagnostics.js';
import { buildLightWorldReporter, framePhaseTimerFor, reusableDrawStats } from '../packages/renderer/src/dreamweave/buildLightWorldReporter.js';
import { buildReporters, type ReporterDeps } from '../packages/renderer/src/dreamweave/buildReporters.js';
import { ErrorReporter } from '../packages/renderer/src/telemetry/ErrorReporter.js';
import { TelemetryOutbox, defaultTelemetrySend } from '../packages/renderer/src/telemetry/TelemetryOutbox.js';
import { sendWebReport } from '../packages/renderer/src/telemetry/WebReport.js';
import { HandlerMeter, FramePhaseTimer, PHASE } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { LoginRefusalMemory } from '../packages/renderer/src/session/LoginRefusalMemory.js';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const STAGE = 'wss://web-stage.acdreamweave.com/relay';

const happyDom = () => ({ win: window, doc: document, canvas: document.createElement('canvas') });
const dreamweave = (telemetry: boolean | undefined) => setEdition(resolveRuntimeConfig({ edition: 'dreamweave', ...(telemetry === undefined ? {} : { telemetry }) }, '', false));

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 }))); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetEdition(); resetDiagnosticsParam(''); setDiagnosticLineSink(null); });

describe('light reporter on a real page', () => {
  it('light: one POST to the relay path through the real transport; ErrorReporter and web reports stay silent', () => {
    dreamweave(true); resetDiagnosticsParam('');
    expect(reporterMode()).toBe('light');
    const f = vi.mocked(fetch);
    let now = 0;
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null, now: () => now });
    r.enteredWorld();
    for (let i = 1; i < 3000; i++) { now = i * 20; r.frame(now, true, 4); }
    now = 60_000; r.tick();
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]![0]).toBe('https://web-stage.acdreamweave.com/relay/client-preworld');
    expect(JSON.parse(String((f.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ outcome: 'first_minute', entryIndex: 1, trace: expect.stringMatching(/^[0-9a-f]{16}$/) });
    // ErrorReporter (always built, default gate) and sendWebReport must not send: the world gate is not the all-reporter gate.
    const errors = new ErrorReporter({ endpoint: 'https://web-stage.acdreamweave.com/client-errors', build: 'b1', screen: () => 'world' });
    errors.report('error', 'boom');
    const box = new TelemetryOutbox(defaultTelemetrySend, () => Date.now(), true);
    expect(sendWebReport({ kind: 'world_list_failed' } as never, 'https://playwebac.com/', box)).toBe(false);
    expect(errors.reportCount).toBe(1);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('telemetry absent or false: reporterMode is none and the world send gate is shut', () => {
    // What this holds: the mode function and the gate. That main.ts then builds no reporter for 'none' is a branch in main.ts, not tested here.
    dreamweave(undefined); resetDiagnosticsParam('');
    expect(reporterMode()).toBe('none');
    expect(worldTelemetryAllowed()).toBe(false);
    dreamweave(false);
    expect(reporterMode()).toBe('none');
    expect(worldTelemetryAllowed()).toBe(false);
    dreamweave(true);
    expect(worldTelemetryAllowed()).toBe(true);
  });

  it('?diag=1 + telemetry: mode full; the full reporter prints a [dw-diag] line and fetch is never called', () => {
    dreamweave(true); resetDiagnosticsParam('?diag=1');
    expect(reporterMode()).toBe('full');
    const lines: string[] = []; setDiagnosticLineSink((l) => lines.push(l));
    const deps: ReporterDeps = {
      ...happyDom(), nav: navigator, bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null, screen: () => 'boot', chargenStep: () => null,
      loginRefusals: new LoginRefusalMemory(), browserId: null, errors: () => 0, netHandlerCost: new HandlerMeter(), streamHandlerCost: new HandlerMeter(),
      portalSnapshot: () => null as never, objsendEnabled: () => true, objsendSnapshot: () => null as never, heldGuids: () => [],
      moveLimiterContext: () => ({ sources: [], fps: 0, routine: null, txPaced: null, paced: null, agent: null }), scrub: (t) => t,
    };
    const { worldReporter } = buildReporters(deps);
    worldReporter.enteredWorld();
    worldReporter.left('closed_tab');
    expect(lines.some((l) => l.startsWith('[dw-diag] client-preworld ') && l.includes('"outcome":"first_minute"'))).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('upstream: reporterMode full whatever telemetry says', () => {
    for (const t of [true, false]) {
      setEdition({ edition: 'webac', features: { automation: true }, telemetry: t });
      for (const s of ['', '?diag=0', '?diag=1']) { resetDiagnosticsParam(s); expect(reporterMode()).toBe('full'); }
    }
  });

  it('setDevice and setGpu reach the light reporter: the event carries browser, os, cores and memGb', () => {
    dreamweave(true); resetDiagnosticsParam('');
    let now = 0;
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null, now: () => now });
    r.setGpu('discrete', 'ANGLE (NVIDIA GeForce RTX 3060)');
    r.setDevice({ userAgent: CHROME_UA, hardwareConcurrency: 8, deviceMemory: 8 } as Navigator & { deviceMemory?: number });
    r.enteredWorld();
    for (let i = 1; i < 3000; i++) { now = i * 20; r.frame(now, true, 4); }
    now = 60_000; r.tick();
    const ev = JSON.parse(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body));
    for (const k of ['browser', 'os', 'cores', 'memGb']) expect(ev, k).toHaveProperty(k);
    expect(ev).toMatchObject({ browser: 'chrome', os: 'windows', cores: 8, memGb: 8, gpu: 'discrete' });
  });

  it('setDevice(navigator) with nothing known still yields all four keys (null allowed)', () => {
    dreamweave(true); resetDiagnosticsParam('');
    let now = 0;
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null, now: () => now });
    r.setDevice({ userAgent: '' } as Navigator);
    r.enteredWorld(); now = 1000; r.left('closed_tab');
    const ev = JSON.parse(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body));
    for (const k of ['browser', 'os', 'cores', 'memGb']) expect(ev, k).toHaveProperty(k);
  });

  it('light mode never queries the battery (readBattery is a no-op on a light reporter)', () => {
    // Only the battery is observed here. The other costly sources are held by tests/verify-first-minute-light-mode.ts (spies on every source outside the allowlist, and the phase sums).
    
    dreamweave(true); resetDiagnosticsParam('');
    const getBattery = vi.fn(async () => ({}));
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null });
    r.readBattery({ getBattery } as never);
    expect(getBattery).not.toHaveBeenCalled();
  });

  it('a bridge URL that is not ws(s) builds a reporter that sends nothing', () => {
    dreamweave(true); resetDiagnosticsParam('');
    let now = 0;
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: 'https://not-a-bridge.example/relay', build: 'b1', era: () => 'eor', server: () => null, now: () => now });
    r.enteredWorld(); now = 1000; r.left('closed_tab');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('main.ts per-frame cost wiring', () => {
  it('framePhaseTimerFor: only the full mode reads the clock; light and none pay nothing per frame', () => {
    for (const mode of ['light', 'none'] as const) {
      const clock = vi.fn(() => 1);
      const t = framePhaseTimerFor(mode, clock);
      t.begin(); t.mark(PHASE.physics); t.mark(PHASE.render); t.addRoutine(new Float64Array([1, 2]));
      expect(t.enabled, mode).toBe(false);
      expect(clock, mode).not.toHaveBeenCalled();
      expect(t.frames, mode).toBe(0);
    }
    const clock = vi.fn(() => 5);
    const full = framePhaseTimerFor('full', clock);
    expect(full).toBeInstanceOf(FramePhaseTimer);
    full.begin(); full.mark(PHASE.physics);
    expect(full.enabled).toBe(true);
    expect(clock).toHaveBeenCalled();
  });

  it('reusableDrawStats allocates nothing per call: one object, refreshed, null while there is no renderer', () => {
    const info = { calls: 10, triangles: 100, lines: 3 };
    let live: typeof info | undefined = info;
    const read = reusableDrawStats(() => live);
    const a = read();
    expect(a).toEqual({ calls: 10, triangles: 100 });
    info.calls = 20; info.triangles = 200;
    const b = read();
    expect(b).toBe(a);
    expect(b).toEqual({ calls: 20, triangles: 200 });
    expect(Object.keys(b!)).toEqual(['calls', 'triangles']);
    live = undefined;
    expect(read()).toBeNull();
    live = info;
    expect(read()).toBe(a);
  });

  it('the light reporter reads drawCalls and triangles through a reused drawStats source', () => {
    dreamweave(true); resetDiagnosticsParam('');
    let now = 0;
    const r = buildLightWorldReporter({ ...happyDom(), bridgeUrl: STAGE, build: 'b1', era: () => 'eor', server: () => null, now: () => now });
    const info = { calls: 300, triangles: 60000 };
    r.setSources({ drawStats: reusableDrawStats(() => info) });
    r.enteredWorld();
    for (let i = 1; i < 3000; i++) { now = i * 20; r.frame(now, true, 4); }
    now = 60_000; r.tick();
    const ev = JSON.parse(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body));
    expect(ev).toMatchObject({ drawCalls: 300, triangles: 60000 });
  });
});
