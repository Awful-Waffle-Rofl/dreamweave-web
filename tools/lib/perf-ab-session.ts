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
 * perf-preflight, game-session) plus the browser. It has no unit test of its own: its first run is perf-ab's first live run, which the orchestrator
 * does. Verified by reading, not by execution: that a static production build loads game files through the DreamWeave import on the local stack
 * (the plan's "static serving unproven" risk). `--serve dev` is the plan's fallback and is not implemented.
 */
import { type Page } from 'playwright';
import { fingerprint, readPopulationTask, settlePopulation } from './population.ts';
import {
  installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type FrameRecording,
} from './perf-frame-recorder.ts';
import { Symbolicator, captureProfile, selfMsPerFrame } from './perf-profile-lib.ts';
import { capturePixels, encodeCapture } from './perf-pixels.ts';
import { gotoScenarioTask, type PerfPage, type PerfScenario } from './perf-scenario.ts';
import { runLive, type LockOpts, type PreflightOpts } from './perf-preflight.ts';
import {
  DEFAULT_POP_RADIUS_M, PROFILE_WINDOW_S, RunStop, seriesOfFrames,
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
}

const asPerfPage = (page: Page): PerfPage => ({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) });

async function setThrottle(page: Page, rate: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Emulation.setCPUThrottlingRate', { rate }); } finally { await cdp.detach().catch(() => undefined); }
}

async function measureScenario(page: Page, s: PerfScenario, req: SessionRequest, symbolicator: Symbolicator, log: (m: string) => void): Promise<SessionScenarioData> {
  const pp = asPerfPage(page);
  const { arrived, report } = await gotoScenarioTask(pp, s);
  if (!arrived || !report) throw new RunStop(3, `${s.name}: the teleport never reached its target cell and position`);
  if (!report.held) throw new RunStop(3, `${s.name}: a pin did not hold (${report.checks.filter((c) => !c.ok).map((c) => c.pin).join(', ')})`);
  const radius = s.population.expect?.radiusM ?? DEFAULT_POP_RADIUS_M;
  const settled = await settlePopulation({
    read: async () => { const p = await readPopulationTask(pp); if (!p.center) throw new Error('no player position'); return fingerprint(p.objects, p.center, radius); },
    sleep: (ms) => page.waitForTimeout(ms),
    timeoutMs: 60_000,
  });
  // The recorder window: throttle applies only when the scenario asks for it.
  if (s.measure.throttle > 1) await setThrottle(page, s.measure.throttle);
  let rec: FrameRecording | null;
  try {
    await page.evaluate(installFrameRecorderTask());
    await page.evaluate(resetFrameRecorderTask());
    await page.waitForTimeout(s.measure.secs * 1000);
    rec = (await page.evaluate(readFrameRecorderTask())) as FrameRecording | null;
    await page.evaluate(uninstallFrameRecorderTask());
  } finally {
    if (s.measure.throttle > 1) await setThrottle(page, 1).catch(() => undefined);
  }
  if (!rec || rec.frames.length === 0) throw new RunStop(3, `${s.name}: the frame recorder recorded no frames`);
  const data: SessionScenarioData = { ...seriesOfFrames(rec.frames), fingerprint: settled.fingerprint, context: { ...rec.context, populationSettled: settled.settled, frames: rec.frames.length } };
  if (req.profile) {
    const cap = await captureProfile(page, { ms: PROFILE_WINDOW_S * 1000, throttle: s.measure.throttle });
    data.profile = Object.fromEntries(selfMsPerFrame(cap.profile, cap.frames, { symbolicator }));
    if (!symbolicator.hasMaps) log(`[perf-ab] ${s.name}: no sourcemaps found in the build: profile keys are minified names`);
  }
  if (req.pixels) data.pixels = encodeCapture(await capturePixels(pp, s));
  return data;
}

/** The live SessionRunner: one login per call, under the live-stack lock and a fresh preflight. */
export function makeLiveSessionRunner(deps: LiveRunnerDeps): SessionRunner {
  return async (req: SessionRequest): Promise<SessionRun> => {
    let out: SessionRun | undefined;
    let thrown: unknown;
    const code = await runLive(async () => {
      const t0 = Date.now();
      const dir = deps.buildDirOf(req.sha);
      deps.setServerRoot(dir);
      const { closeOwnPageWithBrowser, enterWorld, gameUrl, paramArgs, sessionArgs, withToolDiagnostics } = await import('./game-session.ts');
      process.env.AC_BASE = deps.serverUrl();
      const first = req.scenarios[0];
      const base = gameUrl({ role: 'perf', cb: 'perf-ab', params: [] });
      const params = withToolDiagnostics(base, [['degmul', String(first.pins.degmul)], ['renderAdapt', String(first.pins.renderAdapt)], ...paramArgs()]);
      const url = gameUrl({ role: 'perf', cb: 'perf-ab', params });
      const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-ab', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
      closeOwnPageWithBrowser(browser, page);
      try {
        const symbolicator = Symbolicator.fromDir(dir);
        const scenarios: Record<string, SessionScenarioData> = {};
        for (const s of req.scenarios) scenarios[s.name] = await measureScenario(page, s, req, symbolicator, deps.log);
        out = { scenarios, wallMs: Date.now() - t0, note: { side: req.side, index: req.index, sha: req.sha } };
        return 0;
      } catch (e) { thrown = e; return 1; } finally {
        await browser.close().catch(() => undefined);
      }
    }, { ...(deps.live?.() ?? {}), waitSecs: req.lockWaitSecs });
    if (thrown) throw thrown;
    if (code !== 0 || !out) throw new RunStop(code, code === 10 ? 'the preflight skipped (the owner is active, or the stack is busy): see the reasons above' : `the live session did not run (exit ${code})`);
    return out;
  };
}
