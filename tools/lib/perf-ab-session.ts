/**
 * The LIVE session runner behind perf-ab: one browser session against one cached build, all requested scenarios after ONE login.
 *
 * Per session: take the live-stack lock then preflight (perf-preflight runLive: lock FIRST, so a long lock wait cannot make the idle reading stale; a
 * skip mid-run stops the whole run), point the static server at the build, log in as the perf account (game-session enterWorld, the same call
 * perf-ablate and perf-world-reset make), then for each scenario: gotoScenarioTask (the one pin implementation), settle the population and fingerprint
 * it, record the window with the frame recorder (primary metric = per-frame WORK time, never the rAF interval), and, in the first session of an arm,
 * the CPU profile window (symbolicated from the build's own sourcemaps) and the frozen masked pixel capture. The recorder window and the profile
 * window are separate: sampling perturbs timing.
 *
 * This file is composition over merged, separately tested pieces (perf-scenario, perf-frame-recorder, perf-profile-lib, population, perf-pixels,
 * perf-preflight, game-session) plus the browser. The browser part (`liveSessionBody`) has no unit test: its first run is perf-ab's first live run, which the
 * orchestrator does. The runner around it (lock + preflight options per session, AC_BASE set and restored, errors) is tested through the `body` and `runLive` seams. The session URL is a pure,
 * tested function (`sessionGameUrl`). Verified live: on the night of 2026-12-04/05 a static production build, given `?debug=1` (see `sessionGameUrl`), loaded game files through the
 * DreamWeave import, entered the world on the local stack and measured four candidates through this runner (night report 2026-12-05, kept under the
 * owner's perf-lab nights folder, not in git). `--serve dev` is the plan's fallback and is not implemented.
 */
import { type Page } from 'playwright';
import { DEFAULT_MIN_ABS, comparable, fingerprint, readPopulationTask, settlePopulation, type Fingerprint } from './population.ts';
import {
  installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type FrameRecording,
} from './perf-frame-recorder.ts';
import { Symbolicator, captureProfile, selfMsPerFrame } from './perf-profile-lib.ts';
import { capturePixels, encodeCapture } from './perf-pixels.ts';
import { gotoFailureText, gotoScenarioTask, needsLocalOnly, type GotoResult, type PerfPage, type PerfScenario } from './perf-scenario.ts';
import { CrowdSpawnError, CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdIfAny, hasCrowd, spawnCrowdTask, type CrowdCleanupResult, type CrowdSpawnResult } from './crowd-spawn.ts';
import { runLive, type LockOpts, type PreflightOpts } from './perf-preflight.ts';
import type { OpenFirefoxPerfSession } from './perf-session-firefox.ts';
import { BrowserSessionError, PROFILE_UNAVAILABLE_FIREFOX, sameFirefoxMajor, type BrowserName } from './perf-browser.ts';
import {
  DEFAULT_POP_RADIUS_M, DEFAULT_POP_TOLERANCE_PCT, PROFILE_WINDOW_S, RunStop, seriesOfFrames,
  type SessionRequest, type SessionRun, type SessionRunner, type SessionScenarioData,
} from './perf-ab-lib.ts';

export interface LiveRunnerDeps {
  /** Directory of the cached build for a sha (built before the first session). */
  buildDirOf: (sha: string) => string;
  /** Serve this directory from now on. */
  setServerRoot: (dir: string) => void;
  /** The static server's origin, e.g. http://127.0.0.1:3290/ */
  serverUrl: () => string;
  /** The perf account login and an attached muted Edge (game-session's sessionArgs) are the caller's environment. */
  log: (s: string) => void;
  /** Extra preflight / lock options, read at each session (the CLI needs the static server's port, known only after it starts). */
  live?: () => PreflightOpts & LockOpts;
  /** `--browser` (default edge). `firefox`: each session logs in to the lab Firefox over BiDi (perf-session-firefox.ts), with no CPU throttle and no CPU profile. */
  browser?: BrowserName;
  /** The lab Firefox's BiDi endpoint (`--attach-bidi` / AC_ATTACH_BIDI); absent = the lab default. Only read in a Firefox run. */
  attachBidi?: string;
  /** The installed firefox.exe's version the floor key was built from (perf-ab machineInfo). A Firefox session whose lab Firefox has a different MAJOR version stops the run with exit 3. Absent = no check. */
  expectFirefoxVersion?: string;
  /** Test seam: the Firefox lane's session opener (default perf-session-firefox's openFirefoxPerfSession). */
  openFirefox?: OpenFirefoxPerfSession;
  /** Test seams: the browser part of a session, and the lock-then-preflight wrapper (default perf-preflight runLive). */
  body?: (a: SessionBodyArgs) => Promise<SessionRun>;
  runLive?: typeof runLive;
}

