// @vitest-environment happy-dom
/**
 * DreamWeave fork: dreamweave/buildReporters.ts builds the seven telemetry reporters main() used to build inline
 * (moved so main.ts builds them only with diagnostics on, dreamweave/diagnostics.ts). Built here on a real page with
 * real reporters: every one is made and installed, they share the pre-world reporter's trace, and the world session
 * wiring upstream had (move limiter and automation on start, refusal flush and automation on end) is in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReporters, type ReporterDeps } from '../packages/renderer/src/dreamweave/buildReporters.js';
import { HandlerMeter } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { LoginRefusalMemory } from '../packages/renderer/src/session/LoginRefusalMemory.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';

// The DreamWeave edition: the outboxes drop every event, so nothing here reaches the network.
beforeEach(() => setEdition({ edition: 'dreamweave', features: { automation: false } }));
afterEach(() => { vi.restoreAllMocks(); resetEdition(); });

function deps(over: Partial<ReporterDeps> = {}): ReporterDeps {
  return {
    win: window, doc: document, canvas: document.createElement('canvas'), nav: navigator,
    bridgeUrl: 'wss://relay.example/relay', build: 'test',
    era: () => 'eor', server: () => null, screen: () => 'boot', chargenStep: () => null,
    loginRefusals: new LoginRefusalMemory(), browserId: null, errors: () => 0,
    netHandlerCost: new HandlerMeter(), streamHandlerCost: new HandlerMeter(),
    portalSnapshot: () => null as never,
    objsendEnabled: () => true, objsendSnapshot: () => null as never, heldGuids: () => [],
    moveLimiterContext: () => ({ sources: [], fps: 0, routine: null, txPaced: null, paced: null, agent: null }),
    scrub: (t) => t,
    ...over,
  };
}

describe('buildReporters', () => {
  it('builds all seven, on the same page trace, without throwing', () => {
    const r = buildReporters(deps());
    for (const k of ['preworldReporter', 'worldReporter', 'automationReporter', 'portalUseReporter', 'objsendReporter', 'moveLimiterReporter', 'refusalReporter'] as const) {
      expect(r[k], k).toBeTruthy();
    }
    expect(r.preworldReporter.trace).toMatch(/^[0-9a-z]{8,32}$/);
    expect(r.preworldReporter.tagUrl('wss://relay.example/relay')).toBe(`wss://relay.example/relay?trace=${r.preworldReporter.trace}`);
    // Each other reporter carries that same page trace (its constructor options; private in TypeScript only).
    for (const k of ['worldReporter', 'automationReporter', 'portalUseReporter', 'objsendReporter', 'moveLimiterReporter', 'refusalReporter'] as const) {
      expect((r[k] as unknown as { opts: { trace?: string; endpoint?: string } }).opts, k).toMatchObject({ trace: r.preworldReporter.trace, endpoint: 'https://relay.example/client-preworld' });
    }
  });

  it('wires the world session to the move limiter, the refusal flush and the automation reporter, as upstream did', () => {
    const r = buildReporters(deps());
    const started = vi.spyOn(r.moveLimiterReporter, 'sessionStarted');
    const entered = vi.spyOn(r.automationReporter, 'enteredWorld');
    const flushed = vi.spyOn(r.refusalReporter, 'flush');
    const left = vi.spyOn(r.automationReporter, 'worldLeft');
    r.worldReporter.enteredWorld(false);
    expect(started).toHaveBeenCalledTimes(1);
    expect(entered).toHaveBeenCalledTimes(1);
    r.worldReporter.left('logout');
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(left).toHaveBeenCalledWith('logout');
  });
});
