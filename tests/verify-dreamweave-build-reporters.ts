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
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { WorldReporter } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { AutomationReporter } from '../packages/renderer/src/telemetry/AutomationReporter.js';
import { PortalUseReporter } from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { ObjsendReporter } from '../packages/renderer/src/telemetry/ObjsendReporter.js';
import { MoveLimiterReporter } from '../packages/renderer/src/telemetry/MoveLimiterReporter.js';
import { RefusalReporter } from '../packages/renderer/src/telemetry/RefusalReporter.js';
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
  it('hands each reporter exactly what main() gave it, and installs every one', () => {
    const installs = [PreworldReporter, WorldReporter, AutomationReporter, PortalUseReporter, ObjsendReporter, MoveLimiterReporter, RefusalReporter]
      .map((C) => vi.spyOn(C.prototype as { install: (...a: unknown[]) => void }, 'install'));
    const meters = vi.spyOn(WorldReporter.prototype, 'setHandlerMeters');
    const battery = vi.spyOn(WorldReporter.prototype, 'readBattery');
    const s = {
      era: () => 'era-S', server: () => 'srv-S', screen: (() => 'scr-S') as never, chargenStep: (() => 'step-S') as never,
      loginRefusals: new LoginRefusalMemory(), errors: () => 41,
      netHandlerCost: new HandlerMeter(), streamHandlerCost: new HandlerMeter(), nav: { sentinel: 'nav' } as unknown as Navigator,
      portalSnapshot: (() => 'portal-S') as never, objsendEnabled: () => false, objsendSnapshot: (() => 'objsend-S') as never,
      heldGuids: () => [7], moveLimiterContext: (() => 'ml-S') as never, scrub: (t: string) => `scrubbed:${t}`,
    };
    const r = buildReporters(deps({ ...s, build: 'build-S', browserId: 'abcdef12' }));
    const opts = (k: keyof typeof r) => (r[k] as unknown as { opts: Record<string, unknown> }).opts;
    for (const k of Object.keys(r) as Array<keyof typeof r>) {
      expect(opts(k).era, `${k} era`).toBe(s.era);
      expect(opts(k).server, `${k} server`).toBe(s.server);
      expect(opts(k).build, `${k} build`).toBe('build-S');
    }
    expect(opts('preworldReporter')).toMatchObject({ screen: s.screen, chargenStep: s.chargenStep, loginRefusals: s.loginRefusals, browserId: 'abcdef12' });
    expect(opts('portalUseReporter').snapshot).toBe(s.portalSnapshot);
    expect(opts('objsendReporter')).toMatchObject({ snapshot: s.objsendSnapshot, enabled: s.objsendEnabled, heldGuids: s.heldGuids });
    expect(opts('moveLimiterReporter').context).toBe(s.moveLimiterContext);
    expect(opts('refusalReporter').scrub).toBe(s.scrub);
    expect((opts('refusalReporter').scrub as (t: string) => string)('x')).toBe('scrubbed:x');
    const src = (r.worldReporter as unknown as { src: { errors?: () => number } }).src;
    expect(src.errors?.()).toBe(41);
    expect(meters).toHaveBeenCalledWith(s.netHandlerCost, s.streamHandlerCost);
    expect(battery).toHaveBeenCalledWith(s.nav);
    for (const i of installs) expect(i).toHaveBeenCalledTimes(1);
  });
});