const asPerfPage = (page: Page): PerfPage => ({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) });

async function setThrottle(page: Page, rate: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Emulation.setCPUThrottlingRate', { rate }); } finally { await cdp.detach().catch(() => undefined); }
}

/**
 * Whether the population changed while the recorder ran: the fingerprint taken right after the window against the one taken before it, by the same
 * rule the cross-session gate uses (perf-ab-lib: the scenario's own tolerance, the expected wcids must not vanish). An unreadable end fingerprint
 * counts as drift (nothing says the scene held). No `before` = nothing to compare (the session gate already drops a scenario without a fingerprint).
 * Applies to EVERY scenario: a wandering crowd, a despawning lifespan or a stranger arriving all change what the frames drew.
 */
export function populationDriftOf(before: Fingerprint | null, after: Fingerprint | null, s: Pick<PerfScenario, 'population'>): string[] {
  if (!before) return [];
  if (!after) return ['the population could not be read after the recorder window'];
  return comparable(before, after, s.population.expect?.tolerancePct ?? DEFAULT_POP_TOLERANCE_PCT, DEFAULT_MIN_ABS, Object.keys(s.population.expect?.byWcid ?? {})).reasons;
}

/** The pause before the confirming read when the post-window fingerprint differs (a creature momentarily out of view is not drift). */
export const DRIFT_CONFIRM_GAP_MS = 1500;

/**
 * The drift verdict for a recorder window: read the end fingerprint; when it differs from `before`, wait DRIFT_CONFIRM_GAP_MS and read ONCE more, and flag
 * drift only if that still differs (an expected wcid that is gone for one read, a scenario like town-40fps that expects 8 wcids at exactly 1 each, must not
 * drop a healthy session). Returns the confirming read's fingerprint as `after`. `readAfter` answers null when the population cannot be read.
 */
export async function confirmedWindowDrift(
  before: Fingerprint | null, readAfter: () => Promise<Fingerprint | null>, s: Pick<PerfScenario, 'population'>, sleep: (ms: number) => Promise<void>, gapMs: number = DRIFT_CONFIRM_GAP_MS,
): Promise<{ drift: string[]; after: Fingerprint | null }> {
  const first = await readAfter();
  if (populationDriftOf(before, first, s).length === 0) return { drift: [], after: first };
  await sleep(gapMs);
  const second = await readAfter();
  return { drift: populationDriftOf(before, second, s), after: second };
}

/**
 * Refuse a session that would spawn a crowd anywhere but the LOCAL server: when any scenario has population.spawn, the game URL must pass
 * assertLocalCrowdTarget (loopback bridge, no override; an attached browser is fine, the page's own connection is checked after the login by
 * gotoScenarioTask). Called before enterWorld. Throws RunStop(3).
 */
export function guardCrowdSession(scenarios: readonly PerfScenario[], url: string): void {
  if (!scenarios.some(needsLocalOnly)) return;
  try { assertLocalCrowdTarget(url); } catch (e) {
    if (e instanceof CrowdTargetError) throw new RunStop(3, `refused: ${e.message}`);
    throw e;
  }
}

/**
 * What only a CDP browser can do: CPU throttle and a CPU profile. The Edge session passes them (`edgeHooks`); the Firefox lane passes none, so a throttled scenario is
 * refused (perf-ab refuses it earlier, with exit 64, before any lock) and the profile is recorded as unavailable.
 */
export interface CdpHooks {
  setThrottle(rate: number): Promise<void>;
  captureProfile(opts: { ms: number; throttle: number }): ReturnType<typeof captureProfile>;
}

