/**
 * TELEM.web-client-telemetry - WorldReporter's light mode (the DreamWeave edition). It keeps the frame
 * histograms, device and GPU class, and adds zoomPct and entryIndex; it sends only first_minute, through
 * its own outbox gate. Everything with a per-frame or per-second cost stays off: programs, phases,
 * handler meters, the CPU probe, luma, longtasks, battery and the other sources. Zero overhead is the
 * point, so the spies below throw if a costly source is ever read.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  WorldReporter, LIGHT_FIRST_MINUTE_KEYS, LIGHT_SOURCES, type WorldEvent, type HandlerCostMeter,
} from '../packages/renderer/src/telemetry/WorldReporter';
import { FRAME_PHASES, ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const spy = () => vi.fn(() => { throw new Error('light mode read an expensive source'); });
const meter = (): HandlerCostMeter => ({ totalMs: 0, longestMs: 0, longestOp: null, reset: spy() });

function costlySources() {
  return {
    programsCreated: spy(), programKinds: spy(), rendererState: spy(), sceneObjects: spy(), serverObjects: spy(), fxState: spy(),
    uiCanvasHealth: spy(), requestLuma: spy(), indoorView: spy(), modal: spy(), moving: spy(), screen: spy(), unresolvedMisses: spy(),
    drainWaitMs: spy(), parallelCompile: spy(), errors: spy(),
  };
}

function lightRig(over: { zoomPct?: () => number | null; endpoint?: string | null } = {}) {
  const sent: string[] = [];
  const clock = { t: 0 };
  const probe = vi.fn(() => 1);
  const r = new WorldReporter({
    endpoint: over.endpoint === undefined ? 'https://h/relay/client-preworld' : over.endpoint, build: 'b1', trace: 'abcdef0123456789',
    era: () => 'eor', server: () => null, now: () => clock.t, send: (_u, b) => { sent.push(b); }, allowed: () => true, light: true, cpuProbe: probe,
  });
  const costly = costlySources();
  r.setSources({
    dpr: () => 1.5, canvas: () => ({ width: 1920, height: 1080 }), hidden: () => false, renderScale: () => 0.8, msaaOff: () => false,
    drawDistanceSteps: () => 1, drawStats: () => ({ calls: 400, triangles: 90000 }), landblock: () => 0xa9b3, zoomPct: over.zoomPct ?? (() => 110),
    ...costly,
  });
  r.setDevice({ userAgent: CHROME_UA, hardwareConcurrency: 8, deviceMemory: 8 });
  return { r, sent, clock, probe, costly };
}

const phases = () => new Float64Array(FRAME_PHASES.length).fill(1);

/** One minute of 20 ms frames, ticking every 50 frames, then the 60 s tick. */
function runMinute(g: ReturnType<typeof lightRig>) {
  for (let i = 1; i <= 2999; i++) { g.clock.t = i * 20; g.r.frame(g.clock.t, true, 5, phases()); if (i % 50 === 0) g.r.tick(); }
  g.clock.t = 60_000; g.r.tick();
}

