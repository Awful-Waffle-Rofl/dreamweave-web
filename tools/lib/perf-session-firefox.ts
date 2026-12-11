/**
 * perf-session-firefox - the ONE way perf-ablate, perf-ab and gl-call-census open a session in the lab Firefox (Firefox lane design, Step 4).
 *
 * `enterWorldFirefox` (game-session-firefox.ts) logs the lab Firefox into the world over BiDi; this adds what the perf tools need on top, once, so the three tools cannot differ:
 *  - the failure mapping: `FirefoxEnterError` (3 = the lab Firefox does not answer, 10 = another client holds its one BiDi session, 2 = anything else) becomes a
 *    `BrowserSessionError` carrying the perf-lab exit code (the page, if any, is already closed);
 *  - the TIMER CHECK, right after the world is entered and on the game's own page: a ~150 ms spin reads performance.now() and the smallest step must be at most 100 us.
 *    Over that means the lab profile lost `privacy.reduceTimerPrecision=false` (players' Firefox rounds to 1 ms, and the median estimator cannot see an effect under the
 *    clock step), so the session is CLOSED and refused with exit 3. The measured step is returned for the result (`timerStepUs`);
 *  - the identity `{name: 'firefox', version}` from `session.new`.
 *
 * The page it returns is a BiDi `PerfPage`: `evaluate` and `waitForTimeout` only. It has no CDP, so there is no throttle and no CPU profile in this lane (perf-browser.ts).
 */
import { FirefoxEnterError, enterWorldFirefox, type EnterFirefoxDeps, type EnterFirefoxOptions, type FirefoxWorld } from './game-session-firefox.ts';
import { BrowserSessionError, judgeTimerStep, measureTimerStep, type BrowserIdentity } from './perf-browser.ts';
import type { PerfPage } from './perf-scenario.ts';

export interface FirefoxPerfSession {
  page: PerfPage;
  browser: BrowserIdentity;
  /** The smallest step of performance.now() seen in the check, in microseconds (at most TIMER_STEP_MAX_US, or the session would have been refused). */
  timerStepUs: number;
  /** Ends the BiDi session (the one thing that frees the lab Firefox for the next client) and releases the account claim. Idempotent. */
  close(): Promise<void>;
}

export interface OpenFirefoxPerfOptions {
  url: string;
  /** Cache-buster tag, one per tool (`perf-ablate`, `perf-ab`, `gl-census`). */
  cb: string;
  viewport: { width: number; height: number };
  /** The lab Firefox's BiDi endpoint (`--attach-bidi` / AC_ATTACH_BIDI); absent = enterWorldFirefox's own default. */
  attach?: string | null;
}

/**
 * The Firefox lane's wait limits, far shorter than the Edge lane's (Edge keeps its own, unchanged: 120 s screen, 30 min import, 180 s stall, 360 s world). Sized so a whole
 * live smoke (`timeout -k 30 480`, first-run import included) FAILS inside its budget instead of being killed by it; each value is an upper bound on a healthy run:
 *  - `importAppearMs` 45 s: the first-run screen (or the engine) must show after the page loads; a cold Vite transform of the game is the slow case.
 *  - `importStallMs` 60 s: the import fails when its progress line has not changed for 60 s. The line moves every 8 MB chunk, so a live copy never sits that long (Edge: 180 s).
 *  - `importTimeoutMs` 240 s: the whole import. The four dats are about 1.4 GB: even at 10 MB/s that is 140 s, so 240 s keeps a slow disk alive and a hang bounded.
 *    `AC_DW_IMPORT_TIMEOUT_MS` still overrides it, for a slow machine.
 *  - `worldTimeoutMs` 90 s: login to world entry AFTER the import (Edge: 360 s). One phantom-session reload at 45 s (`reloadEveryMs`) leaves it a second 45 s try.
 * Worst case before the first slice: 2 s preflight + 45 + 240 + 90 = about 380 s, so a run that fails at every cap still ends, session closed, before 480 s.
 */
export const FIREFOX_PERF_LIMITS = { importAppearMs: 45_000, importStallMs: 60_000, importTimeoutMs: 240_000, worldTimeoutMs: 90_000, reloadEveryMs: 45_000 } as const;

/** The slice of `process` the signal hooks use (a test passes an EventEmitter-backed fake). `prependListener` makes ours run BEFORE the other handlers. */
export interface SignalProc {
  on(event: string, handler: (...args: any[]) => void): unknown;
  prependListener?(event: string, handler: (...args: any[]) => void): unknown;
  off(event: string, handler: (...args: any[]) => void): unknown;
  exit(code?: number): unknown;
}

