/**
 * telemetry-overhead - the live overhead gate for the light world reporter (spec 2026-12-09-web-client-telemetry-design.md "Overhead proof";
 * the pure judgement is tools/lib/telemetry-overhead-lib.ts). perf-ab compares commits and perf-ablate needs `?diag=1`, but light mode only exists
 * with diag OFF, so neither can measure it. This tool compares the same build with `telemetry` ON and OFF in the runtime config.
 *
 *   npx tsx tools/telemetry-overhead.ts [--pairs 5] [--controls 3] [--scenario town-40fps] [--label name] [--runs-dir dir] [--throttle rate] [--gpu] [--attach [endpoint]]
 *
 * Environment: AC_BASE (the served build; default http://localhost:3000/), AC_BRIDGE (the bridge the page connects to; default ws://localhost:9090),
 * AC_ACCOUNT / AC_PASSWORD (default: the perf account), TELEMETRY_OVERHEAD_RUNS_DIR (default ~/perf-lab/runs). Local stack only; a staff account is needed
 * (the re-park step sends the scenario's `@teleloc`).
 *
 * THE RUN: an unmeasured PARK session (log in, teleport to the scenario's spot, log out there), then `schedule(pairs, controls)`: pairs of sessions
 * with telemetry ON and OFF in alternating order (ABBA), and control pairs of two OFF sessions spread over the start, middle and end. Each
 * session takes the live-stack lock and a fresh preflight (runLive), logs in with `?diag=0&debug=1` (diag MUST be explicit: the tools add diag=1
 * otherwise, which would turn the full collectors on), serves its own config.json (`telemetry: true|false`), stubs the client-preworld endpoint (captures the
 * body, answers 204: nothing reaches a real relay), pins the scenario's tier, camera and clock WITHOUT teleporting, and records requestAnimationFrame
 * stamps with one init-script recorder (the same text in both arms). The window is 15 s to 57 s after the world entry, which ends inside the
 * reporter's first minute (the reporter stops watching frames at 60 s). The session then waits until 65 s, reads the stamps and the captured POSTs, and
 * re-parks the character so the next login lands in the same scene.
 *
 * THE VERDICT (judgeOverhead), in this order. Every session has a positive control (ON must have sent exactly one light first_minute, OFF none).
 *   1. INCONCLUSIVE when a control failed, a session is invalid or too short, or a pair / control is missing: the data cannot be read.
 *   2. FAIL when ON - OFF (mean over pairs) exceeds 0.2 ms (median) or 0.5 ms (p95). The limits need no noise floor, so a breach is never hidden by step 3.
 *   3. INCONCLUSIVE when the gate is blind: both control bands are 0 (everything vsync-locked), or the OFF cadence sits on a refresh multiple with a median
 *      band under 0.05 ms (vsync-bound: sub-ms cost is invisible).
 *   4. Otherwise PASS iff ON - OFF is inside the OFF/OFF noise band (median and p95), else FAIL.
 * Writes <runs-dir>/<label>/overhead.json.
 *
 * SENSITIVITY RUN (`--sensitivity <ms>`): the same procedure, but the ON arm's init script busy-waits that many ms inside every rAF callback, so the ON arm
 * carries a KNOWN cost. The gate must FAIL it: that shows it could see a cost that size. Run it once per gate, e.g. `--sensitivity 0.5 --label telem-sens-0.5`.
 * EXIT CONTRACT: a sensitivity run exits 0 ONLY when its verdict is `fail` ("SENSITIVITY OK (gate saw +<ms> ms)"). A pass is rewritten to inconclusive with
 * the reason "sensitivity run did not fail: the gate is blind at +<ms> ms" and exits 4 ("SENSITIVITY BLIND"), as does an inconclusive; an early stop keeps its
 * own code (10 / 2). So `sens-run && ship` can never read a blind gate as success. The file says `run: "sensitivity"` and `gateRun: false`; it is never a gate result.
 *
 * CPU THROTTLE (`--throttle <rate>`, 1 to 20, default 1 = none): on a vsync-locked machine every frame is the refresh period and the gate is blind
 * (a +0.5 ms sensitivity run came back with median 0.000 and band 0.000). With a rate above 1 every MEASURED session (ON, OFF and control; not the
 * park session) sends CDP `Emulation.setCPUThrottlingRate` after login and the pins and before the window opens, and resets it to 1 when the session
 * ends, errors included. That pushes frame time off the refresh lock so the gate can see a cost. The reported ms are THROTTLED ms, and the reporter's
 * own JS cost is multiplied by roughly the same factor, so a pass under throttle is the stricter result. The `--sensitivity` busy-wait spins on wall-clock
 * `performance.now()`; whether CPU throttling stretches it is measured, not assumed: a throttled sensitivity run's dMedian shows what was actually
 * injected, so read dMedian, not the label. The rate is recorded in overhead.json as `throttle` and printed in the summary line.
 *
 * A run with fewer than 5 pairs or 3 controls is never a gate run: a would-be pass is turned into inconclusive (it can still fail).
 * The tool refuses to overwrite an existing <runs-dir>/<label>/overhead.json (exit 64).
 *
 * Exit codes (the perf lab's convention): 0 pass, 3 fail, 4 inconclusive, 10 preflight skip (also when a later session is skipped: the file is written
 * with what ran and the verdict inconclusive), 2 error, 64 usage.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FIRST_MINUTE_MS } from '../packages/renderer/src/telemetry/WorldReporter.ts';
import { EXIT_PREFLIGHT_SKIP, runLive, type PreflightOpts, type PreflightResult } from './lib/perf-preflight.ts';
import { loadScenario, type PerfScenario } from './lib/perf-scenario.ts';
import { AccountLockDirError, AccountLockedError } from './lib/account-lock.ts';
import { preflightPorts } from './perf-ablate.ts';
import {
  EXIT_FAIL, EXIT_INCONCLUSIVE, EXIT_PASS, EXIT_USAGE, MIN_CONTROLS, MIN_PAIRS, OVERHEAD_LIMITS, READ_AT_MS, RING_CAPACITY, USAGE, WINDOW,
  frameStats, judgeOverhead, parseOverheadArgs, pinsLateReason, positiveControl, recorderInitScript, schedule,
  type Arm, type FrameStats, type OverheadJudgement, type OverheadOptions, type OverheadSession,
} from './lib/telemetry-overhead-lib.ts';

export { EXIT_USAGE };

/** One session to run. `park` is the unmeasured first login that leaves the character at the scenario's spot. */
export interface SessionTask { kind: 'pair' | 'control' | 'park'; index: number; arm: Arm }

