/**
 * The `--browser edge|firefox` flag of perf-ablate, perf-ab and gl-call-census (Firefox lane design, Step 4): the flag plumbing, the Firefox limits (throttle
 * refused, no CPU profile), the timer check, the floor key, and the preflight's lab-Firefox port and process fact. No browser and no live stack: sessions are fakes
 * (the real `openFirefoxPerfSession` over a fake `enterWorldFirefox`, and a real BiDi client against a fake `ws` server for the version read).
 *
 * THE FLOOR-KEY GOLDEN (first describe) is the load-bearing pin: its hashes were computed by origin/main's `machineFingerprint` / `floorKey` at ad2e0f9d, BEFORE the
 * `browser` part existed (they are literal strings below, never recomputed from the current code), so a change that puts the browser name into an Edge key fails there
 * instead of silently orphaning every stored Edge floor. `edgeMain` is also the MAIN_PC_KEY of tests/verify-perf-lab-altpc.ts, which was computed the same way.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { WebSocket as WsClient, WebSocketServer } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { floorKey, machineFingerprint } from '../tools/lib/perf-floor.ts';
import {
  ATTACH_BIDI_ENV, BROWSER_ENV, BrowserArgError, BrowserSessionError, DEFAULT_ATTACH_BIDI_URL, PROFILE_UNAVAILABLE_FIREFOX, TIMER_STEP_MAX_US, attachBidiFrom,
  browserFrom, firefoxMajor, firefoxScenarioProblem, sameFirefoxMajor, judgeTimerStep, measureTimerStep, ownBidiPort, portOfUrl, timerStepJs,
} from '../tools/lib/perf-browser.ts';
import { DEFAULT_ATTACH_BIDI, FirefoxEnterError, enterWorldFirefox, type FirefoxWorld } from '../tools/lib/game-session-firefox.ts';
import { BidiGamePage } from '../tools/lib/bidi-page.ts';
import { EventEmitter } from 'node:events';
import { FIREFOX_PERF_LIMITS, openFirefoxPerfSession, type OpenFirefoxPerfSession, type SignalProc } from '../tools/lib/perf-session-firefox.ts';
import { DEFAULT_FIREFOX_PORT } from '../tools/perf-firefox.ts';
import { DEFAULT_PORTS, FIREFOX_COUNT_PS, preflight, type PreflightOpts } from '../tools/lib/perf-preflight.ts';
import { MACHINE_PS, MACHINE_PS_FIREFOX, laneRefusal, liveOptsFor, machineInfo, main as perfAbMain, parseArgs as parseAbArgs, parseMachineQuery, passthroughArgs, resultFile, type ScenarioSource } from '../tools/perf-ab.ts';
import { NoEdgeError, NoFirefoxError } from '../tools/lib/machine-gpu.ts';
import {
  defaultDeps as ablateDefaultDeps, ownPorts, parseArgs as parseAblateArgs, preflightPorts, runAblate, type AblateOptions, type LiveRunner, type PerfAblateDeps,
} from '../tools/perf-ablate.ts';
import { defaultDeps as censusDefaultDeps, parseArgs as parseCensusArgs, runCensus, type CensusDeps } from '../tools/gl-call-census.ts';
import type { PreflightResult } from '../tools/lib/perf-preflight.ts';
import type { PerfPage, PerfScenario, PinReport, PinState } from '../tools/lib/perf-scenario.ts';
import { installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask } from '../tools/lib/perf-frame-recorder.ts';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import { RunStop, type SessionRequest } from '../tools/lib/perf-ab-lib.ts';
import { FULL_WORLD, createFakeWorld } from './_harness/perfAblateWorld.ts';

// The measureScenario tests below run the REAL session code against a fake page: the teleport is the one thing replaced.
vi.mock('../tools/lib/perf-scenario.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../tools/lib/perf-scenario.ts')>();
  return {
    ...orig,
    gotoScenarioTask: async () => ({ arrived: true, report: { held: true, checks: [], state: {} } }),
    // `throttled-fixture` exists only here: perf-ab's main() is run on it to prove the Firefox lane's throttle refusal is wired (no shipped scenario has throttle > 1).
    listScenarioNames: (...a: Parameters<typeof orig.listScenarioNames>) => [...orig.listScenarioNames(...a), 'throttled-fixture'],
    loadScenario: (name: string, ...rest: [string?]) => (name === 'throttled-fixture'
      ? { name, pins: { degmul: 1, renderAdapt: 0 }, measure: { settleMs: 0, secs: 1, throttle: 4, motion: 'still' }, population: { mode: 'live' } }
      : orig.loadScenario(name, ...rest)),
  };
});
const { liveSessionBody, measureScenario } = await import('../tools/lib/perf-ab-session.ts');

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// THE GOLDEN: Edge floor keys do not change

const MAIN = { host: 'bench-pc', gpus: ['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics'], drivers: ['32.0.16.1088', '32.0.11024.2'], edge: 'Edg/158.0.4370.61' };
/** Computed by origin/main (ad2e0f9d) before this change; never recompute these from the code under test. */
const GOLDEN = {
  edgeMain: '6a5bae43c1',
  edgeOneGpu: 'f72164691b', // { host: 'jdoe-pc', gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['32.0.16.1088'], edge: '150.0.1.2' }
  edgeNoDriver: '95b7b27703', // { host: 'h', gpus: ['GPU A'], drivers: [], edge: '1.0' }
  floorKey: '6a5bae43c1-holtburg-town-view-abcdef0123-01234567-n3',
};