/** Test seams: the world entry (default enterWorldFirefox) and its own deps. */
export interface OpenFirefoxPerfDeps {
  enter?: (opts: EnterFirefoxOptions, deps?: EnterFirefoxDeps) => Promise<FirefoxWorld>;
  enterDeps?: EnterFirefoxDeps;
  /** The timer check's page spin, ms (default TIMER_SPIN_MS). */
  spinMs?: number;
  /** Default: the real `process`. */
  proc?: SignalProc;
}

/** The shape the tools call (and a test replaces): `openFirefoxPerfSession`'s own. */
export type OpenFirefoxPerfSession = (o: OpenFirefoxPerfOptions, d?: OpenFirefoxPerfDeps) => Promise<FirefoxPerfSession>;

/**
 * SIGINT / SIGTERM while a session is open (Ctrl-C, `sim cancel`, a `timeout` kill): end the BiDi session, THEN exit 130 / 143. Without this the process dies with
 * the socket open and the lab Firefox keeps its one session, so the next run is refused as "held" until someone restarts it (bidi-page.ts: a dropped socket does not free it).
 *
 * Why this file owns it, and why the listener is a persistent PREPENDED one (not `once`): the live-lock handler (perf-preflight's `onSignal`) and the account-lock handler
 * each re-raise the signal, killing the process, when no OTHER listener for it remains. A once-listener is removed before they run, so they would see none and kill the process
 * mid-close; a persistent one stays counted until it exits, so they leave the exit to it. Prepended so it starts first. bidi-page's own guard also sees a host listener and only
 * arms a fallback timer. Removed again by the returned `close()` and on every refusal path.
 */
function hookSignals(proc: SignalProc, closeWorld: () => Promise<void>): () => void {
  let fired = false;
  const hooks: Array<[string, () => void]> = [];
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const fn = (): void => {
      if (fired) return;
      fired = true;
      void closeWorld().catch(() => undefined).finally(() => proc.exit(code));
    };
    (proc.prependListener ?? proc.on).call(proc, sig, fn);
    hooks.push([sig, fn]);
  }
  return () => { for (const [sig, fn] of hooks) proc.off(sig, fn); hooks.length = 0; };
}

export async function openFirefoxPerfSession(o: OpenFirefoxPerfOptions, d: OpenFirefoxPerfDeps = {}): Promise<FirefoxPerfSession> {
  const enter = d.enter ?? enterWorldFirefox;
  const proc = d.proc ?? (process as unknown as SignalProc);
  const importTimeoutMs = Number((d.enterDeps?.env ?? process.env).AC_DW_IMPORT_TIMEOUT_MS) || FIREFOX_PERF_LIMITS.importTimeoutMs;
  // The signal hook goes in as soon as the BiDi page exists (enterWorldFirefox's `onPage`), not after the login: the login wait is up to 360 s of a session that is already open.
  let unhook: () => void = () => undefined;
  let hooked = false;
  let world: FirefoxWorld;
  try {
    world = await enter({ url: o.url, cb: o.cb, role: 'perf', needsStaff: true, viewport: o.viewport, importAppearMs: FIREFOX_PERF_LIMITS.importAppearMs, importStallMs: FIREFOX_PERF_LIMITS.importStallMs, importTimeoutMs, timeoutMs: FIREFOX_PERF_LIMITS.worldTimeoutMs, reloadEveryMs: FIREFOX_PERF_LIMITS.reloadEveryMs, ...(o.attach ? { attach: o.attach } : {}), onPage: (close) => { hooked = true; unhook = hookSignals(proc, close); } }, d.enterDeps);
  } catch (e) {
    unhook(); // enter closed the session itself on a failure
    if (e instanceof FirefoxEnterError) throw new BrowserSessionError(e.message, e.exitCode);
    throw e;
  }
  if (!hooked) unhook = hookSignals(proc, () => world.close()); // an `enter` that never calls onPage (a test's fake): hook after the login, the old window
  const refuse = async (why: string): Promise<never> => { unhook(); await world.close().catch(() => undefined); throw new BrowserSessionError(why, 3); };
  let step;
  try { step = await measureTimerStep(world.page, d.spinMs); } catch (e) {
    unhook();
    await world.close().catch(() => undefined); // a failed check still ends the session first (Firefox allows one)
    throw e;
  }
  const verdict = judgeTimerStep(step);
  if (!verdict.ok || step.stepUs === null) return refuse(verdict.why ?? 'timer check failed');
  return { page: world.page, browser: { name: 'firefox', version: world.browser.version }, timerStepUs: step.stepUs, close: async () => { unhook(); await world.close(); } };
}
