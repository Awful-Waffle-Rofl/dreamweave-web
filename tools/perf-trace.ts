/**
 * perf-trace - record a Chrome trace (all processes) of the game at a perf-lab scenario and split the cost of a frame by process and function.
 *
 *   npx tsx tools/perf-trace.ts --scenario <name> [--preset classic|low|medium|high] [--target <W>x<H>@<dpr>] [--panels F12,F8] [--seconds 5]
 *                               [--settle-ms 3000] [--label L] [--runs-dir D] [--attended] [--param k=v] [--attach [endpoint]]
 *
 * The question it answers (analysis report 2026-12-11): the web client spends about 10 us of main-thread CPU per draw call against 1-2 us for the retail client, and on some machines
 * frames miss vsync while main-thread work is well under 16.7 ms. A frame-recorder number cannot show where the main thread's time went by function, what the GPU process did, or
 * which frames were presented late; a trace can. tools/lib/trace-summary.ts says what each reported measure is built from.
 *
 * What a run does (tools/lib/perf-trace-lib.ts `runTrace`): under runLive (the live-stack lock, then the preflight) like perf-ablate and perf-ladder, enter the scenario with its pins;
 * with --preset, apply that tier IN FULL (the preset and every tier row, withPreset); with --target and --panels, move the lab the way the ladder's cumulative rungs do (the canvas
 * size, the pixel ratio, the panels; the same hooks, verified by the same control); settle; record one UNTRACED window of --seconds with the frame recorder; then one TRACED window of
 * the same length with a browser-level trace; read the trace off the browser as a gzip stream, check it holds a renderer main thread and a GPU process main thread, and summarize it.
 *
 * It uses the browser the job was given (headless or headed) and never asks for a restart. The renderer string, headless or headed, devicePixelRatio, window size and drawing-buffer
 * size are recorded in trace-run.json. Writes <runs-dir>/<label>/: trace.json.gz, trace-run.json, summary.json, summary.md.
 *
 * Exit codes (the perf-lab convention, tools/lib/perf-preflight.ts): 0 recorded and summarized; 3 refused or failed (software rasteriser, a hidden headed window, the teleport or a pin,
 * the requested size, ratio or panels did not take effect, a trace without a GPU process or renderer main thread; the reason is printed and in trace-run.json); 10 the preflight skipped;
 * 2 the preflight could not decide; 64 bad arguments or an unknown scenario; 1 an unexpected failure; 75 another tool holds the account.
 */
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps, type PerfAblateDeps } from './perf-ablate.ts';
import { applyRow, bufferCode, buildRungRows, buildSteps, controlShortfall, panelsAddedNothing, panelsReplacedBase, readState, revertRow, type BaseState, type LadderBrowser } from './lib/ladder-lib.ts';
import { installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type FrameRecording, type RecordedFrame } from './lib/perf-frame-recorder.ts';
import { formatRenderer, readRenderer } from './lib/perf-renderer.ts';
import { CrowdSpawnError } from './lib/crowd-spawn.ts';
import { gotoFailureText, needsLocalOnly, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { EXIT_USAGE, TraceRefusal, formatTraceRun, parseTraceArgs, runTrace, type Conditions, type Environment, type TraceCdp, type TraceDeps, type TraceOptions, type TraceSession } from './lib/perf-trace-lib.ts';
import type { Ablation } from './lib/ablations.ts';

export { EXIT_USAGE };

const NO_BROWSER_SESSION = 'tracing needs a Browser-level CDP session, which a persistent-profile launch (AC_BROWSER_PROFILE_DIR without --attach) does not have: run with --attach <endpoint> (the attached browser), or unset AC_BROWSER_PROFILE_DIR for a temporary-profile launch';

async function readEnvironment(page: PerfPage, mode: 'headless' | 'headed'): Promise<Environment> {
  const r = await readRenderer(page);
  const st = await readState(page);
  const ua = String(await page.evaluate('navigator.userAgent'));
  return {
    renderer: r.gpu, software: r.software, mode, userAgent: ua, devicePixelRatio: st.dpr, inner: [st.innerWidth, st.innerHeight], drawingBuffer: st.buffer ?? [r.canvas.width, r.canvas.height],
    rendererPixelRatio: r.pixelRatio, panelsOpen: st.panelsOpen, panelIds: st.panelIds, visibility: st.visibility,
  };
}

async function openRealSession(scenario: PerfScenario, opts: TraceOptions, abl: PerfAblateDeps, log: (s: string) => void): Promise<{ session: TraceSession; close: () => Promise<void> }> {
  const { probeBlank } = await import('./perf-ladder.ts');
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  // Tracing needs a Browser-level CDP session. A persistent profile (AC_BROWSER_PROFILE_DIR without --attach) is launched as a persistent context, whose shim has none:
  // refuse before the login rather than after it.
  if (process.env.AC_BROWSER_PROFILE_DIR && !sessionArgs().attach) throw new TraceRefusal(NO_BROWSER_SESSION);
  // A blank page first, as the ladder does: what the browser IS (headless or headed, its ratio) and the display's refresh interval, before the world loads.
  const blank = await probeBlank(null);
  const mode = blank.observed.mode;
  const refreshMs = blank.refreshMs;
  log(`[perf-trace] the job's browser is ${mode} at DPR ${blank.observed.dpr}, refresh ${refreshMs === null ? 'unread' : `${refreshMs.toFixed(2)} ms`} on a blank page`);
  const url = await ablateGameUrl(scenario.pins);
  if (needsLocalOnly(scenario)) { const { assertLocalCrowdTarget } = await import('./lib/crowd-spawn.ts'); assertLocalCrowdTarget(url); }
  const entered = await enterWorld({ url, role: 'perf', cb: 'perf-trace', needsStaff: true, timing: true, ...(mode === 'headless' ? { viewport: LIVE_VIEWPORT } : {}), ...sessionArgs() });
  const { browser, page } = entered;
  closeOwnPageWithBrowser(browser, page);
  const perfPage: PerfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const pageCdp = await page.context().newCDPSession(page);
  if (typeof (browser as { newBrowserCDPSession?: unknown }).newBrowserCDPSession !== 'function') { await browser.close().catch(() => undefined); throw new TraceRefusal(NO_BROWSER_SESSION); }
  const browserCdp = await browser.newBrowserCDPSession();
  const ladderBrowser: LadderBrowser = {
    mode, cdp: async (method, params) => (await pageCdp.send(method as never, params as never)) as unknown as Record<string, unknown>,
    press: (key) => page.keyboard.press(key), wait: (ms) => page.waitForTimeout(ms),
  };
  let installed = false;
  let applied: Ablation | null = null;
  let pinned: PerfScenario | null = null;
  const session: TraceSession = {
    refreshMs,
    wait: (ms) => page.waitForTimeout(ms),
    environment: () => readEnvironment(perfPage, mode),
    enterScenario: async (s) => {
      pinned = s;
      try {
        const went = await abl.goto(perfPage, s);
        return { arrived: went.arrived, report: went.report, ...(went.arrived && went.report ? {} : { failure: gotoFailureText(went) }) };
      } catch (e) {
        if (e instanceof CrowdSpawnError) return { arrived: false, report: null, failure: `the scenario's spawn step failed: ${e.message}` };
        throw e;
      }
    },
    applyConditions: async (): Promise<Conditions> => {
      if (opts.target === null && opts.panels.length === 0) return { applied: true, steps: [], after: await readEnvironment(perfPage, mode) };
      const st = await readState(perfPage);
      const renderer = await readRenderer(perfPage);
      const base: BaseState = { innerWidth: st.innerWidth, innerHeight: st.innerHeight, dpr: st.dpr, ratio: renderer.pixelRatio ?? st.dpr, panelsOpen: st.panelsOpen, panelIds: st.panelIds };
      const baseBuffer: [number, number] = st.buffer ?? [renderer.canvas.width, renderer.canvas.height];
      if (mode === 'headed') base.bounds = ((await ladderBrowser.cdp('Browser.getWindowForTarget')) as { bounds: BaseState['bounds'] }).bounds;
      // No --target: only the panels step runs, and its target is the base window.
      const target = opts.target ?? { width: base.innerWidth, height: base.innerHeight, dpr: base.dpr };
      let steps = buildSteps({ browser: ladderBrowser, target, base, panelKeys: opts.panels });
      if (opts.target === null) steps = steps.filter((x) => x.id === 'panels');
      if (steps.length === 0) return { applied: false, steps: [], reason: 'no step applies', after: null };
      // The ladder's most complete rung: every step, cumulatively, with the control it uses (the drawing buffer reached the target times the ratio; the panels window is up).
      const rows = buildRungRows(steps, target, base, baseBuffer);
      const row = rows[rows.length - 1];
      applied = row;
      const info = await applyRow(perfPage, row);
      const got = Number(await perfPage.evaluate(row.control.observe));
      const want = opts.target === null ? bufferCode(baseBuffer[0], baseBuffer[1]) : (row.control.expect.kind === 'equals' ? row.control.expect.value : NaN);
      const after = await readEnvironment(perfPage, mode);
      const names = steps.map((x) => x.id);
      const detail = info.node;
      // A panels step whose keys opened nothing says what each key did (added, replaced, no visible effect), not only that the window is missing.
      const nothing = panelsAddedNothing(info.node) ?? panelsReplacedBase(info.node);
      if (nothing) return { applied: false, steps: names, reason: nothing, detail, after };
      if (got !== want) return { applied: false, steps: names, reason: controlShortfall(got, want, opts.panels.length > 0), detail, after };
      if (opts.panels.length > 0 && !after.panelsOpen) return { applied: false, steps: names, reason: 'the panels window is not up', detail, after };
      return { applied: true, steps: names, detail, after };
    },
    recordWindow: async (seconds) => {
      if (!installed) { await perfPage.evaluate(installFrameRecorderTask()); installed = true; }
      await perfPage.evaluate(resetFrameRecorderTask());
      await perfPage.waitForTimeout(Math.round(seconds * 1000));
      const rec = (await perfPage.evaluate(readFrameRecorderTask())) as FrameRecording | null;
      return (rec?.frames ?? []) as RecordedFrame[];
    },
    traceCdp: () => browserCdp as unknown as TraceCdp,
    pinsHeldAtEnd: async () => (pinned ? (await abl.readPins(perfPage, pinned)).held : true),
    restore: async () => {
      const problems: string[] = [];
      try { if (installed) await perfPage.evaluate(uninstallFrameRecorderTask()); } catch (e) { log(`[perf-trace] recorder uninstall failed: ${(e as Error).message}`); }
      // The ladder treats a revert that did not take as fatal (RungRevertError): so does this, by answering it as a problem the run records.
      try { if (applied) await revertRow(perfPage, applied); } catch (e) { problems.push(`reverting --target/--panels failed: ${(e as Error).message}`); }
      try { if (abl.cleanup && pinned) await abl.cleanup(perfPage, pinned); } catch (e) { problems.push(`scenario cleanup failed: ${(e as Error).message}`); }
      return problems;
    },
  };
  log(`[perf-trace] renderer ${formatRenderer(await readRenderer(perfPage))}`);
  return { session, close: async () => { await browser.close().catch(() => undefined); } };
}

export function defaultTraceDeps(opts: TraceOptions, log: (s: string) => void, argv: string[] = process.argv.slice(2)): TraceDeps {
  const abl = defaultDeps(log, { argv, attended: opts.attended });
  return {
    loadScenario: abl.loadScenario, runLive: abl.runLive, closeOwnPages: abl.closeOwnPages, now: () => new Date(), log,
    openSession: (scenario, o) => openRealSession(scenario, o, abl, log),
  };
}

export async function main(argv: string[], deps?: TraceDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let opts: TraceOptions;
  try { opts = parseTraceArgs(argv); } catch (e) {
    log(`[perf-trace] ${(e as Error).message}`);
    log('usage: perf-trace --scenario <name> [--preset classic|low|medium|high] [--target <W>x<H>@<dpr>] [--panels F12,F8] [--seconds 5] [--settle-ms 3000] [--label L] [--runs-dir D] [--attended]');
    return EXIT_USAGE;
  }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[perf-trace] ${bad}`); return EXIT_USAGE; } }
  const { run, exitCode } = await runTrace(opts, deps ?? defaultTraceDeps(opts, log, argv));
  if (run) for (const l of formatTraceRun(run)) console.log(l);
  if (run) console.log(`wrote ${opts.runsDir}/${opts.label}/ (trace.json.gz, trace-run.json, summary.json, summary.md)`);
  return exitCode;
}

// Run only as the entry point: the tests import main / runTrace.
if (process.argv[1] && /perf-trace\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[perf-trace] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
