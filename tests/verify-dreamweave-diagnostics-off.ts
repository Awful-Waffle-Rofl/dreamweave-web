/**
 * DreamWeave fork: observability off in production (owner ruling 2026-12-03).
 *
 * - diagnosticsOn(): upstream always on; DreamWeave off unless the page URL has `?diag=1`.
 * - TelemetryOutbox.post: in DreamWeave nothing is stamped or sent; with diagnostics on each event is one
 *   `[dw-diag]` console line instead, through a real reporter too.
 * - The hook points main.ts calls with no reporter: the world session state behind the lost-graphics notice,
 *   the phase timer and the handler meters (no clock reads when off), and the network worker's diagnostics
 *   (per-message events leave them out; the 250 ms snapshot and lifecycle events keep them).
 * - Behaviour that only looks like instrumentation keeps its inputs with diagnostics off: dynamic resolution
 *   gets each frame's work through frameSignals, and the load scheduler sizes its budget from the frame interval.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventCarriesDiag, hostClientConnection, type NetCommand, type NetReply } from '@ac/network';
import { DIAG_LINE_PREFIX, diagnosticLine, diagnosticsFor, diagnosticsOn, diagParamOn, resetDiagnosticsParam, setDiagnosticLineSink } from '../packages/renderer/src/dreamweave/diagnostics.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { TelemetryOutbox } from '../packages/renderer/src/telemetry/TelemetryOutbox.js';
import { ErrorReporter } from '../packages/renderer/src/telemetry/ErrorReporter.js';
import { FramePhaseTimer, HandlerMeter, meteredDispatch } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { WorldSession } from '../packages/renderer/src/dreamweave/worldSession.js';
import { frameSignals } from '../packages/renderer/src/dreamweave/frameSignals.js';
import { DynamicResolution } from '../packages/renderer/src/scene/DynamicResolution.js';
import { LandblockLoadScheduler, DEFAULT_LANDBLOCK_BUDGET_MS, MAX_SLOW_BUDGET_MS } from '../packages/renderer/src/world/LandblockLoadScheduler.js';
import { NetWorkerClient } from '../packages/renderer/src/network/NetWorkerClient.js';
import { withParams, withToolDiagnostics } from '../tools/lib/game-session.ts';

const dreamweave = () => setEdition({ edition: 'dreamweave', features: { automation: false } });
const webac = () => setEdition({ edition: 'webac', features: { automation: true } });

afterEach(() => {
  resetEdition();
  resetDiagnosticsParam('');
  setDiagnosticLineSink(null);
});

describe('diagnosticsOn', () => {
  it('reads ?diag=1 exactly', () => {
    expect(diagParamOn('?diag=1')).toBe(true);
    expect(diagParamOn('?ace&diag=1&x=2')).toBe(true);
    for (const s of ['', '?diag=0', '?diag=true', '?diag', '?diagnostics=1', null, undefined]) expect(diagParamOn(s)).toBe(false);
  });

  it('is off in the DreamWeave edition by default, on with ?diag=1', () => {
    dreamweave();
    resetDiagnosticsParam('');
    expect(diagnosticsOn()).toBe(false);
    resetDiagnosticsParam('?diag=0');
    expect(diagnosticsOn()).toBe(false);
    resetDiagnosticsParam('?diag=1');
    expect(diagnosticsOn()).toBe(true);
    expect(diagnosticsFor(true, '')).toBe(false);
    expect(diagnosticsFor(true, '?diag=1')).toBe(true);
  });

  it('is always on upstream, whatever the URL says (upstream behaviour unchanged)', () => {
    webac();
    for (const s of ['', '?diag=0', '?diag=1']) { resetDiagnosticsParam(s); expect(diagnosticsOn()).toBe(true); }
    expect(diagnosticsFor(false, '')).toBe(true);
    expect(diagnosticsFor(false, '?diag=0')).toBe(true);
  });
});

describe('TelemetryOutbox in the DreamWeave edition', () => {
  const URL_ = 'https://relay.example/client-preworld';
  const BODY = JSON.stringify({ outcome: 'boot_slow', ms: 9000 });

  it('sends nothing and prints nothing with diagnostics off', () => {
    dreamweave();
    const lines: string[] = [];
    setDiagnosticLineSink((l) => lines.push(l));
    const send = vi.fn(() => Promise.reject(new Error('down')));
    const box = new TelemetryOutbox(send, () => 0, true);
    box.post(URL_, BODY);
    box.retry(true);
    expect(send).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(box.pending).toBe(0);
  });

  it('prints each event as one [dw-diag] line with ?diag=1, unstamped, and still sends nothing', () => {
    dreamweave();
    resetDiagnosticsParam('?diag=1');
    const lines: string[] = [];
    setDiagnosticLineSink((l) => lines.push(l));
    const send = vi.fn();
    const box = new TelemetryOutbox(send, () => 0, true);
    box.post(URL_, BODY);
    box.post(URL_, BODY);
    expect(send).not.toHaveBeenCalled();
    expect(lines).toEqual([`${DIAG_LINE_PREFIX} client-preworld ${BODY}`, `${DIAG_LINE_PREFIX} client-preworld ${BODY}`]);
  });

  it('upstream: posts with an event id, and prints nothing', () => {
    webac();
    resetDiagnosticsParam('?diag=1');
    const lines: string[] = [];
    setDiagnosticLineSink((l) => lines.push(l));
    const send = vi.fn();
    new TelemetryOutbox(send, () => 0, true).post(URL_, BODY);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ outcome: 'boot_slow', eid: expect.stringMatching(/^[0-9a-z]+$/) });
    expect(lines).toEqual([]);
  });

  it('a real reporter (ErrorReporter, which stays on) prints its report as a [dw-diag] line with ?diag=1', () => {
    dreamweave();
    resetDiagnosticsParam('?diag=1');
    const lines: string[] = [];
    setDiagnosticLineSink((l) => lines.push(l));
    const send = vi.fn();
    const r = new ErrorReporter({ endpoint: ErrorReporter.endpointFor('wss://relay.example/relay'), build: 'test', screen: () => 'world', send, userAgent: 'ua' });
    r.report('error', 'boom');
    expect(send).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith(`${DIAG_LINE_PREFIX} client-errors {`)).toBe(true);
    expect(JSON.parse(lines[0].slice(`${DIAG_LINE_PREFIX} client-errors `.length))).toMatchObject({ kind: 'error', message: 'boom', screen: 'world' });
    expect(r.reportCount).toBe(1);
  });

  it('a throwing sink never breaks the caller', () => {
    dreamweave();
    resetDiagnosticsParam('?diag=1');
    setDiagnosticLineSink(() => { throw new Error('console gone'); });
    expect(() => diagnosticLine('https://x/y', '{}')).not.toThrow();
  });
});

describe('hook points with no reporter', () => {
  it('WorldSession keeps inWorld without a reporter, and passes entries and exits on when there is one', () => {
    const none = new WorldSession(() => null);
    expect(none.inWorld).toBe(false);
    expect(() => none.enteredWorld(true)).not.toThrow();
    expect(none.inWorld).toBe(true);
    expect(() => none.left('disconnected', { endCause: 'local' })).not.toThrow();
    expect(none.inWorld).toBe(false);

    const calls: unknown[][] = [];
    const rep = { enteredWorld: (r?: boolean) => { calls.push(['enter', r]); }, left: (e: string, d?: unknown) => { calls.push(['left', e, d]); } };
    const ws = new WorldSession(() => rep as never);
    ws.enteredWorld(false);
    expect(ws.inWorld).toBe(true);
    ws.left('logout');
    expect(ws.inWorld).toBe(false);
    expect(calls).toEqual([['enter', false], ['left', 'logout', undefined]]);
  });

  it('a FramePhaseTimer that is off never reads the clock and keeps zero phases', () => {
    const clock = vi.fn(() => 5);
    const t = new FramePhaseTimer(clock, false);
    t.begin();
    t.mark(0);
    t.addRoutine([3, 4]);
    t.mark(1);
    expect(clock).not.toHaveBeenCalled();
    expect(t.frames).toBe(0);
    expect([...t.frameMs].every((v) => v === 0)).toBe(true);
    expect([...t.routineMs].every((v) => v === 0)).toBe(true);
    // On (upstream): it measures.
    let now = 0;
    const on = new FramePhaseTimer(() => now, true);
    on.begin();
    now = 7;
    on.mark(2);
    expect(on.frames).toBe(1);
    expect(on.frameMs[2]).toBe(7);
  });

  it('a HandlerMeter that is off runs the handler without timing it; meteredDispatch is the handler itself', () => {
    const clock = vi.fn(() => 1);
    const m = new HandlerMeter(clock);
    m.enabled = false;
    const op = vi.fn(() => 'op');
    expect(m.time(op, () => 42)).toBe(42);
    expect(clock).not.toHaveBeenCalled();
    expect(op).not.toHaveBeenCalled();
    expect(m.calls).toBe(0);
    const f = (_e: { type: string }) => {};
    expect(meteredDispatch(m, f)).toBe(f);
    m.enabled = true;
    const seen: string[] = [];
    const d = meteredDispatch(m, (e: { type: string }) => { seen.push(e.type); });
    expect(d).not.toBe(f);
    d({ type: 'connected' });
    expect(seen).toEqual(['connected']);
    expect(m.calls).toBe(1);
  });
});

describe('behaviour keeps its inputs with diagnostics off', () => {
  /** Frames every `dtMs` for `seconds`, each with `workMs` of CPU work, through frameSignals with no reporter. */
  function drive(dr: DynamicResolution, dtMs: number, workMs: number, seconds: number, world: Parameters<typeof frameSignals>[0]['world'] = null): void {
    const zeros = new Float64Array(20);
    for (let now = 0; now <= seconds * 1000; now += dtMs) {
      frameSignals({ world, dynamicResolution: dr, slowPrompt: null }, { now, workMs, worldShown: true, worldDrawn: true, phases: zeros, routineParts: zeros });
    }
  }

  it('dynamic resolution still gets each frame and its CPU work through frameSignals with no reporter', () => {
    dreamweave();
    expect(diagnosticsOn()).toBe(false);
    // GPU-bound slow frames (50 ms, 5 ms of CPU): pixels are the cost, so the first step is the ratio.
    const gpuSteps: Array<[number, number]> = [];
    const gpu = new DynamicResolution({ max: 2, min: 0.5, maxDistanceSteps: 2, onChange: (r, d) => { gpuSteps.push([r, d]); } });
    drive(gpu, 50, 5, 3);
    expect(gpuSteps.length).toBeGreaterThan(0);
    expect(gpuSteps[0][0]).toBeLessThan(2);
    expect(gpuSteps[0][1]).toBe(0);
    // The same frames with the CPU work explaining them: the pixel count is not the cost, so the first step is draw
    // distance. Only workMs differs, so the difference proves each frame's work reached the controller.
    const cpuSteps: Array<[number, number]> = [];
    const cpu = new DynamicResolution({ max: 2, min: 0.5, maxDistanceSteps: 2, onChange: (r, d) => { cpuSteps.push([r, d]); } });
    drive(cpu, 50, 48, 3);
    expect(cpuSteps.length).toBeGreaterThan(0);
    expect(cpuSteps[0]).toEqual([2, 1]);
  });

  it('the slow-machine prompt and the reporter (when there is one) get the same frame', () => {
    const prompt: Array<[number, boolean]> = [];
    const world: unknown[][] = [];
    frameSignals(
      { world: { frame: (...a: unknown[]) => { world.push(a); } }, dynamicResolution: undefined, slowPrompt: { frameAt: (n, e) => { prompt.push([n, e]); } } },
      { now: 100, workMs: 9, worldShown: true, worldDrawn: false, phases: [1], routineParts: [2] },
    );
    expect(prompt).toEqual([[100, false]]);
    expect(world).toEqual([[100, true, 9, [1], [2]]]);
  });

  it('the load scheduler sizes its budget from the frame interval with diagnostics off', () => {
    dreamweave();
    expect(diagnosticsOn()).toBe(false);
    let now = 0;
    const s = new LandblockLoadScheduler(() => [][Symbol.iterator](), { now: () => now });
    expect(s.frameBudgetMs).toBe(DEFAULT_LANDBLOCK_BUDGET_MS);
    for (let i = 0; i < 20; i++) { s.pump(10, 10); now += 300; }
    // 300 ms frames: the slow-frame share (8%), capped.
    expect(s.frameBudgetMs).toBeGreaterThan(DEFAULT_LANDBLOCK_BUDGET_MS);
    expect(s.frameBudgetMs).toBeLessThanOrEqual(MAX_SLOW_BUDGET_MS);
  });
});