describe('the floor key: an Edge key is exactly the key origin/main made', () => {
  it('pins the hashes origin/main computed (golden literals)', () => {
    expect(machineFingerprint(MAIN)).toBe(GOLDEN.edgeMain);
    expect(machineFingerprint({ host: 'jdoe-pc', gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['32.0.16.1088'], edge: '150.0.1.2' })).toBe(GOLDEN.edgeOneGpu);
    expect(machineFingerprint({ host: 'h', gpus: ['GPU A'], drivers: [], edge: '1.0' })).toBe(GOLDEN.edgeNoDriver);
    expect(floorKey({ machine: machineFingerprint(MAIN), scenario: 'holtburg-town-view', settingsHash: 'abcdef0123', buildEnv: '01234567', sessionsPerArm: 3 })).toBe(GOLDEN.floorKey);
  });
  it('an Edge identity passed as `browser` makes the same key as the bare `edge` field (the edge name never enters the hash)', () => {
    expect(machineFingerprint({ ...MAIN, edge: undefined, browser: { name: 'edge', version: MAIN.edge } })).toBe(GOLDEN.edgeMain);
    expect(machineFingerprint({ ...MAIN, browser: { name: 'edge', version: MAIN.edge } })).toBe(GOLDEN.edgeMain);
  });
  it('an independent re-derivation: the Edge hash input is the four-key JSON origin/main hashed, with no browser key', () => {
    const body = JSON.stringify({ host: MAIN.host, gpus: [...MAIN.gpus].sort(), drivers: [...MAIN.drivers].sort(), edge: MAIN.edge });
    expect(body).not.toMatch(/browser|firefox|"name"/);
    expect(createHash('sha1').update(body).digest('hex').slice(0, 10)).toBe(GOLDEN.edgeMain);
  });
  it('a Firefox key differs from the Edge key, follows the Firefox version, ignores the Edge version, and needs a version', () => {
    const ff = (version: string, edge?: string) => machineFingerprint({ host: MAIN.host, gpus: MAIN.gpus, drivers: MAIN.drivers, edge, browser: { name: 'firefox', version } });
    const k = ff('162.0');
    expect(k).not.toBe(GOLDEN.edgeMain);
    expect(ff('162.0.1')).not.toBe(k);
    expect(ff('162.0', 'Edg/999.0')).toBe(k); // an Edge update leaves a Firefox floor alone
    expect(machineFingerprint({ ...MAIN, edge: 'Edg/999.0' })).not.toBe(GOLDEN.edgeMain); // while an Edge update still moves an Edge key (the control)
    expect(machineFingerprint({ host: MAIN.host, gpus: MAIN.gpus, drivers: MAIN.drivers, browser: { name: 'firefox', version: '162.0' } })).toBe(k);
    expect(() => ff('  ')).toThrow(/no version/);
    expect(() => machineFingerprint({ host: 'h', gpus: ['GPU A'], drivers: [] })).toThrow(/Edge version/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// the flag, the environment, the lab port

describe('--browser / AC_BROWSER and --attach-bidi / AC_ATTACH_BIDI', () => {
  it('browserFrom: the flag beats the environment beats edge; anything else is refused, never quietly Edge', () => {
    expect(browserFrom([], {})).toBe('edge');
    expect(browserFrom([], { [BROWSER_ENV]: 'firefox' })).toBe('firefox');
    expect(browserFrom(['--browser', 'edge'], { [BROWSER_ENV]: 'firefox' })).toBe('edge');
    expect(browserFrom(['--browser', 'firefox'], {})).toBe('firefox');
    expect(browserFrom([], { [BROWSER_ENV]: '' })).toBe('edge');
    expect(() => browserFrom(['--browser', 'chrome'], {})).toThrow(BrowserArgError);
    expect(() => browserFrom(['--browser', 'Firefox'], {})).toThrow(/edge or firefox/);
    expect(() => browserFrom([], { [BROWSER_ENV]: 'ff' })).toThrow(/AC_BROWSER/);
    expect(() => browserFrom(['--browser'], {})).toThrow(/needs a value/);
    expect(() => browserFrom(['--browser', '--attended'], {})).toThrow(/needs a value/);
  });
  it('attachBidiFrom: flag, then env, a bare flag is the lab default, a non-ws URL is refused', () => {
    expect(attachBidiFrom([], {})).toBeNull();
    expect(attachBidiFrom([], { [ATTACH_BIDI_ENV]: 'ws://127.0.0.1:9400/session' })).toBe('ws://127.0.0.1:9400/session');
    expect(attachBidiFrom(['--attach-bidi', 'ws://127.0.0.1:9500/session'], { [ATTACH_BIDI_ENV]: 'ws://127.0.0.1:9400/session' })).toBe('ws://127.0.0.1:9500/session');
    expect(attachBidiFrom(['--attach-bidi'], {})).toBe(DEFAULT_ATTACH_BIDI_URL);
    expect(() => attachBidiFrom(['--attach-bidi', 'http://127.0.0.1:9346'], {})).toThrow(/ws:\/\//);
    expect(() => attachBidiFrom([], { [ATTACH_BIDI_ENV]: 'not a url' })).toThrow(/AC_ATTACH_BIDI/);
  });
  it('the lab port, profile-independent defaults agree across modules (9346)', () => {
    expect(DEFAULT_FIREFOX_PORT).toBe(9346);
    expect(DEFAULT_ATTACH_BIDI_URL).toBe(DEFAULT_ATTACH_BIDI);
    expect(DEFAULT_ATTACH_BIDI_URL).toBe('ws://127.0.0.1:9346/session');
    expect(DEFAULT_PORTS).toEqual([3215, 9345]); // the EDGE list: an idle lab Firefox must not make an Edge run skip
    expect(portOfUrl('ws://127.0.0.1:9346/session')).toBe(9346);
  });
  it('ownBidiPort: only a Firefox run owns a lab port: the attach endpoint\'s, else the lab default', () => {
    expect(ownBidiPort([], {})).toBeNull();
    expect(ownBidiPort(['--attach-bidi', 'ws://127.0.0.1:9400/session'], {})).toBeNull(); // an Edge run with a stray flag owns nothing
    expect(ownBidiPort(['--browser', 'firefox'], {})).toBe(9346);
    expect(ownBidiPort(['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], {})).toBe(9400);
    expect(ownBidiPort([], { [BROWSER_ENV]: 'firefox', [ATTACH_BIDI_ENV]: 'ws://127.0.0.1:9401/session' })).toBe(9401);
    expect(ownBidiPort(['--browser', 'firefox', '--attach-bidi', 'ws://localhost:9402/session'], {})).toBe(9402);
  });
  it('ownBidiPort: an endpoint on ANOTHER host owns no local port (a local listener on that number is somebody else\'s)', () => {
    expect(ownBidiPort(['--browser', 'firefox', '--attach-bidi', 'ws://other-host:9346/session'], {})).toBeNull();
    expect(ownBidiPort(['--browser', 'firefox', '--attach-bidi', 'ws://192.168.1.50:9346/session'], {})).toBeNull();
    expect(preflightPorts(['--browser', 'firefox', '--attach-bidi', 'ws://other-host:9346/session'], { AC_BASE: 'http://localhost:3215/' })).toEqual([9345, 9346]);
  });
  it('the preflight\'s busy-port list: an Edge run never checks 9346; a Firefox run checks it unless it is its own attach endpoint', () => {
    const env = { AC_BASE: 'http://localhost:3215/' };
    expect(preflightPorts([], env)).toEqual([9345]); // an Edge run: origin/main's list, a lab Firefox left up does not skip it
    expect(preflightPorts([], {})).toEqual([3215, 9345]);
    expect(preflightPorts(['--attach', 'http://127.0.0.1:9345'], env)).toEqual([]);
    expect(preflightPorts(['--browser', 'firefox'], env)).toEqual([9345]); // its own lab Firefox is exempt, the Edge port still is not
    expect(preflightPorts(['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], env)).toEqual([9345, 9346]); // attached elsewhere: a lab Firefox on 9346 is a stranger's
    expect(ownPorts(['--browser', 'firefox'], env)).toEqual([3215, 9346]);
    expect(preflightPorts(['--browser', 'firefox', '--attach', 'http://127.0.0.1:9345'], env)).toEqual([]);
    expect(liveOptsFor(['--browser', 'firefox'], null, env)).toEqual({ ports: [9345], recordFirefoxProcesses: true });
    expect(liveOptsFor([], null, env)).toEqual({ ports: [9345] }); // no extra key: an Edge run's preflight options are unchanged
  });
});

describe('the three CLIs accept and validate the flags', () => {
  const SRC: ScenarioSource = { known: () => ['holtburg-town-view'], resolve: (s) => s.split(',') };
  it('perf-ablate: --browser / --attach-bidi parse; a bad value is a usage error', () => {
    const base = ['--scenario', 'holtburg-town-view', '--ablate', 'hud.hidden'];
    expect(parseAblateArgs(base, undefined, {}).browser).toBe('edge');
    expect(parseAblateArgs([...base, '--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9346/session'], undefined, {}).browser).toBe('firefox');
    expect(parseAblateArgs(base, undefined, { [BROWSER_ENV]: 'firefox' }).browser).toBe('firefox');
    expect(() => parseAblateArgs([...base, '--browser', 'chrome'], undefined, {})).toThrow(/edge or firefox/);
    expect(() => parseAblateArgs(base, undefined, { [ATTACH_BIDI_ENV]: 'http://x' })).toThrow(/AC_ATTACH_BIDI/);
  });
  it('perf-ab: --browser / --attach-bidi parse, and both go to the --screen child', () => {
    const base = ['--base', 'a', '--cand', 'b', '--scenarios', 'holtburg-town-view'];
    expect(parseAbArgs(base, SRC, undefined, {}).browser).toBe('edge');
    expect(parseAbArgs([...base, '--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9346/session'], SRC, undefined, {}).browser).toBe('firefox');
    expect(parseAbArgs(base, SRC, undefined, { [BROWSER_ENV]: 'firefox' }).browser).toBe('firefox');
    expect(() => parseAbArgs([...base, '--browser', 'safari'], SRC, undefined, {})).toThrow(/edge or firefox/);
    expect(passthroughArgs(['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session', '--attach', 'http://x:1', '--param', 'a=1'])).toEqual(['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session', '--attach', 'http://x:1', '--param', 'a=1']);
    expect(passthroughArgs(['--base', 'x'])).toEqual([]);
  });
  it('gl-call-census: --browser / --attach-bidi parse', () => {
    expect(parseCensusArgs(['--scenario', 's'], {}).browser).toBe('edge');
    expect(parseCensusArgs(['--scenario', 's', '--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9346/session'], {}).browser).toBe('firefox');
    expect(() => parseCensusArgs(['--scenario', 's', '--browser', 'x'], {})).toThrow(/edge or firefox/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// the Firefox lane's limits: throttle

describe('throttle is refused in the Firefox lane', () => {
  const scn = (name: string, throttle: number) => ({ name, measure: { throttle } }) as unknown as PerfScenario;
  it('firefoxScenarioProblem names every scenario that asks for throttle > 1 and passes the rest', () => {
    expect(firefoxScenarioProblem([scn('a', 1), scn('b', 1)])).toBeNull();
    const p = firefoxScenarioProblem([scn('a', 1), scn('b', 4), scn('c', 2)])!;
    expect(p).toMatch(/b \(throttle 4\), c \(throttle 2\)/);
    expect(p).not.toMatch(/\ba \(/);
    expect(p).toMatch(/CDP-only/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// the timer check

/** A page clock that reads `stepMs`-rounded virtual time, advancing 5 us per read. */
function fakePerformance(stepMs: number): { now(): number } {
  let virtualMs = 1000;
  return { now: () => { virtualMs += 0.005; return stepMs > 0 ? Math.floor(virtualMs / stepMs) * stepMs : virtualMs; } };
}
const evalInPage = (js: string, performance: { now(): number }): Promise<string> => runInNewContext(`(async () => JSON.stringify(await (${js}\n)))()`, { performance }) as Promise<string>;

describe('the timer check', () => {
  it('reads the smallest distinct step of performance.now() over a spin, in microseconds: 20 us for the lab profile, 1000 us for the default Firefox clock', async () => {
    const lab = JSON.parse(await evalInPage(timerStepJs(5), fakePerformance(0.02)));
    expect(lab.stepUs).toBeGreaterThan(19.9);
    expect(lab.stepUs).toBeLessThan(20.1);
    const coarse = JSON.parse(await evalInPage(timerStepJs(5), fakePerformance(1)));
    expect(coarse.stepUs).toBeGreaterThan(999);
    expect(coarse.stepUs).toBeLessThan(1001);
    const frozen = JSON.parse(await evalInPage(timerStepJs(1), { now: () => 5 }));
    expect(frozen).toEqual({ stepUs: null, transitions: 0 }); // JSON-safe: no Infinity
  });
  it('the spin runs for the stated WALL time (150 ms by default), so a frozen performance.now() ends the check instead of hanging the page', () => {
    expect(timerStepJs()).toContain('Date.now() + 150');
    expect(timerStepJs(40)).toContain('Date.now() + 40');
  });
  it('judgeTimerStep: at most 100 us passes; over it, a null step and a frozen clock refuse, with the sentence that names the lost pref', () => {
    expect(TIMER_STEP_MAX_US).toBe(100);
    expect(judgeTimerStep({ stepUs: 20, transitions: 7500 })).toEqual({ ok: true, why: null });
    expect(judgeTimerStep({ stepUs: 100, transitions: 1500 }).ok).toBe(true);
    const over = judgeTimerStep({ stepUs: 100.5, transitions: 1500 });
    expect(over.ok).toBe(false);
    expect(over.why).toMatch(/privacy\.reduceTimerPrecision/);
    expect(judgeTimerStep({ stepUs: 1000, transitions: 150 }).ok).toBe(false);
    expect(judgeTimerStep({ stepUs: null, transitions: 0 }).ok).toBe(false);
  });
  it('measureTimerStep sends the spin through the page and rejects an unusable answer', async () => {
    const sent: string[] = [];
    const page: PerfPage = { evaluate: async (js) => { sent.push(js); return { stepUs: 20, transitions: 9 }; }, waitForTimeout: async () => undefined };
    expect(await measureTimerStep(page, 150)).toEqual({ stepUs: 20, transitions: 9 });
    expect(sent[0]).toBe(timerStepJs(150));
    await expect(measureTimerStep({ evaluate: async () => 'nope', waitForTimeout: async () => undefined })).rejects.toThrow(/timer check/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// the session opener

type OpenerWorld = { world: FirefoxWorld; closes: number[]; evals: string[] };
function fakeWorld(stepUs: number | null, opts: { evalThrows?: boolean } = {}): OpenerWorld {
  const closes: number[] = [];
  const evals: string[] = [];
  const page = {
    evaluate: async (js: string) => { evals.push(js); if (opts.evalThrows) throw new Error('page gone'); return { stepUs, transitions: 5 }; },
    waitForTimeout: async () => undefined,
    close: async () => { closes.push(1); },
  };
  const world = { page, url: 'http://localhost:3000/?ace', ms: 5, profileMode: 'attached', browser: { name: 'firefox', version: '162.0' }, close: async () => { closes.push(1); } } as unknown as FirefoxWorld;
  return { world, closes, evals };
}

describe('openFirefoxPerfSession', () => {
  const VIEW = { width: 1568, height: 775 };
  it('enters the world as the perf account with staff check, the viewport and the attach URL, and returns the identity and the measured step', async () => {
    const w = fakeWorld(20);
    let seen: unknown;
    const s = await openFirefoxPerfSession({ url: 'http://localhost:3000/?ace', cb: 'perf-ablate', viewport: VIEW, attach: 'ws://127.0.0.1:9400/session' }, { enter: async (o) => { seen = o; return w.world; }, spinMs: 5 });
    expect(seen).toMatchObject({ url: 'http://localhost:3000/?ace', cb: 'perf-ablate', role: 'perf', needsStaff: true, viewport: VIEW, attach: 'ws://127.0.0.1:9400/session' });
    expect(s.browser).toEqual({ name: 'firefox', version: '162.0' });
    expect(s.timerStepUs).toBe(20);
    expect(w.closes).toEqual([]);
    await s.close();
    expect(w.closes).toEqual([1]);
  });
  it('no attach given: the option is left out, so enterWorldFirefox uses AC_ATTACH_BIDI or the lab default', async () => {
    let seen: Record<string, unknown> = {};
    await openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW, attach: null }, { enter: async (o) => { seen = o as unknown as Record<string, unknown>; return fakeWorld(20).world; }, spinMs: 5 });
    expect('attach' in seen).toBe(false);
  });
  it('the Firefox lane passes its short wait limits to enterWorldFirefox (import 60 s stall / 240 s cap, world 90 s), and AC_DW_IMPORT_TIMEOUT_MS still overrides the import cap', async () => {
    let seen: Record<string, unknown> = {};
    await openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async (o) => { seen = o as unknown as Record<string, unknown>; return fakeWorld(20).world; }, spinMs: 5, enterDeps: { env: {} } });
    expect(seen).toMatchObject({ importAppearMs: 45_000, importStallMs: 60_000, importTimeoutMs: 240_000, timeoutMs: 90_000, reloadEveryMs: 45_000 });
    expect(FIREFOX_PERF_LIMITS).toMatchObject({ importStallMs: 60_000, importTimeoutMs: 240_000, worldTimeoutMs: 90_000 });
    // the worst case before the first slice stays well inside the 480 s smoke budget: 2 s preflight + appear + import + world
    expect(2_000 + FIREFOX_PERF_LIMITS.importAppearMs + FIREFOX_PERF_LIMITS.importTimeoutMs + FIREFOX_PERF_LIMITS.worldTimeoutMs).toBeLessThan(400_000);
    await openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async (o) => { seen = o as unknown as Record<string, unknown>; return fakeWorld(20).world; }, spinMs: 5, enterDeps: { env: { AC_DW_IMPORT_TIMEOUT_MS: '900000' } } });
    expect(seen).toMatchObject({ importTimeoutMs: 900_000 });
  });
  it('a clock over 100 us (the lab profile lost its pref) closes the session FIRST and refuses with exit 3', async () => {
    const w = fakeWorld(1000);
    const err = await openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async () => w.world, spinMs: 5 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserSessionError);
    expect((err as BrowserSessionError).exitCode).toBe(3);
    expect((err as BrowserSessionError).message).toMatch(/1000 us.*privacy\.reduceTimerPrecision/);
    expect(w.closes).toEqual([1]); // Firefox allows one session: it was ended before the refusal left
  });
  it('a frozen clock (no step at all) and a failing check both close the session; the failing check rethrows its own error', async () => {
    const frozen = fakeWorld(null);
    await expect(openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async () => frozen.world, spinMs: 5 })).rejects.toMatchObject({ exitCode: 3 });
    expect(frozen.closes).toEqual([1]);
    const broken = fakeWorld(20, { evalThrows: true });
    await expect(openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async () => broken.world, spinMs: 5 })).rejects.toThrow('page gone');
    expect(broken.closes).toEqual([1]);
  });
  it('FirefoxEnterError codes (3 no answer, 10 session held, 2 other) become BrowserSessionError with the same code; other errors pass through', async () => {
    for (const code of [3, 10, 2] as const) {
      const e = await openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async () => { throw new FirefoxEnterError(`lab says ${code}`, code); } }).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(BrowserSessionError);
      expect(e).toMatchObject({ exitCode: code, message: `lab says ${code}` });
    }
    await expect(openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: VIEW }, { enter: async () => { throw new Error('never entered world'); } })).rejects.toThrow('never entered world');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// perf-ablate

describe('perf-ablate in the Firefox lane', () => {
  const tmp: string[] = [];
  afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
  const NOW = (): Date => new Date('2026-12-11T10:20:30.000Z');
  const FACTS: PreflightResult['facts'] = { bridgeSessions: 1, otherSessions: 0, idleSecs: 4000, acclientProcesses: 0, busyPorts: [], psSession: 1, interactiveSession: 1, windowsCpuPct: 12 };
  const OK_PREFLIGHT: PreflightResult = { ok: true, reasons: [], errors: [], facts: FACTS };
  const held: PinReport = { held: true, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }], state: {} as PinState };
  const SETTLED = { ok: true, settled: true, reads: 2, reasons: [], fingerprint: { radiusM: 60, total: 12, byWcid: { '1234': 12 }, posHash: 'abc' } } as never;
  const stubRunLive: LiveRunner = async (fn) => fn(OK_PREFLIGHT);

  function deps(over: Partial<PerfAblateDeps> = {}, scenario: PerfScenario = { name: 'fake-view', measure: { throttle: 1 } } as unknown as PerfScenario) {
    const world = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const logs: string[] = [];
    const d: PerfAblateDeps = {
      runLive: async (fn) => { events.push('lock'); return stubRunLive(fn); },
      closeOwnPages: async () => { events.push('closeOwnPages'); },
      settle: async () => SETTLED,
      openSession: async () => { events.push('open'); return { page: world.page, close: async () => { events.push('close'); } }; },
      loadScenario: () => scenario,
      goto: async () => ({ arrived: true, report: held }),
      readPins: async () => held,
      now: NOW, log: (s) => logs.push(s), ...over,
    };
    return { d, events, logs, world };
  }
  function opts(over: Partial<AblateOptions> = {}): AblateOptions {
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-ff-'));
    tmp.push(dir);
    return { scenario: 'fake-view', ablate: ['objects.anim'], slices: 6, sliceMs: 150, settleMs: 50, seed: 11, label: 'ff', runsDir: dir, json: false, settlePopulation: false, refusalDrop: false, attended: true, ...over };
  }

  it('a scenario with throttle > 1 exits 64 BEFORE the lock, the preflight or any session (and the same scenario is fine for Edge)', async () => {
    const throttled = { name: 'fake-view', measure: { throttle: 4 } } as unknown as PerfScenario;
    const f = deps({}, throttled);
    const r = await runAblate(opts({ browser: 'firefox' }), f.d);
    expect(r).toEqual({ result: null, exitCode: 64 });
    expect(f.events).toEqual([]);
    expect(f.logs.join('\n')).toMatch(/fake-view \(throttle 4\).*CDP-only/);
    const edge = deps({}, throttled);
    expect((await runAblate(opts(), edge.d)).exitCode).toBe(0); // the control: perf-ablate never applied throttle, so Edge is unchanged
    expect(edge.events).toContain('open');
  });

  it('a Firefox session\'s identity and timer step land in ablate.json and the log; an Edge session\'s file has neither key', async () => {
    const ff = deps();
    ff.d.openSession = async () => ({ page: ff.world.page, close: async () => { ff.events.push('close'); }, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 20 });
    const o = opts({ browser: 'firefox', label: 'ff' });
    const r = await runAblate(o, ff.d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'ff', 'ablate.json'), 'utf8'));
    expect(file.browser).toEqual({ name: 'firefox', version: '162.0' });
    expect(file.timerStepUs).toBe(20);
    expect(JSON.stringify(file)).not.toMatch(/gpuMs/); // no GPU timer in this lane: the recorder leaves the key out, never 0
    expect(ff.logs.join('\n')).toMatch(/browser firefox 162\.0, performance\.now\(\) step 20 us/);
    const edge = deps();
    const eo = opts({ label: 'edge' });
    expect((await runAblate(eo, edge.d)).exitCode).toBe(0);
    const efile = JSON.parse(readFileSync(join(eo.runsDir, 'edge', 'ablate.json'), 'utf8'));
    expect('browser' in efile).toBe(false);
    expect('timerStepUs' in efile).toBe(false);
  });

  it('a BrowserSessionError from the session (timer 3, held 10, silent 3) is that exit code, with the session cleanup still run', async () => {
    for (const code of [3, 10, 2] as const) {
      const f = deps({ openSession: async () => { throw new BrowserSessionError(`lab ${code}`, code); } });
      const r = await runAblate(opts({ browser: 'firefox' }), f.d);
      expect(r).toEqual({ result: null, exitCode: code });
      expect(f.events).toEqual(['lock', 'closeOwnPages']);
      expect(f.logs.join('\n')).toContain(`lab ${code}`);
    }
  });

  it('CONSUMER PIN: defaultDeps with --browser firefox opens the lab Firefox through the Firefox opener, with the URL, viewport and attach endpoint it was given', async () => {
    const calls: Array<Parameters<OpenFirefoxPerfSession>[0]> = [];
    const open: OpenFirefoxPerfSession = async (o) => {
      calls.push(o);
      return { page: { evaluate: async () => null, waitForTimeout: async () => undefined }, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 20, close: async () => undefined };
    };
    const scn = { name: 'fake-view', pins: { degmul: 1, renderAdapt: 0 }, measure: { throttle: 1 }, population: { mode: 'live' } } as unknown as PerfScenario;
    const d = ablateDefaultDeps(() => undefined, { argv: ['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], env: { AC_ACCOUNT: 'jdoe', AC_BASE: 'http://localhost:3000/' } as NodeJS.ProcessEnv, openFirefox: open });
    const s = await d.openSession(scn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ cb: 'perf-ablate', viewport: { width: 1568, height: 775 }, attach: 'ws://127.0.0.1:9400/session' });
    expect(calls[0].url).toMatch(/^http:\/\/localhost:3000\/\?/);
    expect(calls[0].url).toMatch(/debug=1/);
    expect(s.browser).toEqual({ name: 'firefox', version: '162.0' });
    expect(s.timerStepUs).toBe(20);
    // the control: without the flag the Firefox opener is never used (the Edge opener needs a real browser, so it is only asserted not to have been called)
    const edgeDeps = ablateDefaultDeps(() => undefined, { argv: [], env: {} as NodeJS.ProcessEnv, openFirefox: open });
    expect(edgeDeps.openSession).not.toBe(d.openSession);
    expect(calls).toHaveLength(1);
  });

  it('the REAL runLive over fake commands: a listener on 9346 is no skip for the Firefox run that owns it nor for an Edge run, and skips a Firefox run attached elsewhere (exit 10); the Firefox run records the other-firefox count', async () => {
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-ff-locks-'));
    tmp.push(lockDir);
    const SS = (ports: number[]): string => `State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\n${[7717, 53, ...ports].map((p) => `LISTEN 0      511         127.0.0.1:${p}      0.0.0.0:*   \n`).join('')}`;
    const run = (ssPorts: number[]) => async (cmd: string, args: string[]): Promise<{ code: number; stdout: string }> => {
      if (cmd === 'ss') return { code: 0, stdout: SS(ssPorts) };
      if (cmd === 'tasklist.exe') return { code: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
      const ps = args[2] ?? '';
      if (ps.includes('firefox.exe')) return { code: 0, stdout: '2\r\n' };
      if (ps.includes('GetLastInputInfo')) return { code: 0, stdout: '5000.625\r\n' };
      if (ps.includes('Get-NetTCPConnection')) return { code: 0, stdout: '135\r\n' };
      if (ps.includes('SessionId')) return { code: 0, stdout: '1\r\n1\r\n1\r\n' };
      return { code: 0, stdout: '19\r\n' };
    };
    const live = (ssPorts: number[]) => ({ flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5, run: run(ssPorts), health: async () => 1, timeoutMs: 2000, log: () => undefined });
    const env = { AC_BASE: 'http://localhost:3215/' } as NodeJS.ProcessEnv;
    const quiet = console.error; console.error = () => undefined;
    try {
      const ffBase = deps();
      ffBase.d.openSession = async () => ({ page: ffBase.world.page, close: async () => undefined, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 20 });
      const o = opts({ browser: 'firefox', label: 'ff-live' });
      const r = await runAblate(o, { ...ffBase.d, runLive: ablateDefaultDeps(() => undefined, { argv: ['--browser', 'firefox'], env, live: live([3215, 9346]) }).runLive });
      expect(r.exitCode).toBe(0);
      const file = JSON.parse(readFileSync(join(o.runsDir, 'ff-live', 'ablate.json'), 'utf8'));
      expect(file.preflight.ok).toBe(true);
      expect(file.preflight.facts.otherFirefoxProcesses).toBe(2);
      const edgeRun = deps();
      const eo = opts({ label: 'edge-live' });
      const er = await runAblate(eo, { ...edgeRun.d, runLive: ablateDefaultDeps(() => undefined, { argv: [], env, live: live([3215, 9346]) }).runLive });
      expect(er.exitCode).toBe(0); // an idle lab Firefox does not skip an Edge run
      const other = deps();
      other.d.openSession = async () => ({ page: other.world.page, close: async () => undefined, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 20 });
      const oo = opts({ browser: 'firefox', label: 'ff-elsewhere' });
      const orun = await runAblate(oo, { ...other.d, runLive: ablateDefaultDeps(() => undefined, { argv: ['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], env, live: live([3215, 9346]) }).runLive });
      expect(orun.exitCode).toBe(10); // the control: the same listener skips a Firefox run whose own lab Firefox is elsewhere
      expect(other.events).not.toContain('open');
    } finally { console.error = quiet; }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// the preflight fact

describe('the preflight records the other Firefox browsers as a fact', () => {
  const SS = `State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n`;
  const mk = (firefox: { code: number; stdout: string } | 'throw', over: Partial<PreflightOpts> = {}): PreflightOpts => ({
    run: async (cmd, args) => {
      if (cmd === 'ss') return { code: 0, stdout: SS };
      if (cmd === 'tasklist.exe') return { code: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
      const ps = args[2] ?? '';
      if (ps === FIREFOX_COUNT_PS) { if (firefox === 'throw') throw new Error('powershell.exe timed out'); return firefox; }
      if (ps.includes('GetLastInputInfo')) return { code: 0, stdout: '5000.625\r\n' };
      if (ps.includes('Get-NetTCPConnection')) return { code: 0, stdout: '135\r\n' };
      if (ps.includes('SessionId')) return { code: 0, stdout: '1\r\n1\r\n1\r\n' };
      return { code: 0, stdout: '19\r\n' };
    },
    health: async () => 1, log: () => undefined, idleMinSecs: 1200, ports: [3215, 9345], timeoutMs: 2000, ...over,
  });
  it('the count is the fact `otherFirefoxProcesses`; the key is absent when the run did not ask', async () => {
    const asked = await preflight({ ...mk({ code: 0, stdout: '3\r\n' }), recordFirefoxProcesses: true });
    expect(asked.ok).toBe(true);
    expect(asked.facts.otherFirefoxProcesses).toBe(3);
    const plain = await preflight(mk({ code: 0, stdout: '3\r\n' }));
    expect('otherFirefoxProcesses' in plain.facts).toBe(false);
  });
  it('other Firefox processes are never a skip reason, and a count that cannot be read is null, never an error and never a reason', async () => {
    const many = await preflight({ ...mk({ code: 0, stdout: '9\r\n' }), recordFirefoxProcesses: true });
    expect(many.reasons).toEqual([]);
    for (const bad of [{ code: 1, stdout: 'denied' }, { code: 0, stdout: 'not a number\r\n' }, 'throw' as const]) {
      const r = await preflight({ ...mk(bad), recordFirefoxProcesses: true });
      expect(r.ok, JSON.stringify(bad)).toBe(true);
      expect(r.errors).toEqual([]);
      expect(r.facts.otherFirefoxProcesses).toBeNull();
    }
  });
  it('the count command skips the lab\'s own processes (parent not firefox, command line not naming the lab folder) and runs with the lab folder name from perf-firefox.ts', () => {
    expect(FIREFOX_COUNT_PS).toContain('perf-lab-ff');
    expect(FIREFOX_COUNT_PS).toContain('ParentProcessId');
    expect(FIREFOX_COUNT_PS).toContain("Name='firefox.exe'");
  });
  it('a listener on 9346 skips only when the list carries it: the Edge default list does not, a Firefox run\'s list does', async () => {
    const base = mk({ code: 0, stdout: '0\r\n' });
    const run = async (cmd: string, args: string[], t: number) => (cmd === 'ss' ? { code: 0, stdout: SS + 'LISTEN 0      511         127.0.0.1:9346      0.0.0.0:*   \n' } : base.run!(cmd, args, t));
    const edge = await preflight({ ...base, ports: [...DEFAULT_PORTS], run });
    expect(edge.ok).toBe(true);
    expect(edge.facts.busyPorts).toEqual([]);
    const ff = await preflight({ ...base, ports: [...DEFAULT_PORTS, 9346], run });
    expect(ff.ok).toBe(false);
    expect(ff.facts.busyPorts).toEqual([9346]);
    expect(ff.reasons.join(' ')).toMatch(/9346/);
  });
  it('PERF_HOST=alt: the firefox.exe count is not taken (it would count the main PC\'s browsers); the fact stays null and nothing is skipped or errored', async () => {
    let asked = 0;
    const base = mk({ code: 0, stdout: '3\r\n' });
    const r = await preflight({ ...base, recordFirefoxProcesses: true, host: 'alt', run: async (cmd, args, t) => { if ((args[2] ?? '') === FIREFOX_COUNT_PS) asked++; return base.run!(cmd, args, t); } });
    expect(asked).toBe(0);
    expect(r.facts.otherFirefoxProcesses).toBeNull();
    expect(r.facts.host).toBe('alt');
    const main = await preflight({ ...base, recordFirefoxProcesses: true });
    expect(main.facts.otherFirefoxProcesses).toBe(3); // the control: the main PC does count
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// gl-call-census

describe('gl-call-census in the Firefox lane', () => {
  const RENDERER = { gpu: 'ANGLE (fake hardware)', canvas: { width: 10, height: 10 }, dpr: 1, pixelRatio: 1 };
  const tmp: string[] = [];
  afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
  const census = { frames: 1, perFrame: {}, extensionsWrapped: [], attribution: { executor: true, dynCap: 4096, shadow: false, records: { objects: 0, frame: 0, shadow: 0 } } } as never;
  function fixture(over: Partial<CensusDeps> = {}, scenario: PerfScenario = { name: 'town-40fps', pins: {}, measure: { throttle: 1 } } as unknown as PerfScenario) {
    const dir = mkdtempSync(join(tmpdir(), 'glcensus-ff-'));
    tmp.push(dir);
    const order: string[] = [];
    const deps: CensusDeps = {
      openSession: async () => ({ page: { evaluate: async (js: string) => (js.includes('UNMASKED') ? RENDERER : census), waitForTimeout: async () => undefined }, close: async () => { order.push('close'); }, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 20 }),
      closeOwnPages: async () => { order.push('closeOwnPages'); },
      loadScenario: () => scenario,
      goto: async () => ({ arrived: true, report: { held: true, checks: [] } }) as never,
      runLive: async (fn) => { order.push('lock'); return fn({} as never); },
      now: () => new Date('2026-12-11T10:11:12.345Z'), log: () => undefined, ...over,
    };
    return { dir, deps, order };
  }
  const o = (dir: string, over: Partial<Parameters<typeof runCensus>[0]> = {}) => ({ scenario: 'town-40fps', frames: 4, outDir: dir, json: false, attended: false, params: [], ...over });

  it('the census file carries the browser and the timer step when the session reports them, and nothing extra otherwise', async () => {
    const f = fixture();
    const out = await runCensus(o(f.dir, { browser: 'firefox' }), f.deps);
    expect(out.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(out.path!, 'utf8'));
    expect(file.browser).toEqual({ name: 'firefox', version: '162.0' });
    expect(file.timerStepUs).toBe(20);
    const g = fixture({ openSession: async () => ({ page: { evaluate: async (js: string) => (js.includes('UNMASKED') ? RENDERER : census), waitForTimeout: async () => undefined }, close: async () => undefined }) });
    const eo = await runCensus(o(g.dir), g.deps);
    const efile = JSON.parse(readFileSync(eo.path!, 'utf8'));
    expect('browser' in efile || 'timerStepUs' in efile).toBe(false);
  });
  it('throttle > 1 exits 64 before the lock; a BrowserSessionError is its code with the pages closed', async () => {
    const f = fixture({}, { name: 'town-40fps', pins: {}, measure: { throttle: 3 } } as unknown as PerfScenario);
    expect((await runCensus(o(f.dir, { browser: 'firefox' }), f.deps)).exitCode).toBe(64);
    expect(f.order).toEqual([]);
    for (const code of [3, 10] as const) {
      const g = fixture({ openSession: async () => { throw new BrowserSessionError('lab says no', code); } });
      expect((await runCensus(o(g.dir, { browser: 'firefox' }), g.deps)).exitCode).toBe(code);
      expect(g.order).toEqual(['lock', 'closeOwnPages']);
    }
  });
  it('CONSUMER PIN: defaultDeps with --browser firefox opens through the Firefox opener with the attach endpoint', async () => {
    const calls: Array<Parameters<OpenFirefoxPerfSession>[0]> = [];
    const open: OpenFirefoxPerfSession = async (x) => { calls.push(x); return { page: { evaluate: async () => null, waitForTimeout: async () => undefined }, browser: { name: 'firefox', version: '162.0' }, timerStepUs: 33, close: async () => undefined }; };
    const d = censusDefaultDeps(() => undefined, ['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], true, { AC_ACCOUNT: 'jdoe', AC_BASE: 'http://localhost:3000/' } as NodeJS.ProcessEnv, open);
    const s = await d.openSession({ name: 'x', pins: { degmul: 1, renderAdapt: 0 } } as unknown as PerfScenario);
    expect(calls[0]).toMatchObject({ cb: 'gl-census', viewport: { width: 1568, height: 775 }, attach: 'ws://127.0.0.1:9400/session' });
    expect(s.timerStepUs).toBe(33);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// perf-ab: measureScenario without CDP, the machine key

describe('perf-ab session: no CDP in the Firefox lane', () => {
  const frame = { cost: Object.fromEntries(FRAME_PHASES.map((p) => [p, 0.5])), context: {} };
  function page() {
    const calls: string[] = [];
    const p: PerfPage = {
      evaluate: async (js) => {
        if (js === installFrameRecorderTask() || js === resetFrameRecorderTask() || js === uninstallFrameRecorderTask()) { calls.push('recorder'); return null; }
        if (js === readFrameRecorderTask()) return { frames: [frame, frame, frame], context: {} };
        return { center: { x: 0, z: 0 }, objects: [] }; // the population read
      },
      waitForTimeout: async () => undefined,
    };
    return { p, calls };
  }
  const scn = (throttle: number) => ({ name: 'holtburg-town-view', pins: {}, measure: { settleMs: 0, secs: 1, throttle, motion: 'still' }, population: { mode: 'live' } }) as unknown as PerfScenario;
  const req = (profile: boolean): SessionRequest => ({ side: 'base', sha: 'x', index: 0, scenarios: [], profile, pixels: false, lockWaitSecs: 5 });
  const symbolicator = { hasMaps: true } as never;
  const logs: string[] = [];

  it('a profile request is answered "unavailable (firefox)" and carries the timer step in its context; no gpuMs key', async () => {
    const { p } = page();
    const d = await measureScenario(p, scn(1), req(true), symbolicator, (m) => logs.push(m), undefined, { timerStepUs: 20 });
    expect(d.profile).toBe(PROFILE_UNAVAILABLE_FIREFOX);
    expect(PROFILE_UNAVAILABLE_FIREFOX).toBe('unavailable (firefox)');
    expect(d.context.timerStepUs).toBe(20);
    expect(Object.keys(d.phases)).not.toContain('gpuMs');
    expect(d.workFrames).toHaveLength(3);
    const noReq = await measureScenario(page().p, scn(1), req(false), symbolicator, () => undefined, undefined, {});
    expect('profile' in noReq).toBe(false);
    expect('timerStepUs' in noReq.context).toBe(false);
  });
  it('a throttled scenario without CDP stops the run with exit 64 before anything is installed; with CDP hooks (Edge) throttle is set for the window and restored', async () => {
    const f = page();
    await expect(measureScenario(f.p, scn(4), req(false), symbolicator, () => undefined, undefined, {})).rejects.toMatchObject({ exitCode: 64 });
    await expect(measureScenario(f.p, scn(4), req(false), symbolicator, () => undefined, undefined, {})).rejects.toBeInstanceOf(RunStop);
    expect(f.calls).toEqual([]);
    const rates: number[] = [];
    const profiles: unknown[] = [];
    const hooks = {
      setThrottle: async (r: number) => { rates.push(r); },
      captureProfile: async (o: { ms: number; throttle: number }) => { profiles.push(o); return { profile: { nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 0 }, frames: 1, wallMs: o.ms, throttle: o.throttle } as never; },
    };
    await measureScenario(page().p, scn(4), req(false), symbolicator, () => undefined, hooks, {}).catch(() => undefined);
    expect(rates).toEqual([4, 1]);
    // the Edge control for the profile: with hooks the profile window is taken (its result is shaped by selfMsPerFrame, so only the call is asserted)
    await measureScenario(page().p, scn(1), req(true), symbolicator, () => undefined, hooks, {}).catch(() => undefined);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ throttle: 1 });
  });
});

describe('the Firefox floor key comes from the Firefox version', () => {
  const CIM = { gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['32.0.16.1088'], edge: 'Edg/158.0.4370.61' };
  const common = { host: 'bench-pc', cim: async () => ({ ...CIM }), env: {} as NodeJS.ProcessEnv };
  it('parseMachineQuery: a FIREFOX= line is the Firefox version and never a GPU; an Edge-shaped answer parses exactly as before', () => {
    const out = 'NVIDIA GeForce RTX 4080 SUPER|32.0.16.1088\r\nEDGE=150.0.1.2\r\nFIREFOX=162.0\r\n';
    expect(parseMachineQuery(out)).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['32.0.16.1088'], edge: '150.0.1.2', firefox: '162.0' });
    expect(parseMachineQuery('NVIDIA GeForce RTX 4080 SUPER|32.0.16.1088\r\nEDGE=150.0.1.2\r\n')).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['32.0.16.1088'], edge: '150.0.1.2' });
    expect(MACHINE_PS_FIREFOX.startsWith(MACHINE_PS)).toBe(true);
    expect(MACHINE_PS_FIREFOX).toContain('FIREFOX=');
    expect(MACHINE_PS).not.toContain('FIREFOX');
  });
  it('Edge: the key is the golden key (nothing about the browser flag reaches it) and the answer carries the edge identity', async () => {
    const m = await machineInfo([], { ...common, browserVersion: async () => null });
    expect(m.browser).toEqual({ name: 'edge', version: 'Edg/158.0.4370.61' });
    expect(m.edge).toBe('Edg/158.0.4370.61');
    const two = await machineInfo([], { host: 'bench-pc', cim: async () => ({ gpus: [...MAIN.gpus], drivers: [...MAIN.drivers], edge: MAIN.edge }), env: {} });
    expect(two.fingerprint).toBe(GOLDEN.edgeMain);
  });
  it('Firefox: the version is the installed firefox.exe\'s, and NO BiDi session is opened to read it (a session before the lock could take the lab Firefox from a run in progress)', async () => {
    const opened: string[] = [];
    const m = await machineInfo(['--browser', 'firefox'], { ...common, cim: async () => ({ ...CIM, firefox: '162.0.0.8957' }) });
    expect(m.browser).toEqual({ name: 'firefox', version: '162.0.0.8957' });
    expect(m.edge).toBeNull();
    expect(m.fingerprint).toBe(machineFingerprint({ host: 'bench-pc', gpus: CIM.gpus, drivers: CIM.drivers, browser: { name: 'firefox', version: '162.0.0.8957' } }));
    expect((await machineInfo(['--browser', 'firefox', '--attach-bidi', 'ws://127.0.0.1:9400/session'], { ...common, cim: async () => ({ ...CIM, firefox: '163.0' }) })).browser.version).toBe('163.0');
    // consumer pin: the module that made the BiDi version read is gone, and machineInfo takes no seam for one
    expect(Object.keys(await import('../tools/lib/perf-browser.ts'))).not.toContain('bidiBrowserVersion');
    expect(opened).toEqual([]);
    const none = machineInfo(['--browser', 'firefox'], { ...common });
    await expect(none).rejects.toBeInstanceOf(NoFirefoxError);
    await expect(none).rejects.toBeInstanceOf(NoEdgeError); // exit 2 through the existing catch: no version, no floor
  });
  it('Firefox never asks an Edge: --attach and AC_ATTACH are ignored, and the Edge version is not in the key', async () => {
    let asked = 0;
    const withFf = (edge: string) => async () => ({ ...CIM, edge, firefox: '162.0' });
    const m = await machineInfo(['--browser', 'firefox', '--attach', 'http://127.0.0.1:9345'], { ...common, cim: withFf('Edg/158'), env: { AC_ATTACH: 'http://127.0.0.1:9345' } as NodeJS.ProcessEnv, browserVersion: async () => { asked++; return 'Edg/999'; } });
    expect(asked).toBe(0);
    expect(m.fingerprint).toBe((await machineInfo(['--browser', 'firefox'], { ...common, cim: withFf('Edg/1.0') })).fingerprint);
  });
});

describe('the lab Firefox must be the installed one (checked in the first locked session)', () => {
  it('firefoxMajor / sameFirefoxMajor compare the leading integer, whatever the rest of the format', () => {
    expect(firefoxMajor('162.0')).toBe(162);
    expect(firefoxMajor('162.0.0.8957')).toBe(162);
    expect(firefoxMajor('nonsense')).toBeNull();
    expect(firefoxMajor(undefined)).toBeNull();
    expect(sameFirefoxMajor('162.0', '162.0.0.8957')).toBe(true);
    expect(sameFirefoxMajor('161.0.1', '162.0.0.8957')).toBe(false);
    expect(sameFirefoxMajor(undefined, '162.0')).toBe(false); // unreadable is a mismatch, never a pass
    expect(sameFirefoxMajor('162.0', '')).toBe(false);
  });
  const SCN = { name: 'holtburg-town-view', pins: { degmul: 1, renderAdapt: 0 }, measure: { settleMs: 0, secs: 1, throttle: 1, motion: 'still' }, population: { mode: 'live' } } as unknown as PerfScenario;
  const req = { side: 'base', sha: 'x', index: 0, scenarios: [SCN], profile: false, pixels: false, lockWaitSecs: 5 } as SessionRequest;
  const body = (over: Record<string, unknown>, ver: string | undefined) => {
    const closes: number[] = [];
    const logs: string[] = [];
    const openFirefox: OpenFirefoxPerfSession = async () => ({ page: { evaluate: async () => null, waitForTimeout: async () => undefined }, browser: { name: 'firefox', version: ver }, timerStepUs: 20, close: async () => { closes.push(1); } });
    const deps = { browser: 'firefox', openFirefox, log: (m: string) => logs.push(m), ...over } as never;
    return { closes, logs, run: () => liveSessionBody({ req, dir: join(tmpdir(), 'ffflag-no-such-dir'), deps }) };
  };
  it('a lab Firefox of another major version than the key was built from stops the run with exit 3, after closing the session', async () => {
    const b = body({ expectFirefoxVersion: '162.0.0.8957' }, '161.0.1');
    const err = await b.run().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunStop);
    expect((err as RunStop).exitCode).toBe(3);
    expect((err as RunStop).message).toMatch(/161\.0\.1.*162\.0\.0\.8957.*perf-firefox\.ts restart/);
    expect(b.closes).toEqual([1]);
  });
  it('the same major passes the check (the run goes on to the scenarios: here to a missing build dir, which is NOT the version stop), and the session is closed once', async () => {
    const b = body({ expectFirefoxVersion: '162.0.0.8957' }, '162.0');
    const err = await b.run().then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(RunStop);
    expect(b.closes).toEqual([1]);
    expect(b.logs.join('\n')).toMatch(/browser firefox 162\.0, performance\.now\(\) step 20 us/);
    const none = body({}, '161.0'); // no expected version given (not a perf-ab key run): no comparison
    const e2 = await none.run().then(() => null, (e: unknown) => e);
    expect(e2).not.toBeInstanceOf(RunStop);
  });
  it('a log that throws still closes the session (the one BiDi session must not leak)', async () => {
    const b = body({ log: () => { throw new Error('log sink broke'); } }, '162.0');
    await expect(b.run()).rejects.toThrow('log sink broke');
    expect(b.closes).toEqual([1]);
  });
});

describe('perf-ab: the Firefox throttle refusal is wired into main, and an Edge result.json keeps its shape', () => {
  const thr = (n: number) => ({ name: 'x', measure: { throttle: n } }) as unknown as PerfScenario;
  it('laneRefusal: Firefox + throttle 4 is 64 with a line naming the scenario; Edge and an unthrottled Firefox scenario are null', () => {
    const logs: string[] = [];
    expect(laneRefusal({ browser: 'firefox' }, [thr(4)], (l) => logs.push(l))).toBe(64);
    expect(logs.join('\n')).toMatch(/x \(throttle 4\)/);
    expect(laneRefusal({ browser: 'edge' }, [thr(4)], () => undefined)).toBeNull();
    expect(laneRefusal({ browser: 'firefox' }, [thr(1)], () => undefined)).toBeNull();
  });
  it('CONSUMER PIN: main() itself returns 64 for --browser firefox on a throttled scenario, before the machine query, any build or any lock', async () => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      const code = await perfAbMain(['--base', 'a', '--cand', 'b', '--scenarios', 'throttled-fixture', '--browser', 'firefox', '--runs-dir', join(tmpdir(), 'ffflag-never-written')]);
      expect(code).toBe(64);
    } finally { console.error = orig; }
    expect(lines.join('\n')).toMatch(/throttled-fixture \(throttle 4\)/);
    expect(lines.join('\n')).not.toMatch(/machine /);
  });
  it('resultFile: an Edge run\'s result.json has no `browser` key (origin/main\'s shape); a Firefox run\'s names the browser', () => {
    const m = { host: 'jdoe-pc', gpus: ['G'], drivers: ['1'], edge: 'Edg/1' as string | null, fingerprint: 'abc', browser: { name: 'edge' as const, version: 'Edg/1' } };
    expect(Object.keys(resultFile({ verdict: 'neutral' }, m))).toEqual(['verdict', 'machine']);
    expect(resultFile({ verdict: 'neutral' }, m).machine).toEqual({ host: 'jdoe-pc', gpus: ['G'], drivers: ['1'], edge: 'Edg/1', fingerprint: 'abc' });
    const f = resultFile({ verdict: 'neutral' }, { ...m, edge: null, browser: { name: 'firefox' as const, version: '162.0.0.1' } });
    expect(f.browser).toEqual({ name: 'firefox', version: '162.0.0.1' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// signals: the real bidi-page.ts against a fake WebSocket server

describe('SIGINT / SIGTERM during a Firefox session end the BiDi session before the process exits', () => {
  let wss: WebSocketServer | undefined;
  afterEach(async () => { for (const c of wss?.clients ?? []) c.terminate(); await new Promise<void>((r) => (wss ? wss.close(() => r()) : r())); wss = undefined; });
  async function server(): Promise<{ url: string; received: string[] }> {
    const received: string[] = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    wss.on('connection', (sock) => sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as { id: number; method: string };
      received.push(m.method);
      const result = m.method === 'session.new' ? { sessionId: 's1', capabilities: { browserName: 'firefox', browserVersion: '162.0', platformName: 'windows' } }
        : m.method === 'browsingContext.getTree' ? { contexts: [{ context: 'ctx1' }] }
        : m.method === 'script.evaluate' ? { type: 'success', realm: 'r1', result: { type: 'string', value: 'false' } } : {}; // every page read answers false: the world is never entered
      sock.send(JSON.stringify({ type: 'success', id: m.id, result }));
    }));
    return { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}/session`, received };
  }
  /** A `process` stand-in. `exit` records the code and the commands the server had seen at that moment. The two host handlers are the REAL ones' re-raise rules (perf-preflight onSignal: re-raise when it is the last listener; account-lock: when it is the only one), installed BEFORE the session as in a live run. */
  function fakeProc(received: string[]) {
    const ee = new EventEmitter() as EventEmitter & { exit(code?: number): void; exited?: { code: number; seen: string[] }; reraised: string[]; order: string[] };
    ee.setMaxListeners(50);
    ee.reraised = [];
    ee.order = [];
    ee.exit = (code?: number) => { ee.exited = { code: code ?? 0, seen: [...received] }; };
    for (const sig of ['SIGINT', 'SIGTERM']) {
      // perf-preflight onSignal: counts the OTHER listeners, uninstalls itself, re-raises only when none remain.
      const pf = (): void => { ee.order.push('preflight'); const others = ee.listenerCount(sig) - 1; ee.off(sig, pf); if (others <= 0) ee.reraised.push(`preflight ${sig}`); };
      // account-lock onSig: re-raises when it is the only listener left.
      const al = (): void => { ee.order.push('account-lock'); if (ee.listenerCount(sig) === 1) { ee.off(sig, al); ee.reraised.push(`account-lock ${sig}`); } };
      ee.on(sig, pf);
      ee.on(sig, al);
    }
    return ee;
  }
  const until = async (f: () => boolean, ms = 1500): Promise<void> => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); };
  async function open(s: { url: string; received: string[] }, proc: ReturnType<typeof fakeProc>) {
    const page = await BidiGamePage.connect({ url: s.url, webSocket: (u: string) => new WsClient(u) as never, proc: proc as never, hostSignalGraceMs: 60_000 });
    const world = { page: { evaluate: async () => ({ stepUs: 20, transitions: 5 }), waitForTimeout: async () => undefined }, url: 'u', ms: 1, profileMode: 'attached', browser: { name: 'firefox', version: '162.0' }, close: () => { proc.order.push('close'); return page.close(); } } as unknown as FirefoxWorld;
    return openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: { width: 1, height: 1 }, attach: null }, { enter: async () => world, spinMs: 5, proc: proc as unknown as SignalProc });
  }
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    it(`${sig}: session.end is sent BEFORE exit(${code}), and neither the live-lock nor the account-lock handler re-raises the signal first`, async () => {
      const s = await server();
      const proc = fakeProc(s.received);
      await open(s, proc);
      expect(s.received).toContain('session.new');
      proc.emit(sig);
      await until(() => proc.exited !== undefined);
      expect(proc.exited?.code).toBe(code);
      expect(proc.exited?.seen).toContain('session.end'); // ended first
      expect(proc.reraised).toEqual([]); // our listener stayed counted, so the others left the exit to it
      expect(proc.order[0]).toBe('close'); // and, prepended, the close was STARTED before the lock handlers ran (they release the live lock and the account claim)
    });
  }
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    it(`${sig} DURING THE LOGIN (the real enterWorldFirefox polling for the world): session.end before exit(${code})`, async () => {
      const s = await server();
      const proc = fakeProc(s.received);
      const enter: NonNullable<Parameters<typeof openFirefoxPerfSession>[1]>['enter'] = (opts) => enterWorldFirefox({ ...opts, attach: s.url, timeoutMs: 20_000, pollMs: 20 }, {
        env: {} as NodeJS.ProcessEnv, claim: async () => null, log: () => undefined, error: () => undefined, exit: () => undefined,
        connect: async (o) => {
          const page = await BidiGamePage.connect({ ...o, webSocket: (u: string) => new WsClient(u) as never, proc: proc as never, hostSignalGraceMs: 60_000 });
          const baseClose = page.close.bind(page);
          page.close = () => { proc.order.push('close'); return baseClose(); }; // enterWorldFirefox wraps this: the order shows when the session's close STARTED
          return page;
        },
      });
      const opening = openFirefoxPerfSession({ url: 'http://localhost:3000/?ace&account=jdoe', cb: 'c', viewport: { width: 1, height: 1 }, attach: null }, { enter, spinMs: 5, proc: proc as unknown as SignalProc });
      const settled = opening.then(() => 'returned', (e: Error) => `threw ${e.message}`);
      await until(() => s.received.filter((m) => m === 'script.evaluate').length >= 2); // inside the world poll: the login is under way
      const early = await Promise.race([settled, new Promise<string>((r) => setTimeout(() => r('still logging in'), 50))]);
      expect(early, `received: ${s.received.join(',')}`).toBe('still logging in');
      expect(proc.exited).toBeUndefined();
      proc.emit(sig);
      await until(() => proc.exited !== undefined);
      expect(proc.exited?.code).toBe(code);
      expect(proc.exited?.seen).toContain('session.end');
      expect(proc.reraised).toEqual([]);
      expect(proc.order[0]).toBe('close');
      await settled; // the interrupted login ends (its session is gone); it must not hang or leave an unhandled rejection
    });
  }
  it('the session\'s close() removes the listeners (a later signal is not ours) and the refusal paths remove them too', async () => {
    const s = await server();
    const proc = fakeProc(s.received);
    const base = proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM');
    const session = await open(s, proc);
    expect(proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM')).toBeGreaterThan(base + 1); // ours (and bidi's guard) are in
    await session.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM')).toBe(base);
    proc.emit('SIGTERM');
    expect(proc.exited).toBeUndefined();
    // refusal: a too-coarse clock
    const s2 = await server();
    const proc2 = fakeProc(s2.received);
    const base2 = proc2.listenerCount('SIGINT');
    const page = await BidiGamePage.connect({ url: s2.url, webSocket: (u: string) => new WsClient(u) as never, proc: proc2 as never });
    const world = { page: { evaluate: async () => ({ stepUs: 1000, transitions: 5 }), waitForTimeout: async () => undefined }, browser: { name: 'firefox', version: '162.0' }, close: () => page.close() } as unknown as FirefoxWorld;
    await expect(openFirefoxPerfSession({ url: 'u', cb: 'c', viewport: { width: 1, height: 1 } }, { enter: async () => world, spinMs: 5, proc: proc2 as unknown as SignalProc })).rejects.toMatchObject({ exitCode: 3 });
    await new Promise((r) => setTimeout(r, 20));
    expect(proc2.listenerCount('SIGINT')).toBe(base2);
  });
});