/** What one session produced. `reparked` false means the character may not be at the scenario's spot: the run stops. */
export interface SessionOutcome {
  stats: FrameStats;
  /** The parsed bodies the page sent to the stubbed client-preworld endpoint. */
  posts: unknown[];
  /** Why this session is not a measurement (null = valid). */
  invalid: string | null;
  reparked: boolean;
  /** Facts for the file (never a URL: it carries the account password). */
  details: Record<string, unknown>;
}

export type LiveRunner = (fn: (pf: PreflightResult) => Promise<number>) => Promise<number>;

export interface OverheadDeps {
  /** The live-stack lock, then the preflight, then `fn` (default: perf-preflight's runLive over this run's busy-port list). */
  runLive: LiveRunner;
  /** One browser session (default: liveSession). */
  runSession: (task: SessionTask, o: OverheadOptions, scenario: PerfScenario) => Promise<SessionOutcome>;
  loadScenario: (name: string) => PerfScenario;
  /**
   * Claims the game account ONCE for the whole run (default: account-lock's claimAccount, which does not exit the process). Every per-session claim
   * inside this process then re-enters this one, so a lock conflict can only show at the start, or as an AccountLockedError the loop catches.
   * Null = nothing to claim. A lock error here ends the run with exit 10 before any session.
   */
  claim: (scenario: PerfScenario) => Promise<{ release(): void } | null>;
  log: (line: string) => void;
  now: () => Date;
}

const EXIT_ERROR = 2;

/** Everything the file records, and the verdict. */
export interface OverheadReport extends OverheadJudgement {
  schema: 1;
  tool: 'telemetry-overhead';
  /** 'sensitivity' = the ON arm carried a known cost (`sensitivityMs`); such a file is not a gate result. */
  run: 'gate' | 'sensitivity';
  sensitivityMs: number | null;
  /** The CPU throttling rate every measured session ran under (1 = none). The reported ms are throttled ms. */
  throttle: number;
  /** At least MIN_PAIRS pairs and MIN_CONTROLS controls, and not a sensitivity run: the only kind of run a pass verdict counts for. */
  gateRun: boolean;
  label: string;
  startedAt: string;
  scenario: string;
  pairs: number; controls: number;
  limits: typeof OVERHEAD_LIMITS;
  window: typeof WINDOW;
  firstMinuteMs: number;
  /** Why the run stopped before the whole schedule ran (null = it ran to the end). */
  aborted: string | null;
  sessions: Array<OverheadSession & { details: Record<string, unknown> }>;
}