describe('light mode first_minute', () => {
  it('light event = LIGHT_FIRST_MINUTE_KEYS + eid; expensive sources, meters, battery, CPU probe never touched', () => {
    const g = lightRig();
    const battery = vi.fn();
    g.r.setHandlerMeters(meter(), meter());
    g.r.readBattery({ getBattery: battery });
    g.r.setGpu('discrete', 'ANGLE (NVIDIA GeForce RTX 3060)');
    g.r.setDevice({ userAgent: CHROME_UA, hardwareConcurrency: 8, deviceMemory: 8 });
    g.r.enteredWorld();
    runMinute(g);
    expect(g.sent).toHaveLength(1);
    const ev = JSON.parse(g.sent[0]);
    expect(Object.keys(ev).sort()).toEqual([...LIGHT_FIRST_MINUTE_KEYS, 'eid'].sort());
    expect(ev).toMatchObject({
      outcome: 'first_minute', exit: 'still_in', frameMedianMs: 20, workMedianMs: 5, zoomPct: 110, entryIndex: 1, landblock: 'a9b3',
      dpr: 1.5, canvasW: 1900, canvasH: 1000, renderScalePct: 80, drawCalls: 400, drawDistanceSteps: 1, gpu: 'discrete', cores: 8, memGb: 8,
      browser: 'chrome', browserMajor: 126, os: 'windows',
    });
    for (const s of [...Object.values(g.costly), g.probe, battery]) expect(s).not.toHaveBeenCalled();
  });

  it('phases and routine parts fed to a light reporter are never summed (the guard at the phase loop, not only the source allowlist)', () => {
    // The spies above only prove the SOURCE allowlist. The frame phases arrive as an ARGUMENT, so only the guard in frame() keeps them out of the sums.
    const g = lightRig();
    g.r.enteredWorld();
    const routine = new Float64Array(ROUTINE_PHASES.length).fill(1);
    for (let i = 1; i <= 100; i++) { g.clock.t = i * 20; g.r.frame(g.clock.t, true, 5, phases(), routine); }
    const inner = g.r as unknown as { phaseSum: number[]; routinePartSum: number[]; phaseFrames: number; compileSum: number; compileSumAfterCover: number };
    expect(inner.phaseSum.length).toBe(FRAME_PHASES.length);
    expect(inner.phaseSum.every((v) => v === 0)).toBe(true);
    expect(inner.routinePartSum.every((v) => v === 0)).toBe(true);
    expect([inner.phaseFrames, inner.compileSum, inner.compileSumAfterCover]).toEqual([0, 0, 0]);
    // control: the same reporter class in full mode DOES sum them, so the zero above is the guard and not an unreachable field
    const sent: string[] = [];
    let t = 0;
    const full = new WorldReporter({ endpoint: 'https://h/relay/client-preworld', build: 'b1', trace: 'abcdef0123456789', era: () => 'eor', server: () => null, now: () => t, send: (_u, b) => { sent.push(b); }, allowed: () => true });
    full.enteredWorld();
    for (let i = 1; i <= 100; i++) { t = i * 20; full.frame(t, true, 5, phases(), routine); }
    const fi = full as unknown as { phaseSum: number[]; phaseFrames: number };
    expect(fi.phaseFrames).toBe(100);
    expect(fi.phaseSum.some((v) => v > 0)).toBe(true);
  });

  it('the key list is exactly the 47 the contract names, and LIGHT_SOURCES is the allowlist', () => {
    expect(LIGHT_FIRST_MINUTE_KEYS).toHaveLength(47);
    expect(new Set(LIGHT_FIRST_MINUTE_KEYS).size).toBe(47);
    expect([...LIGHT_SOURCES]).toEqual(['dpr', 'canvas', 'hidden', 'renderScale', 'msaaOff', 'drawDistanceSteps', 'drawStats', 'landblock', 'zoomPct', 'gfxChosen', 'gfxActive', 'cardMs', 'slowPromptShown']);
  });

  it('setDevice(null) and no GPU told: every key is still present (nulls and the unknown classes), so the shape never varies', () => {
    const g = lightRig();
    g.r.setDevice(null);
    g.r.enteredWorld();
    runMinute(g);
    const ev = JSON.parse(g.sent[0]);
    expect(Object.keys(ev).sort()).toEqual([...LIGHT_FIRST_MINUTE_KEYS, 'eid'].sort());
    expect(ev).toMatchObject({ browserMajor: null, cores: null, memGb: null, gpu: 'unknown', gpuName: null });
  });

  it('entryIndex counts 1, 2, 3 across entries; nothing is posted after the minute (no world_left)', () => {
    const g = lightRig();
    for (let n = 1; n <= 3; n++) {
      g.sent.length = 0;
      g.clock.t = 0;
      g.r.enteredWorld();
      runMinute(g);
      expect(g.sent).toHaveLength(1);
      expect(JSON.parse(g.sent[0]).entryIndex).toBe(n);
      g.sent.length = 0;
      g.r.left('logout');
      g.r.left('closed_tab');
      expect(g.sent).toHaveLength(0);
    }
  });

  it('a drop before the minute carries endCause and closeCode and no net', () => {
    const g = lightRig();
    g.r.enteredWorld();
    g.clock.t = 5000;
    g.r.left('disconnected', { endCause: 'socket_closed', closeCode: 1006, net: { lastRxAgoMs: 4000 } as never });
    expect(g.sent).toHaveLength(1);
    const ev = JSON.parse(g.sent[0]);
    expect(ev).toMatchObject({ outcome: 'first_minute', exit: 'disconnected', endCause: 'socket_closed', closeCode: 1006, leftAfterMs: 5000 });
    expect(ev).not.toHaveProperty('net');
    expect(Object.keys(ev).sort()).toEqual([...LIGHT_FIRST_MINUTE_KEYS, 'endCause', 'closeCode', 'eid'].sort());
  });

  it('a non-drop exit before the minute carries neither endCause nor closeCode', () => {
    const g = lightRig();
    g.r.enteredWorld();
    g.clock.t = 5000;
    g.r.left('logout');
    const ev = JSON.parse(g.sent[0]);
    expect(Object.keys(ev).sort()).toEqual([...LIGHT_FIRST_MINUTE_KEYS, 'eid'].sort());
    expect(ev.exit).toBe('logout');
  });

  it.each([[24], [501], [110.5], ['110'], [NaN]])('zoomPct %s reads as null', (v) => {
    const g = lightRig({ zoomPct: () => v as unknown as number });
    g.r.enteredWorld(); runMinute(g);
    expect(JSON.parse(g.sent[0]).zoomPct).toBeNull();
  });

  it('a throwing zoomPct source reads as null; 25 and 500 are kept', () => {
    const t = lightRig({ zoomPct: () => { throw new Error('x'); } });
    t.r.enteredWorld(); runMinute(t);
    expect(JSON.parse(t.sent[0]).zoomPct).toBeNull();
    for (const v of [25, 500]) {
      const g = lightRig({ zoomPct: () => v });
      g.r.enteredWorld(); runMinute(g);
      expect(JSON.parse(g.sent[0]).zoomPct).toBe(v);
    }
  });

  it('the preset, card time and prompt flag are each read once, when the event is built', () => {
    const g = lightRig();
    const src = { gfxChosen: vi.fn(() => 'high' as const), gfxActive: vi.fn(() => 'medium' as const), cardMs: vi.fn(() => 18.26), slowPromptShown: vi.fn(() => false) };
    g.r.setSources(src);
    g.r.enteredWorld();
    for (const f of Object.values(src)) expect(f).not.toHaveBeenCalled();
    runMinute(g);
    expect(JSON.parse(g.sent[0])).toMatchObject({ gfxChosen: 'high', gfxActive: 'medium', cardMs: 18.3, slowPromptShown: false });
    for (const f of Object.values(src)) expect(f).toHaveBeenCalledTimes(1);
  });

  it('without those sources, or with throwing ones, the four are null', () => {
    const none = { gfxChosen: null, gfxActive: null, cardMs: null, slowPromptShown: null };
    const g = lightRig();
    g.r.enteredWorld(); runMinute(g);
    expect(JSON.parse(g.sent[0])).toMatchObject(none);
    const t = lightRig();
    const boom = (): never => { throw new Error('x'); };
    t.r.setSources({ gfxChosen: boom, gfxActive: boom, cardMs: boom, slowPromptShown: boom });
    t.r.enteredWorld(); runMinute(t);
    expect(JSON.parse(t.sent[0])).toMatchObject(none);
  });

  it.each([[0, 0], [2000, 2000], [-1, null], [2000.1, null], [NaN, null], [null, null], ['12', null]])('cardMs %s reads as %s', (v, want) => {
    const g = lightRig();
    g.r.setSources({ cardMs: () => v as number, gfxChosen: () => 'ultra' as never, slowPromptShown: () => 1 as unknown as boolean });
    g.r.enteredWorld(); runMinute(g);
    expect(JSON.parse(g.sent[0])).toMatchObject({ cardMs: want, gfxChosen: null, slowPromptShown: null });
  });

  it('a hidden tab ends the minute (exit hidden) in light mode too', () => {
    const g = lightRig();
    g.r.enteredWorld();
    g.clock.t = 3000;
    g.r.hidden();
    expect(JSON.parse(g.sent[0])).toMatchObject({ outcome: 'first_minute', exit: 'hidden', leftAfterMs: 3000 });
  });

  it('the outbox gate is the reporter allowed(): false sends nothing', () => {
    const sent: string[] = [];
    const r = new WorldReporter({ endpoint: 'https://h/relay/client-preworld', build: 'b1', trace: 'abcdef0123456789', era: () => 'eor', server: () => null,
      now: () => 0, send: (_u, b) => { sent.push(b); }, allowed: () => false, light: true });
    r.enteredWorld();
    r.left('logout');
    expect(sent).toHaveLength(0);
  });
});