export const edgeHooks = (page: Page): CdpHooks => ({
  setThrottle: (rate) => setThrottle(page, rate),
  captureProfile: (o) => captureProfile(page, o),
});

/** What a Firefox session adds to every scenario's context (the timer step the check measured, microseconds). Absent for Edge, so an Edge result is unchanged. */
export interface SessionExtras { timerStepUs?: number }

export async function measureScenario(page: PerfPage, s: PerfScenario, req: SessionRequest, symbolicator: Symbolicator, log: (m: string) => void, cdp?: CdpHooks, extras: SessionExtras = {}): Promise<SessionScenarioData> {
  const pp = page;
  let went: GotoResult;
  let spawned: CrowdSpawnResult | null = null;
  try {
    went = await gotoScenarioTask(pp, s, hasCrowd(s) ? { spawn: async (p, sc) => { spawned = await spawnCrowdTask(p, sc, { log: (m) => log(`[perf-ab] ${m}`) }); return spawned; } } : {});
  } catch (e) {
    if (e instanceof CrowdSpawnError) throw new RunStop(3, `${s.name}: the spawn step failed: ${e.message}`);
    if (e instanceof CrowdTargetError) throw new RunStop(3, `${s.name}: refused: ${e.message}`);
    throw e;
  }
  const { arrived, report } = went;
  if (!arrived || !report) throw new RunStop(3, `${s.name}: ${gotoFailureText(went)}`);
  if (!report.held) throw new RunStop(3, `${s.name}: a pin did not hold (${report.checks.filter((c) => !c.ok).map((c) => c.pin).join(', ')})`);
  const radius = s.population.expect?.radiusM ?? DEFAULT_POP_RADIUS_M;
  const settled = await settlePopulation({
    read: async () => { const p = await readPopulationTask(pp); if (!p.center) throw new Error('no player position'); return fingerprint(p.objects, p.center, radius); },
    sleep: (ms) => page.waitForTimeout(ms),
    timeoutMs: 60_000,
  });
  // The recorder window: throttle applies only when the scenario asks for it.
  if (s.measure.throttle > 1 && !cdp) throw new RunStop(64, `${s.name}: measure.throttle ${s.measure.throttle} needs CDP CPU throttling, which this browser does not have (the Firefox lane refuses such a scenario before the run)`);
  if (s.measure.throttle > 1) await cdp!.setThrottle(s.measure.throttle);
  let rec: FrameRecording | null;
  try {
    await page.evaluate(installFrameRecorderTask());
    await page.evaluate(resetFrameRecorderTask());
    await page.waitForTimeout(s.measure.secs * 1000);
    rec = (await page.evaluate(readFrameRecorderTask())) as FrameRecording | null;
    await page.evaluate(uninstallFrameRecorderTask());
  } finally {
    if (s.measure.throttle > 1) await cdp?.setThrottle(1).catch(() => undefined);
  }
  if (!rec || rec.frames.length === 0) throw new RunStop(3, `${s.name}: the frame recorder recorded no frames`);
  // One more fingerprint now the window is over: a crowd that wandered off, expired (lifespan) or was joined by a stranger while it recorded is a different scene.
  const readAfter = async (): Promise<Fingerprint | null> => { try { const p = await readPopulationTask(pp); return p.center ? fingerprint(p.objects, p.center, radius) : null; } catch { return null; /* unreadable = drift, below */ } };
  const { drift: populationDrift, after } = await confirmedWindowDrift(settled.fingerprint, readAfter, s, (ms) => page.waitForTimeout(ms));
  if (populationDrift.length) log(`[perf-ab] ${s.name}: the population drifted during the recorder window (${populationDrift.join('; ')}); the scenario is marked drifted`);
  const crowd = spawned as CrowdSpawnResult | null;
  const data: SessionScenarioData = {
    ...seriesOfFrames(rec.frames), fingerprint: settled.fingerprint, ...(populationDrift.length ? { populationDrift } : {}),
    context: {
      ...rec.context, populationSettled: settled.settled, frames: rec.frames.length, ...(after ? { populationEndTotal: after.total } : {}), ...(extras.timerStepUs !== undefined ? { timerStepUs: extras.timerStepUs } : {}),
      ...(crowd ? { crowd: { planned: crowd.planned, spawned: crowd.spawned, spawnMs: crowd.ms, lifespanS: crowd.lifespanS ?? null } } : {}),
    },
  };
  if (req.profile && !cdp) {
    data.profile = PROFILE_UNAVAILABLE_FIREFOX; // the Firefox lane: no CDP, so no CPU profile (a Gecko profile needs its own parser and symbolicator: a follow-up)
  } else if (req.profile && cdp) {
    const cap = await cdp.captureProfile({ ms: PROFILE_WINDOW_S * 1000, throttle: s.measure.throttle });
    data.profile = Object.fromEntries(selfMsPerFrame(cap.profile, cap.frames, { symbolicator }));
    if (!symbolicator.hasMaps) log(`[perf-ab] ${s.name}: no sourcemaps found in the build: profile keys are minified names`);
  }
  if (req.pixels) data.pixels = encodeCapture(await capturePixels(pp, s));
  return data;
}