const fmt = (n: number): string => (Number.isFinite(n) ? n.toFixed(3) : 'n/a');

export async function main(argv: string[] = process.argv.slice(2), depsIn: Partial<OverheadDeps> = {}): Promise<number> {
  const deps: OverheadDeps = {
    runLive: (fn) => runLive(fn, liveOpts(argv)),
    runSession: liveSession,
    loadScenario: (name) => loadScenario(name),
    claim: liveClaim,
    log: (l) => console.log(l),
    now: () => new Date(),
    ...depsIn,
  };
  const parsed = parseOverheadArgs(argv, process.env, deps.now);
  if (!parsed.ok) { console.error(parsed.error === USAGE ? USAGE : `telemetry-overhead: ${parsed.error}\n${USAGE}`); return EXIT_USAGE; }
  const o = parsed.opts;
  try { preflightPorts(argv); } catch (e) { console.error(`telemetry-overhead: ${(e as Error).message}`); return EXIT_USAGE; }
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(o.scenario); } catch (e) { console.error(`telemetry-overhead: scenario '${o.scenario}': ${(e as Error).message}`); return EXIT_USAGE; }

  const outFile = join(resolve(o.runsDir), o.label, 'overhead.json');
  if (existsSync(outFile)) { console.error(`telemetry-overhead: ${outFile} already exists; pick another --label (a gate result is never overwritten)`); return EXIT_USAGE; }

  let held: { release(): void } | null = null;
  try { held = await deps.claim(scenario); } catch (e) {
    if (isLockError(e)) { console.error(`telemetry-overhead: ${(e as Error).message}\ntelemetry-overhead: nothing was run (exit ${EXIT_PREFLIGHT_SKIP}, the lab's skip: try again when the account is free)`); return EXIT_PREFLIGHT_SKIP; }
    if (e instanceof UsageError) { console.error(`telemetry-overhead: ${e.message}`); return EXIT_USAGE; }
    throw e;
  }
  try { return await execute(o, scenario, deps, outFile); } finally { held?.release(); }
}

/** A lock refusal from the account-lock module (held by another tool, or its directory cannot be made): the run stops, it does not crash. */
function isLockError(e: unknown): boolean { return e instanceof AccountLockedError || e instanceof AccountLockDirError; }

class UsageError extends Error {}

/** The one account claim of a run. Not claimAccountOrExit: that calls process.exit (75 / 73 / 64), which would drop the sessions already finished. */
async function liveClaim(sc: PerfScenario): Promise<{ release(): void } | null> {
  const { claimAccount, accountOf, serverTargetOf, parseWaitSec } = await import('./lib/account-lock.ts');
  const url = await sessionUrl(sc);
  const account = accountOf(url)?.toLowerCase();
  if (!account) return null;
  const wait = parseWaitSec(process.env.AC_ACCOUNT_WAIT);
  if (wait.error) throw new UsageError(`account-lock: ${wait.error}`);
  return claimAccount({ account, target: serverTargetOf(url), tool: 'telemetry-overhead', waitSec: wait.sec });
}