describe('network worker diagnostics', () => {
  /** The worker host with a fake port; returns the replies and a way to send commands. */
  function host() {
    const replies: NetReply[] = [];
    const listeners: Array<(ev: { data: NetCommand }) => void> = [];
    const stop = hostClientConnection({ postMessage: (r) => replies.push(r), addEventListener: (_t, l) => { listeners.push(l); } });
    return { replies, send: (cmd: NetCommand) => { for (const l of listeners) l({ data: cmd }); }, stop };
  }
  /** A command the worker answers with a snapshot (no socket is open, so the connection itself does nothing). */
  const command = (h: ReturnType<typeof host>) => h.send({ t: 'setUrl', url: 'ws://127.0.0.1:1/y' });

  it('eventDiag false leaves diag off message traffic only; lifecycle events keep it; default keeps it everywhere', () => {
    for (const t of ['message', 'gameEvent', 'objectCreate', 'playerCreate', 'timeSync', 'dddDataMessage']) {
      expect(eventCarriesDiag(false, t)).toBe(false);
      expect(eventCarriesDiag(true, t)).toBe(true);
    }
    for (const t of ['connected', 'disconnected', 'error', 'serverTimeout', 'loginRetry', 'handover', 'characterList']) {
      expect(eventCarriesDiag(false, t)).toBe(true);
    }
  });

  it('upstream (no eventDiag): command snapshots carry diag', () => {
    const h = host();
    try {
      h.send({ t: 'init', url: 'ws://127.0.0.1:1/x' });
      command(h);
      const snaps = h.replies.filter((r) => r.t === 'snap');
      expect(snaps.length).toBeGreaterThan(0);
      expect(snaps.every((r) => r.snap.diag !== undefined)).toBe(true);
    } finally { h.stop(); }
  });

  it('eventDiag false: command snapshots leave diag out; the timer snapshot keeps it', () => {
    vi.useFakeTimers();
    const h = host();
    try {
      h.send({ t: 'init', url: 'ws://127.0.0.1:1/x', eventDiag: false });
      command(h);
      const cmdSnaps = h.replies.filter((r) => r.t === 'snap');
      expect(cmdSnaps.length).toBeGreaterThan(0);
      expect(cmdSnaps.every((r) => r.snap.diag === undefined)).toBe(true);
      h.replies.length = 0;
      vi.advanceTimersByTime(260);
      const timed = h.replies.filter((r) => r.t === 'snap');
      expect(timed.length).toBeGreaterThan(0);
      expect(timed.every((r) => r.snap.diag !== undefined)).toBe(true);
    } finally { h.stop(); vi.useRealTimers(); }
  });

  it('the page keeps the last diagnostics a snapshot carried, aged from when they were sampled', () => {
    const listeners: Array<(ev: MessageEvent<NetReply>) => void> = [];
    const posted: NetCommand[] = [];
    const c = new NetWorkerClient({ postMessage: (m) => { posted.push(m); }, addEventListener: (_t, l) => { listeners.push(l); } }, 'ws://x/', { eventDiag: false });
    expect(posted[0]).toMatchObject({ t: 'init', eventDiag: false });
    const deliver = (r: NetReply) => { for (const l of listeners) l({ data: r } as MessageEvent<NetReply>); };
    const link = { connected: true, secondsSinceLastPacket: 0 };
    const diag = { ...c.getDiagnostics(0), naks: 7 };
    deliver({ t: 'snap', snap: { connected: true, link, at: 1000, loss: 0, diag } });
    deliver({ t: 'event', event: { type: 'message', data: {} } as never, snap: { connected: true, link, at: 1100, loss: 0 } });
    const d = c.getDiagnostics(1300);
    expect(d.naks).toBe(7);
    expect(d.snapAgeMs).toBe(300);
    // Upstream's init has no eventDiag key at all.
    const up: NetCommand[] = [];
    new NetWorkerClient({ postMessage: (m) => { up.push(m); }, addEventListener: () => {} }, 'ws://x/');
    expect('eventDiag' in up[0]).toBe(false);
  });
});

describe('the tools ask for diagnostics', () => {
  it('adds diag=1 unless the URL or a --param already names diag', () => {
    const u = 'http://localhost:3215/?ace&account=a';
    expect(withParams(u, withToolDiagnostics(u, []))).toBe(`${u}&diag=1`);
    expect(withParams(u, withToolDiagnostics(u, [['arrivalslice', '1']]))).toBe(`${u}&diag=1&arrivalslice=1`);
    expect(withParams(u, withToolDiagnostics(u, [['diag', '0']]))).toBe(`${u}&diag=0`);
    const own = 'http://localhost:3215/?ace&diag=0&account=a';
    expect(withParams(own, withToolDiagnostics(own, []))).toBe(own);
  });
});