export interface SessionBodyArgs {
  req: SessionRequest;
  dir: string;
  deps: LiveRunnerDeps;
}

/**
 * The URL one live session loads from the static server: the perf account's login URL plus the first scenario's pins (degmul, renderAdapt), `diag=1`
 * (unless a `--param` says otherwise) and the user's `--param`s.
 *
 * `debug=1` is REQUIRED here. The static server serves a production-shaped build (VITE_ACJS_URL_OVERRIDES=1), and such a build installs `window.__ac` /
 * `window.acDebug` only with `?debug` on the URL (packages/renderer/src/utils/debugTools.ts debugToolsEnabled; the Vite dev server installs them always,
 * which is why perf-ablate and gfx-ab never needed the param). Without it the player DOES enter the world, but game-session's enterWorld and
 * importDreamWeaveFilesIfRequested wait for `window.__ac` that never appears: "never entered world within 360 s" on the first session, then "neither the
 * first-run screen nor window.__ac appeared within 120 s" on every later one (the perf-lab night of 2026-12-04 measured nothing). It goes BEFORE the user's
 * `--param`s so one can still override the URL text, but `--param debug=0` does NOT turn the globals off: the page's gate is
 * `new URLSearchParams(search).has('debug')` (debugTools.ts), so the key's mere presence enables them whatever its value. There is no way to measure a
 * static build without the globals, and none is needed: the dev server always had them, so both arms carry the same cost.
 */
export async function sessionGameUrl(first: Pick<PerfScenario, 'pins'>, env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, ownFilesBootParams, paramArgs, withToolDiagnostics } = await import('./game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'perf-ab', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(first.pins.degmul)], ['renderAdapt', String(first.pins.renderAdapt)], ...ownFilesBootParams(env), ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'perf-ab', params, env });
}