async function execute(o: OverheadOptions, scenario: PerfScenario, deps: OverheadDeps, outFile: string): Promise<number> {
  const startedAt = deps.now().toISOString();
  const tasks: SessionTask[] = [{ kind: 'park', index: 0, arm: 'off' }, ...schedule(o.pairs, o.controls)];
  const sessions: OverheadReport['sessions'] = [];
  let aborted: string | null = null;
  let exitOverride: number | null = null;
  const total = tasks.length;
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const tag = `${task.kind}${task.kind === 'park' ? '' : ` ${task.index}`} ${task.arm.toUpperCase()} (${i + 1}/${total})`;
    // a holder object: TypeScript narrows a plain `let` assigned only inside the closure to null
    const box: { out: SessionOutcome | null } = { out: null };
    let code: number;
    try {
      code = await deps.runLive(async () => { box.out = await deps.runSession(task, o, scenario); return EXIT_PASS; });
    } catch (e) {
      if (isLockError(e)) {
        // another tool took the account mid-run (the one process.exit-free path): keep what finished, as inconclusive, exit 10
        console.error(`telemetry-overhead: ${(e as Error).message}`);
        if (!sessions.length) return EXIT_PREFLIGHT_SKIP;
        aborted = `${tag}: ${(e as Error).message}`;
        exitOverride = EXIT_PREFLIGHT_SKIP;
        break;
      }
      aborted = `${tag}: ${(e as Error).message}`;
      exitOverride = EXIT_ERROR;
      break;
    }
    const out = box.out;
    if (code === EXIT_PASS && !out) {
      // a lock that says 0 without ever running the session is a defect in the runner, not a pass
      if (!sessions.length && task.kind === 'park') { console.error('telemetry-overhead: the live lock returned 0 but the park session never ran'); return EXIT_ERROR; }
      aborted = `${tag}: the live lock returned 0 but the session produced no result`;
      exitOverride = EXIT_ERROR;
      break;
    }
    if (code !== EXIT_PASS || !out) {
      if (!sessions.length && task.kind === 'park') return code; // nothing ran: a plain preflight skip or error, nothing to write
      aborted = `${tag}: the live lock or preflight stopped the run (exit ${code})`;
      exitOverride = code;
      break;
    }
    const got = out;
    deps.log(`[telemetry-overhead] ${tag}: ${got.invalid ? `INVALID: ${got.invalid}` : `n=${got.stats.n} median ${fmt(got.stats.medianMs)} ms p95 ${fmt(got.stats.p95Ms)} ms`}`);
    if (task.kind !== 'park') {
      sessions.push({ kind: task.kind, index: task.index, arm: task.arm, stats: got.stats, positive: positiveControl(task.arm, got.posts), invalid: got.invalid, details: got.details });
    }
    if (!got.reparked) { aborted = `${tag}: the character could not be re-parked at the scenario's spot, so the next session would be in another scene`; break; }
  }

  const judgement = judgeOverhead(sessions);
  const reasons = [...judgement.reasons];
  let verdict = judgement.verdict;
  if (aborted) { verdict = 'inconclusive'; reasons.unshift(`the run stopped early: ${aborted}`); }
  const gateRun = o.pairs >= MIN_PAIRS && o.controls >= MIN_CONTROLS && o.sensitivityMs === null;
  // A sensitivity run succeeds only by FAILING: the gate saw the injected cost. A pass means it is blind at that size and must not exit 0.
  if (o.sensitivityMs !== null) {
    if (verdict === 'pass') {
      verdict = 'inconclusive';
      reasons.push(`sensitivity run did not fail: the gate is blind at +${o.sensitivityMs} ms`);
    } else if (verdict === 'fail' && (o.pairs < MIN_PAIRS || o.controls < MIN_CONTROLS)) {
      // a thin run has one or two control bands: a fail there can be noise rather than the burn
      verdict = 'inconclusive';
      reasons.push(`fewer than ${MIN_PAIRS} pairs / ${MIN_CONTROLS} controls: a sensitivity fail on a thin run can be noise, not the injected cost`);
    } else if (verdict === 'fail' && !(judgement.dMedian >= 0.5 * o.sensitivityMs)) {
      // the gate failed, but not by finding the burn: ON - OFF is under half of what was injected
      verdict = 'inconclusive';
      reasons.push(`the fail is not the injected cost: ON - OFF median ${fmt(judgement.dMedian)} ms is under half of +${o.sensitivityMs} ms (noise or another cost)`);
    }
  // A pass from a run too small to be a gate run is held back (a fail stays a fail: a breach is a breach at any size).
  } else if (verdict === 'pass' && (o.pairs < MIN_PAIRS || o.controls < MIN_CONTROLS)) {
    verdict = 'inconclusive';
    reasons.push(`fewer than ${MIN_PAIRS} pairs / ${MIN_CONTROLS} controls: not a gate run`);
  }
  const report: OverheadReport = {
    ...judgement, verdict, reasons, schema: 1, tool: 'telemetry-overhead', run: o.sensitivityMs === null ? 'gate' : 'sensitivity', sensitivityMs: o.sensitivityMs, throttle: o.throttle, gateRun, label: o.label, startedAt, scenario: scenario.name,
    pairs: o.pairs, controls: o.controls, limits: OVERHEAD_LIMITS, window: WINDOW, firstMinuteMs: FIRST_MINUTE_MS, aborted, sessions,
  };
  mkdirSync(join(resolve(o.runsDir), o.label), { recursive: true });
  try { writeFileSync(outFile, `${JSON.stringify(report, nullNaN, 2)}\n`, { flag: 'wx' }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // another run took the label while this one ran: never overwrite it
    console.error(`telemetry-overhead: ${outFile} appeared while the run was going; not overwritten. This run's result was: ${summaryLine(report)}`);
    return EXIT_USAGE;
  }
  deps.log(summaryLine(report));
  for (const r of reasons) deps.log(`  - ${r}`);
  deps.log(`[telemetry-overhead] wrote ${outFile}`);
  if (exitOverride !== null) return exitOverride;
  // A sensitivity run is a success only when the gate failed it; everything else (blind, inconclusive) is exit 4, never 0 or 3.
  if (o.sensitivityMs !== null) return verdict === 'fail' ? EXIT_PASS : EXIT_INCONCLUSIVE;
  return verdict === 'pass' ? EXIT_PASS : verdict === 'fail' ? EXIT_FAIL : EXIT_INCONCLUSIVE;
}