describe('light mode install', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function fakes() {
    const w: string[] = [], d: string[] = [], c: string[] = [];
    const intervals: number[] = [];
    const win = { addEventListener: (t: string) => { w.push(t); }, setInterval: (_f: unknown, ms: number) => { intervals.push(ms); return 1; } };
    const doc = { addEventListener: (t: string) => { d.push(t); }, visibilityState: 'visible', onfreeze: null };
    const canvas = { addEventListener: (t: string) => { c.push(t); } };
    return { w, d, c, intervals, win, doc, canvas };
  }

  it('light: only pagehide, visibilitychange, online, webglcontextlost, webglcontextrestored; no PerformanceObserver; one 1000 ms interval', () => {
    const po = vi.fn(function PO() { return { observe: vi.fn() }; });
    (po as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = ['longtask'];
    vi.stubGlobal('PerformanceObserver', po);
    const f = fakes();
    const g = lightRig();
    g.r.install(f.win as never, f.doc as never, f.canvas as never);
    expect([...f.w, ...f.d, ...f.c].sort()).toEqual(['online', 'pagehide', 'visibilitychange', 'webglcontextlost', 'webglcontextrestored']);
    expect(po).not.toHaveBeenCalled();
    expect(f.intervals).toEqual([1000]);
  });

  it('full mode install is unchanged: freeze, resume, keydown, pointerdown and the longtask observer', () => {
    const observe = vi.fn();
    const po = vi.fn(function PO() { return { observe }; });
    (po as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = ['longtask'];
    vi.stubGlobal('PerformanceObserver', po);
    const f = fakes();
    const r = new WorldReporter({ endpoint: 'http://x/client-preworld', build: 'b', trace: 'abcdef0123456789', era: () => 'eor', server: () => null, send: () => {} });
    r.install(f.win as never, f.doc as never, f.canvas as never);
    expect([...f.w, ...f.d, ...f.c].sort()).toEqual(['freeze', 'keydown', 'online', 'pagehide', 'pointerdown', 'resume', 'visibilitychange', 'webglcontextlost', 'webglcontextrestored']);
    expect(observe).toHaveBeenCalled();
    expect(f.intervals).toEqual([1000]);
  });
});

describe('full mode unchanged', () => {
  it('the first_minute event still has phaseMs and cpuProbeMs and no zoomPct or entryIndex', () => {
    const sent: WorldEvent[] = [];
    let now = 1000;
    const r = new WorldReporter({ endpoint: 'http://x/client-preworld', build: 'b', trace: 'abcdef0123456789', era: () => 'eor', server: () => null,
      now: () => now, send: (_u, b) => { sent.push(JSON.parse(b) as WorldEvent); }, cpuProbe: () => 1 });
    r.setSources({ zoomPct: () => 110, screen: () => 'world', gfxChosen: () => 'high', gfxActive: () => 'high', cardMs: () => 10, slowPromptShown: () => true });
    r.enteredWorld();
    r.frame(now, true, 5, phases());
    now += 60_000; r.tick();
    const ev = sent[0] as unknown as Record<string, unknown>;
    expect(ev.outcome).toBe('first_minute');
    expect(ev).toHaveProperty('phaseMs');
    expect(ev).toHaveProperty('cpuProbeMs');
    expect(ev).not.toHaveProperty('zoomPct');
    expect(ev).not.toHaveProperty('entryIndex');
    for (const k of ['gfxChosen', 'gfxActive', 'cardMs', 'slowPromptShown']) expect(ev).not.toHaveProperty(k);
    r.left('logout');
    expect(sent.some((e) => e.outcome === 'world_left')).toBe(true);
  });
});