/** The browser part of one live session (login, scenarios, captures). Overridable in `LiveRunnerDeps.body` so the runner's lock, env and ports handling is testable without a browser. */
export async function liveSessionBody({ req, dir, deps }: SessionBodyArgs): Promise<SessionRun> {
  const t0 = Date.now();
  const url = await sessionGameUrl(req.scenarios[0]);
  guardCrowdSession(req.scenarios, url);
  let perfPage: PerfPage, closeSession: () => Promise<void>, hooks: CdpHooks | undefined, extras: SessionExtras = {}, firefox: { version: string | undefined } | null = null;
  if (deps.browser === 'firefox') {
    // The lab Firefox over BiDi: no Playwright page, no CDP (no throttle, no profile). A refused session (the timer check, a held or silent lab Firefox) stops the run with its perf-lab code.
    const openFirefoxPerfSession = deps.openFirefox ?? (await import('./perf-session-firefox.ts')).openFirefoxPerfSession;
    try {
      const ff = await openFirefoxPerfSession({ url, cb: 'perf-ab', viewport: { width: 1568, height: 775 }, attach: deps.attachBidi });
      perfPage = ff.page; closeSession = ff.close; extras = { timerStepUs: ff.timerStepUs }; firefox = { version: ff.browser.version };
    } catch (e) {
      if (e instanceof BrowserSessionError) throw new RunStop(e.exitCode, e.message);
      throw e;
    }
  } else {
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-ab', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    perfPage = asPerfPage(page); hooks = edgeHooks(page); closeSession = async () => { await browser.close().catch(() => undefined); };
  }
  try {
    // Everything that can throw after the session opened is inside this try, so the finally below always ends it (a throwing `log` used to leak the one BiDi session).
    if (firefox) {
      deps.log(`[perf-ab] browser firefox ${firefox.version ?? '(version unknown)'}, performance.now() step ${extras.timerStepUs?.toFixed(0)} us`);
      // The floor key carries the INSTALLED firefox.exe's version (read before the lock, perf-ab machineInfo). The lab Firefox that answered must be that install: a lab Firefox
      // started before an update still runs the old build, and its numbers would land in the new version's floor.
      if (deps.expectFirefoxVersion && !sameFirefoxMajor(firefox.version, deps.expectFirefoxVersion)) {
        throw new RunStop(3, `the lab Firefox reports version ${firefox.version ?? '(none)'} but the installed firefox.exe is ${deps.expectFirefoxVersion} (major versions differ): the floor key would name a browser that did not measure. Restart the lab Firefox (perf-firefox.ts restart) and rerun`);
      }
    }
    const symbolicator = Symbolicator.fromDir(dir);
    const scenarios: Record<string, SessionScenarioData> = {};
    for (const s of req.scenarios) {
      try { scenarios[s.name] = await measureScenario(perfPage, s, req, symbolicator, deps.log, hooks, extras); }
      // A scenario with population.spawn: its crowd goes at the end of ITS measurement (also when the measurement threw), before the next scenario or the logout.
      finally {
        const cleaned: CrowdCleanupResult | null = await cleanupCrowdIfAny(perfPage, s, (m) => deps.log(`[perf-ab] ${m}`));
        const ctx = scenarios[s.name]?.context;
        if (cleaned && ctx && typeof ctx.crowd === 'object' && ctx.crowd) (ctx.crowd as Record<string, unknown>).cleanupMs = cleaned.ms;
      }
    }
    return { scenarios, wallMs: Date.now() - t0, note: { side: req.side, index: req.index, sha: req.sha } };
  } finally {
    await closeSession();
  }
}

/**
 * Run `fn` with AC_BASE pointing at the static server (game-session's gameUrl reads it) and put AC_BASE back afterwards, whatever happens. It must be restored:
 * the preflight's own-port list (perf-ablate ownPorts) reads AC_BASE as the GAME STACK's port, so a leftover static-server URL from session 1 made
 * session 2's preflight exclude the static port instead of the stack port (a Vite stack on 3215 then showed as busy and the run skipped).
 */
export async function withAcBase<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'AC_BASE');
  const prev = process.env.AC_BASE;
  process.env.AC_BASE = url;
  try { return await fn(); } finally { if (had) process.env.AC_BASE = prev; else delete process.env.AC_BASE; }
}

/** The live SessionRunner: one login per call, under the live-stack lock and a fresh preflight. */
export function makeLiveSessionRunner(deps: LiveRunnerDeps): SessionRunner {
  const body = deps.body ?? liveSessionBody;
  const runLiveFn = deps.runLive ?? runLive;
  return async (req: SessionRequest): Promise<SessionRun> => {
    let out: SessionRun | undefined;
    let thrown: unknown;
    // `live()` is read HERE, before the session sets AC_BASE, so it sees the caller's own environment (the stack's port) on every session.
    const code = await runLiveFn(async () => {
      const dir = deps.buildDirOf(req.sha);
      deps.setServerRoot(dir);
      try {
        out = await withAcBase(deps.serverUrl(), () => body({ req, dir, deps }));
        return 0;
      } catch (e) { thrown = e; return 1; }
    }, { ...(deps.live?.() ?? {}), waitSecs: req.lockWaitSecs });
    if (thrown) throw thrown;
    if (code !== 0 || !out) throw new RunStop(code, code === 10 ? 'the preflight skipped (the owner is active, or the stack is busy): see the reasons above' : `the live session did not run (exit ${code})`);
    return out;
  };
}