/** JSON.stringify turns NaN into null on its own; this keeps that explicit and drops nothing else. */
function nullNaN(_k: string, v: unknown): unknown { return typeof v === 'number' && !Number.isFinite(v) ? null : v; }

export function summaryLine(r: Pick<OverheadReport, 'verdict' | 'dMedian' | 'dP95' | 'bandMedian' | 'bandP95'> & { sensitivityMs?: number | null; throttle?: number }): string {
  const tag = r.sensitivityMs ? (r.verdict === 'fail' ? `SENSITIVITY OK (gate saw +${r.sensitivityMs} ms) ` : `SENSITIVITY BLIND (the gate did not fail +${r.sensitivityMs} ms) `) : '';
  return `telemetry-overhead: ${tag}${r.verdict.toUpperCase()}  median ON-OFF ${fmt(r.dMedian)} ms (band ${fmt(r.bandMedian)}, limit ${OVERHEAD_LIMITS.medianMs})  p95 ON-OFF ${fmt(r.dP95)} ms (band ${fmt(r.bandP95)}, limit ${OVERHEAD_LIMITS.p95Ms})${r.throttle !== undefined && r.throttle > 1 ? `  [CPU throttle ${r.throttle}x: throttled ms]` : ''}`;
}

function liveOpts(argv: string[]): PreflightOpts {
  return { ports: preflightPorts(argv) };
}

// ── the live session ───────────────────────────────────────────────────────────────────────────────────────────────

/** Page-clock ms to wait for the tier settle after the pins are applied, from the world entry: it must be done before the window opens. */
const SETTLE_BY_MS = WINDOW.settleMs - 2000;

/** The slice of a CDP session the throttle needs. */
export interface CdpLike { send(method: string, params?: Record<string, unknown>): Promise<unknown>; detach?(): Promise<unknown> }

/** How long reset waits for the renderer before giving up, so a hung page cannot block the session's unhook and browser.close. */
export const THROTTLE_RESET_TIMEOUT_MS = 3000;

/**
 * CPU throttling for one session. `apply` sends Emulation.setCPUThrottlingRate only when the rate is above 1; `reset` sends rate 1 only if a rate was
 * applied (or an apply was attempted), and never throws, so it is safe in a finally that must not hide the session's own error.
 */
export function cpuThrottle(open: () => Promise<CdpLike>, rate: number): { apply(): Promise<void>; reset(): Promise<void> } {
  let touched = false;
  return {
    async apply() {
      if (!(rate > 1)) return;
      touched = true;
      const cdp = await open();
      try { await cdp.send('Emulation.setCPUThrottlingRate', { rate }); } finally { await cdp.detach?.().catch(() => undefined); }
    },
    async reset() {
      if (!touched) return;
      touched = false;
      const run = (async () => {
        const cdp = await open();
        try { await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); } finally { await cdp.detach?.().catch(() => undefined); }
      })().catch(() => undefined); // the browser is gone: nothing left to reset
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((res) => { timer = setTimeout(res, THROTTLE_RESET_TIMEOUT_MS); });
      try { await Promise.race([run, timeout]); } finally { clearTimeout(timer); }
    },
  };
}

/** The busy-wait (ms) the recorder runs in each rAF callback of this arm: only the ON arm of a sensitivity run burns. */
export function burnFor(arm: Arm, sensitivityMs: number | null): number { return arm === 'on' && sensitivityMs !== null ? sensitivityMs : 0; }

/** The runtime config body the page is served for `arm`. `features.automation: false` keeps the auto-play machinery out of both arms. */
export function runtimeConfigFor(arm: Arm, bridgeUrl: string): string {
  return JSON.stringify({ edition: 'dreamweave', features: { automation: false }, bridgeUrl, telemetry: arm === 'on' });
}

/** The URL of a session: diag=0 and debug=1 are explicit (see the header); degmul / renderAdapt come from the scenario, as perf-ab's sessions do. */
export async function sessionUrl(sc: Pick<PerfScenario, 'pins'>): Promise<string> {
  const { gameUrl } = await import('./lib/game-session.ts');
  return gameUrl({ role: 'perf', cb: 'telem-overhead', params: [['diag', '0'], ['debug', '1'], ['degmul', String(sc.pins.degmul)], ['renderAdapt', String(sc.pins.renderAdapt)]] });
}

/** Parse a captured request body: JSON (an array is flattened), else the raw text. */
export function parsePostBody(body: string | null): unknown[] {
  if (body === null || body === '') return [];
  try { const v = JSON.parse(body) as unknown; return Array.isArray(v) ? v : [v]; } catch { return [body]; }
}

async function liveSession(task: SessionTask, o: OverheadOptions, sc: PerfScenario): Promise<SessionOutcome> {
  const gs = await import('./lib/game-session.ts');
  const ps = await import('./lib/perf-scenario.ts');
  const { accountOf, PERF_ACCOUNT } = await import('./lib/account-lock.ts');
  const { textureTierSettledJs } = await import('./lib/gfx-ab-lib.ts');
  const { classifySession, RESTORE_SETTLE_MS } = await import('./lib/perf-measure-lib.ts');
  const { atTeleportTarget, applyPinsTask, readPinsJs, judgePins } = ps;
  const measure = task.kind !== 'park';
  const url = await sessionUrl(sc);
  if (!/[?&]diag=0(&|$)/.test(url) || !/[?&]debug=1(&|$)/.test(url)) throw new Error('the session URL must carry diag=0 and debug=1 (an AC_URL that sets diag=1 would turn the full collectors on)');
  const bridge = process.env.AC_BRIDGE ?? 'ws://localhost:9090';
  const attached = !!gs.sessionArgs().attach;

  const { browser, page } = await gs.openSession({ ...gs.sessionArgs(), timing: true, viewport: { width: 1568, height: 775 }, initScript: recorderInitScript(RING_CAPACITY, burnFor(task.arm, o.sensitivityMs)) });
  const unhook = gs.closeOwnPageWithBrowser(browser, page);
  const posts: unknown[] = [];
  const details: Record<string, unknown> = { arm: task.arm, measured: measure };
  const throttle = cpuThrottle(() => page.context().newCDPSession(page), measure ? o.throttle : 1);
  try {
    const watch = gs.watchSessionEvents(page);
    await gs.routeRuntimeConfig(page, runtimeConfigFor(task.arm, bridge));
    await page.route('**/client-preworld', async (route) => {
      const req = route.request();
      const origin = req.headers().origin;
      const cors = { 'access-control-allow-origin': origin ?? '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS', vary: 'origin' };
      if (req.method() === 'POST') posts.push(...parsePostBody(req.postData()));
      await route.fulfill({ status: 204, headers: cors });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await gs.importDreamWeaveFilesIfRequested(page, { attached });
    const onPoll = accountOf(url) === PERF_ACCOUNT ? gs.createCharacterIfNeeded(gs.PERF_CHARACTER) : undefined;
    const ok = await gs.waitForWorld(page, { url, onPoll });
    if (!ok) throw new Error('never entered the world within 360 s');
    if (!measure) await gs.assertStaffAccount(page, accountOf(url) ?? '', browser);
    const perfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };

    let invalid: string | null = null;
    let stats: FrameStats = { n: 0, medianMs: NaN, p95Ms: NaN, meanMs: NaN };
    if (measure) {
      // The world entry on the PAGE clock: the console line main.ts logs in the same synchronous block as the reporter's own entry.
      const pageNow = async (): Promise<number> => (await page.evaluate('performance.now()')) as number;
      // waitForWorld can return a moment before the console line is hooked up, so wait for it rather than read once.
      await page.waitForFunction('window.__telemOverhead && window.__telemOverhead.enterAt !== null', undefined, { timeout: 15_000 })
        .catch(() => { throw new Error('no "has entered the world" console line was seen within 15 s of the world being up (is this a build that logs it?)'); });
      const enterAt = (await page.evaluate('window.__telemOverhead.enterAt')) as number;
      // The pins that do not teleport (the character is already at the spot): tier, day group, sky, clock, camera. Same text in both arms.
      const applied = await applyPinsTask(perfPage, sc);
      const settleDeadline = enterAt + SETTLE_BY_MS;
      let settled = false;
      for (;;) {
        if ((await page.evaluate(textureTierSettledJs(sc.preset))) === true) { settled = true; break; }
        if ((await pageNow()) >= settleDeadline) break;
        await page.waitForTimeout(1000);
      }
      // CPU throttle: after login and the pins (and the tier settle), before the window opens at settleMs. Same rate in every measured session.
      await throttle.apply();
      details.throttle = o.throttle;
      const pins = judgePins(sc, { ...(await page.evaluate(readPinsJs()) as Parameters<typeof judgePins>[1]), errors: applied.state.errors });
      const failed = pins.checks.filter((c) => !c.ok).map((c) => c.pin);
      details.pinsHeld = pins.held && settled;
      if (failed.length || !settled) details.pinsFailed = [...failed, ...(settled ? [] : ['tierSettled'])];
      if (!atTeleportTarget(sc.teleport, pins.state.position)) invalid = 'the character was not at the scenario spot after login';
      else if (failed.length || !settled) invalid = `pins did not hold before the window: ${(details.pinsFailed as string[]).join(', ')}`;
      // The pins must have been CONFIRMED before the window opened, or part of the measured window ran with the tier still moving.
      const pinsAtMs = (await pageNow()) - enterAt;
      details.pinsAtMs = Math.round(pinsAtMs);
      invalid ??= pinsLateReason(pinsAtMs);

      // Wait out the minute and the POST: read at enterAt + READ_AT_MS on the page clock.
      const left = enterAt + READ_AT_MS - (await pageNow());
      if (left > 0) await page.waitForTimeout(left);
      const wallAtRead = Date.now();
      const nowAtRead = await pageNow();
      const rec = await page.evaluate('(() => { const s = window.__telemOverhead; return { n: s.n, cap: s.cap, enterLines: s.enterLines, enterAt: s.enterAt, stamps: Array.from(s.ring.subarray(0, Math.min(s.n, s.cap))) }; })()') as { n: number; cap: number; enterLines: number; enterAt: number | null; stamps: number[] };
      details.stampsRecorded = rec.n;
      details.worldEntries = rec.enterLines;
      if (rec.n > rec.cap) invalid ??= 'the stamp ring wrapped';
      if (rec.enterLines !== 1 || rec.enterAt !== enterAt) invalid ??= `the world was entered ${rec.enterLines} times (a resume or a reload inside the run)`;
      stats = frameStats(rec.stamps, enterAt);
      details.windowMs = [WINDOW.settleMs, WINDOW.endMs];
      // A world teardown or session end inside the window is not a measurement (another client on the account does this).
      const events = await watch.finish(page);
      const wall = (t: number): number => wallAtRead + (t - nowAtRead);
      const bad = classifySession(events, { startWallMs: wall(enterAt + WINDOW.settleMs), endWallMs: wall(enterAt + WINDOW.endMs) });
      if (bad) invalid ??= bad.reason;
      details.posts = posts.length;
    } else {
      await watch.finish(page);
    }

    // Re-park: the next login (the next session, or the first measured one after the park session) must land in the same scene. Sent as the
    // scenario's own @teleloc, then the character is given RESTORE_SETTLE_MS to be saved there before the page closes.
    await gs.adminCommand(page, sc.teleport);
    let reparked = false;
    const deadline = Date.now() + ps.GOTO_ARRIVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);
      const st = await page.evaluate(readPinsJs()) as Parameters<typeof judgePins>[1];
      if (atTeleportTarget(sc.teleport, st.position)) { reparked = true; break; }
    }
    if (reparked) await page.waitForTimeout(RESTORE_SETTLE_MS);
    return { stats, posts, invalid, reparked, details };
  } finally {
    await throttle.reset();
    unhook();
    await browser.close().catch(() => undefined);
  }
}

if (process.argv[1] && /telemetry-overhead\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(EXIT_ERROR); });
