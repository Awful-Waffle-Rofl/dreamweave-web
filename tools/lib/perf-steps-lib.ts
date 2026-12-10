/**
 * perf-steps-lib - the step-list runner's logic (tools/perf-steps.ts is its CLI): one login, one scenario prep per scenario, several tools run back to back.
 *
 * What it owns, and what it does not.
 *  - It owns the SESSION: it opens the page once (a second time only when a step needs another page URL, or a step left a switch it cannot put back), sets the window a
 *    step's tool uses, and removes the crowd of a scenario it leaves.
 *  - It owns the PREP BETWEEN STEPS: the first step on a scenario prepares it with the step's own tool (its own goto, so the first step is byte for byte what the tool
 *    does alone). A later step on the same scenario skips that: the runner re-applies the scenario's pins (camera pose, clock, preset with the gfx overrides cleared) and asserts
 *    that they hold, that the crowd stands where it stood and that no debug switch is left over (planTransition in perf-step-prep.ts decides which of fresh, reuse, repin,
 *    move or reprep applies).
 *  - It does NOT restore the character. perf-with-restore wraps the whole run and restores once, after the last step, whatever the run ended with: the runner's job is to
 *    always return (a failed step is recorded and the next one still runs, the session is closed on every way out) so that restore always gets to run.
 *  - It does NOT measure. Every step runs the tool's own on-session entry point (ablateOnSession, twinOnSession, shotsOnSession): same slices, same probes.
 *
 * Output: each step writes under its own directory `<out>/<label>/<NN>-<id>/` (the runner picks the tool's own label and runs dir, a step may not), and the runner writes
 * `<out>/<label>/steps.json` after every step, so a run cut short still says what it finished.
 *
 * Exit code: 0 every step ran and exited 0; otherwise the first non-zero step code; 5 when every step that ran was 0 but some were skipped for the budget.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PerfPage, PerfScenario, PinReport } from './perf-scenario.ts';
import type { PreflightResult } from './perf-preflight.ts';
import { handleLeaks, handleResetJs, hasSpawn, leavesAccountState, needsAccountReset, planTransition, type PreparedScenario, type SessionState, type StepSessionMarker, type Transition } from './perf-step-prep.ts';

export const STEPS_SCHEMA = 1;
export const EXIT_USAGE = 64;
/** Every step that ran exited 0, but some were not started (the budget): the run is incomplete. */
export const EXIT_STEPS_SKIPPED = 5;
/** Pause after a window resize before the step's own settle (ms). */
export const RESIZE_SETTLE_MS = 1500;
/** The time kept before the command deadline for a step to wind down: a step whose estimate does not fit is not started (ms). */
export const START_MARGIN_MS = 30_000;
/** What a step with no `estS` is assumed to need when no step has finished yet (s): the budget guard needs SOME estimate, or a step with none starts in the last margin and is cut. */
export const DEFAULT_UNKNOWN_EST_S = 120;

export type StepToolName = 'ablate' | 'indoor-shots' | 'pixel-twin';
export const STEP_TOOLS: readonly StepToolName[] = ['ablate', 'indoor-shots', 'pixel-twin'];

export interface StepSpec {
  /** A short name for the step's output directory (default: `<tool>-<scenario>`). Letters, digits, . _ - */
  id?: string;
  scenario: string;
  tool: StepToolName;
  /** The tool's own arguments (`--ablate a,b --slices 8`), without --scenario and without the flags the runner owns. */
  args: string[];
  /** Optional estimate of the step's run time in seconds: a step that cannot fit before the command deadline is skipped instead of started. */
  estS?: number;
}

/** Flags the runner owns: the session, the output place and the scenario. A step naming one is a usage error, not a silent override. */
export const RUNNER_OWNED_FLAGS: readonly string[] = ['--scenario', '--label', '--runs-dir', '--out', '--attach', '--preflight-ports', '--attended'];

export class StepUsageError extends Error {}

/** Split one command line into words: whitespace separates, single or double quotes group (and are dropped), backslash is literal. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = '', inWord = false, quote: string | null = null;
  for (const ch of line) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (/\s/.test(ch)) { if (inWord) { out.push(cur); cur = ''; inWord = false; } continue; }
    cur += ch; inWord = true;
  }
  if (quote) throw new StepUsageError(`unterminated ${quote} in '${line}'`);
  if (inWord) out.push(cur);
  return out;
}

/** `ablate drift-hub-wall --ablate objects.anim --slices 8`: the tool, the scenario, then the tool's own arguments. */
export function parseInlineStep(line: string): StepSpec {
  const w = tokenize(line);
  if (w.length < 2) throw new StepUsageError(`a step is '<tool> <scenario> [tool args...]', got '${line}'`);
  return validateStep({ tool: w[0] as StepToolName, scenario: w[1]!, args: w.slice(2) });
}

/** A step file: a JSON array of steps, or `{ "steps": [...] }`. */
export function parseStepFile(text: string, what = 'step file'): StepSpec[] {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw new StepUsageError(`${what}: not JSON (${(e as Error).message})`); }
  const list = Array.isArray(raw) ? raw : (raw as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(list) || list.length === 0) throw new StepUsageError(`${what}: expected a non-empty array of steps (or {"steps": [...]})`);
  return list.map((s, i) => {
    if (typeof s !== 'object' || s === null) throw new StepUsageError(`${what}: step ${i + 1} is not an object`);
    return validateStep(s as Record<string, unknown>, `${what}: step ${i + 1}`);
  });
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateStep(raw: Record<string, unknown>, where = 'step'): StepSpec {
  const tool = raw.tool, scenario = raw.scenario;
  if (typeof tool !== 'string' || !(STEP_TOOLS as readonly string[]).includes(tool)) throw new StepUsageError(`${where}: tool must be one of ${STEP_TOOLS.join(', ')}, got ${JSON.stringify(tool)}`);
  if (typeof scenario !== 'string' || scenario === '') throw new StepUsageError(`${where}: scenario must be a scenario name`);
  const args = raw.args === undefined ? [] : raw.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw new StepUsageError(`${where}: args must be an array of strings`);
  for (const a of args as string[]) {
    if (RUNNER_OWNED_FLAGS.includes(a)) throw new StepUsageError(`${where}: ${a} is owned by the step runner (it picks the scenario, the session and where each step writes); remove it from the step`);
  }
  const id = raw.id;
  if (id !== undefined && (typeof id !== 'string' || !ID_RE.test(id))) throw new StepUsageError(`${where}: id must be letters, digits, . _ - only, got ${JSON.stringify(id)}`);
  const estS = raw.estS;
  if (estS !== undefined && (typeof estS !== 'number' || !Number.isFinite(estS) || estS < 0)) throw new StepUsageError(`${where}: estS must be a number of seconds`);
  return { tool: tool as StepToolName, scenario, args: args as string[], ...(id !== undefined ? { id: id as string } : {}), ...(estS !== undefined ? { estS: estS as number } : {}) };
}

/** `NN-<id>` for each step (NN = its 1-based position, two digits): the directory name and the label the tool writes under. Throws on a repeated id. */
export function stepLabels(steps: readonly StepSpec[]): string[] {
  const seen = new Set<string>();
  return steps.map((s, i) => {
    const id = s.id ?? `${s.tool}-${s.scenario}`;
    if (seen.has(id)) throw new StepUsageError(`two steps are named '${id}': give each its own "id"`);
    seen.add(id);
    return `${String(i + 1).padStart(2, '0')}-${id}`;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The seams

export interface StepSession {
  page: PerfPage;
  /** Resize the window (the tools open at their own sizes). */
  setViewport(v: { width: number; height: number }): Promise<void>;
  close(): Promise<void>;
}

/** Everything the runner asks of the live page and the account. The real one is tools/perf-steps.ts's; a test gives a fake. */
export interface StepHost {
  openSession(spec: { url: string; viewport: { width: number; height: number }; scenario: PerfScenario }): Promise<StepSession>;
  closeOwnPages(): Promise<void>;
  /** Re-apply the scenario's pins (preset with the gfx overrides cleared, tier rows, clock, camera, heading), wait for the tier to settle and frames to pass, answer the pure read. */
  applyPins(page: PerfPage, s: PerfScenario): Promise<PinReport>;
  /** The acDebug switch readings (the ablation fingerprint's `handles`). */
  readHandles(page: PerfPage): Promise<Record<string, string>>;
  /** The crowd's position hash (null = the scenario has no crowd to read). */
  crowdHash(page: PerfPage, s: PerfScenario): Promise<string | null>;
  /** Remove what the scenario's population.spawn created (never throws). */
  removeCrowd(page: PerfPage, s: PerfScenario): Promise<void>;
  /** Put the account back as a restore would (realm 0, attackable on, ungod). Answers whether it held. */
  resetAccount(page: PerfPage, left: PerfScenario): Promise<boolean>;
  /** Whether the page still answers. */
  alive(page: PerfPage): Promise<boolean>;
}

export interface ParsedStep {
  /** The scenario as the step wants it (the pixel twin's --time-of-day override applied). */
  scenario: PerfScenario;
  /** Whether this step's own prep spawns the scenario's crowd (ablate and the pixel twin do, the indoor shots do not). */
  spawns: boolean;
  viewport: { width: number; height: number };
  /** The page URL the step needs at load (with its pins and `--param`s); a session whose URL differs is reopened. Never logged: it carries the account password. */
  url(): Promise<string>;
  run(ctx: StepRunContext): Promise<number>;
}

export interface StepRunContext {
  session: StepSession;
  pre: PreflightResult;
  /** Set when the runner already re-applied and asserted the scenario's pins: the tool skips its own prep. */
  prepared: PreparedScenario | null;
  /** The tool calls this once its own prep succeeded (a step without `prepared`). */
  onPrepared(p: PreparedScenario): Promise<void>;
  /** What the tool writes into its own result JSON (`stepSession`): the step's position, how its scenario was reached, whether the page was warm. */
  marker: StepSessionMarker;
  log(line: string): void;
}

export interface StepTool {
  name: StepToolName;
  /** Validate the step and build what it needs; throws StepUsageError (or any Error: it is reported as usage) for bad arguments or an unknown scenario. Nothing live happens here. */
  parse(step: StepSpec, where: { label: string; runDir: string; attended: boolean }): ParsedStep;
}

export interface RunOptions {
  label: string;
  outRoot: string;
  attended: boolean;
  /** The command's own budget in ms from `startedAt` (perf-with-restore's commandDeadlineMs), or null. */
  deadlineMs: number | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** Stop starting steps (a SIGTERM arrived). */
  shouldStop?: () => boolean;
  /** Stop at the first step that does not exit 0 (default: carry on, the steps are independent). */
  stopOnFail?: boolean;
}

export interface StepRecord {
  index: number;
  label: string;
  tool: StepToolName;
  scenario: string;
  /** null = not run (skipped). */
  exitCode: number | null;
  /** `running` is only ever on disk while the step is in flight: a run killed mid-step leaves it in steps.json, naming the step it died in. */
  status: 'ok' | 'failed' | 'skipped' | 'error' | 'running';
  startedAt: string | null;
  durationS: number | null;
  dir: string;
  /** How the step got its scenario: fresh | reuse | repin | move | reprep, and why. */
  prep: { kind: Transition['kind']; reason: string; sessionOpened: boolean; resized: boolean; accountReset: boolean | null; crowdRemoved: boolean };
  /** What the isolation checks found before the step. */
  isolation: { pinsHeld: boolean | null; crowdSame: boolean | null; handleLeaks: string[]; handleReset: string; reopened: boolean };
  note?: string;
}

export interface RunSummary {
  schema: typeof STEPS_SCHEMA;
  label: string;
  startedAt: string;
  endedAt: string | null;
  steps: StepRecord[];
  exitCode: number;
  complete: boolean;
}

const exitOf = (steps: readonly StepRecord[]): number => {
  const bad = steps.find((s) => s.exitCode !== null && s.exitCode !== 0);
  if (bad) return bad.exitCode!;
  return steps.some((s) => s.status === 'skipped') ? EXIT_STEPS_SKIPPED : 0;
};

export function summaryLines(r: RunSummary): string[] {
  const out = [`[perf-steps] ${r.steps.length} steps, exit ${r.exitCode}${r.complete ? '' : ' (INCOMPLETE: some steps did not run)'}`];
  for (const s of r.steps) {
    out.push(`[perf-steps]   ${s.label}: ${s.status}${s.exitCode === null ? '' : ` exit ${s.exitCode}`}${s.durationS === null ? '' : ` in ${s.durationS.toFixed(0)} s`}; prep ${s.prep.kind}${s.prep.sessionOpened ? ' (page opened)' : ''}${s.isolation.reopened ? ' (page REOPENED for isolation)' : ''}${s.note ? `; ${s.note}` : ''}`);
  }
  return out;
}

/** The URL with its tool tag removed, params sorted: two steps whose page loads the same things compare equal. Never printed. */
export function urlKey(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete('cb');
    u.searchParams.sort();
    return u.toString();
  } catch { return url; }
}

const sameViewport = (a: { width: number; height: number } | null, b: { width: number; height: number }): boolean => !!a && a.width === b.width && a.height === b.height;

/**
 * Run the steps in order on one shared session. `parsed` is each step's `StepTool.parse` result (parsed before the lock, so a bad step fails before anything is taken).
 * Returns the summary (also written to <out>/<label>/steps.json after every step). Never throws for a step's own failure; a failure of the host itself (a login that
 * never completes) propagates after the session is closed and the crowd removed, so the caller's restore still runs.
 */
export async function runSteps(
  steps: readonly StepSpec[], parsed: readonly ParsedStep[], labels: readonly string[],
  host: StepHost, pre: PreflightResult, o: RunOptions,
): Promise<RunSummary> {
  const root = join(o.outRoot, o.label);
  mkdirSync(root, { recursive: true });
  const t0 = o.now();
  const summary: RunSummary = { schema: STEPS_SCHEMA, label: o.label, startedAt: new Date(t0).toISOString(), endedAt: null, steps: [], exitCode: 0, complete: false };
  const flush = (): void => { summary.exitCode = exitOf(summary.steps); writeFileSync(join(root, 'steps.json'), JSON.stringify(summary, null, 2) + '\n'); };

  let session: StepSession | null = null;
  let sessionUrl: string | null = null;
  let viewport: { width: number; height: number } | null = null;
  /** The acDebug switch readings right after the last scenario prep: what a later step must find again (null until a prep has run on this page). */
  let baseline = null as Record<string, string> | null;
  let state: SessionState | null = null;
  let stop = false;
  /**
   * The scenario whose prep left CHARACTER state (a realm, prep commands, a god-mode fight) on the account and that has not been undone yet. This is a server-side fact, so it
   * outlives `state` and the page: a session reopened for another URL, a tool that failed before its prep finished and a dead page all null `state`, and the next step must still
   * reset the account when it does not set the same things itself. Set BEFORE a step's own prep runs (a goto that fails halfway has still sent its commands); cleared only by a
   * reset that held.
   */
  let dirty: PerfScenario | null = null;
  /** Why the rest of the list is not run (a failed account reset: every later measurement would be taken in the wrong realm or as a god), or null. */
  let halted: string | null = null;
  /** Seconds the longest step that ended OK took: the estimate for a step that gave none (never below DEFAULT_UNKNOWN_EST_S). */
  let longestS = 0;

  const closeSession = async (): Promise<void> => {
    const s = session; session = null; sessionUrl = null; viewport = null; baseline = null;
    if (s) { try { await s.close(); } finally { await host.closeOwnPages(); } }
  };
  /** Leave the scenario the session is prepared for: take its crowd away. The page stays. */
  const dropState = async (removeCrowd: boolean): Promise<boolean> => {
    const st = state; state = null;
    if (st && removeCrowd && session && hasSpawn(st.scenario)) { await host.removeCrowd(session.page, st.scenario); return true; }
    return false;
  };

  try {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!, p = parsed[i]!, label = labels[i]!, dir = join(root, label);
      const rec: StepRecord = {
        index: i + 1, label, tool: step.tool, scenario: step.scenario, exitCode: null, status: 'skipped', startedAt: null, durationS: null, dir,
        prep: { kind: 'fresh', reason: '', sessionOpened: false, resized: false, accountReset: null, crowdRemoved: false },
        isolation: { pinsHeld: null, crowdSame: null, handleLeaks: [], handleReset: 'not needed', reopened: false },
      };
      summary.steps.push(rec);
      // Not started: a stop was asked, an earlier step failed under --stop-on-fail, or the budget cannot fit this step.
      const elapsed = o.now() - t0;
      const estS = step.estS ?? Math.max(Math.ceil(longestS), DEFAULT_UNKNOWN_EST_S);
      const why = halted ? `not run: ${halted}`
        : stop || o.shouldStop?.() ? 'stopped (a signal, or an earlier step failed with --stop-on-fail)'
        : o.deadlineMs !== null && elapsed + estS * 1000 > o.deadlineMs - START_MARGIN_MS ? `not started: ${Math.round(elapsed / 1000)} s of the command's ${Math.round(o.deadlineMs / 1000)} s are used, the step needs about ${estS} s${step.estS ? '' : ' (no estS: assumed)'} and the restore reserve must stay free`
          : null;
      if (why) { rec.note = why; o.log(`[perf-steps] ${label}: skipped, ${why}`); flush(); continue; }

      rec.startedAt = new Date(o.now()).toISOString();
      const tStep = o.now();
      rec.status = 'running'; flush(); // a run killed mid-step still names the step it died in
      o.log(`[perf-steps] ${label}: start (${step.tool} on ${step.scenario})`);
      try {
        const url = urlKey(await p.url());
        // 1. The session: the page URL carries the page switches (an ablation's base params, --param): another URL is another page.
        if (session && sessionUrl !== url) {
          o.log(`[perf-steps] ${label}: the step needs another page URL (its pins, base params or --param differ): closing the session and logging in again`);
          rec.prep.crowdRemoved = await dropState(true);
          await closeSession();
        }
        if (!session) {
          session = await host.openSession({ url: await p.url(), viewport: p.viewport, scenario: p.scenario });
          sessionUrl = url; viewport = p.viewport; rec.prep.sessionOpened = true;
          state = null;
        } else if (!sameViewport(viewport, p.viewport)) {
          await session.setViewport(p.viewport); viewport = p.viewport; rec.prep.resized = true;
          await o.sleep(RESIZE_SETTLE_MS);
        }
        // 2. Switches a previous step left behind: put them back, prove it by reading them again, and when that fails open the page again (the one way to be sure).
        if (!rec.prep.sessionOpened && baseline) {
          const leaks = handleLeaks(baseline, await host.readHandles(session.page));
          rec.isolation.handleLeaks = leaks;
          if (leaks.length) {
            let sent = 0;
            for (const l of leaks) {
              const key = l.slice(0, l.indexOf(':'));
              const js = handleResetJs(key, baseline[key]);
              if (js) { await session.page.evaluate(js); sent++; }
            }
            const after = handleLeaks(baseline, await host.readHandles(session.page));
            if (after.length === 0) rec.isolation.handleReset = `put back (${sent} switch${sent === 1 ? '' : 'es'}): ${leaks.join('; ')}`;
            else {
              rec.isolation.handleReset = `could not put back (${after.join('; ')}): page reopened`;
              o.log(`[perf-steps] ${label}: isolation: a previous step left ${after.join('; ')}; reopening the page`);
              rec.prep.crowdRemoved = await dropState(true);
              await closeSession();
              session = await host.openSession({ url: await p.url(), viewport: p.viewport, scenario: p.scenario });
              sessionUrl = url; viewport = p.viewport; rec.prep.sessionOpened = true; rec.isolation.reopened = true;
            }
          }
        }
        // 3. The scenario.
        let tr = planTransition(state, p.scenario, p.spawns);
        let prepared: PreparedScenario | null = null;
        if (tr.kind === 'reuse' || tr.kind === 'repin') {
          const st: SessionState = state!;
          const rep = await host.applyPins(session.page, p.scenario);
          const hash = st.crowdHash === null ? null : await host.crowdHash(session.page, p.scenario);
          rec.isolation.pinsHeld = rep.held;
          rec.isolation.crowdSame = st.crowdHash === null ? null : hash === st.crowdHash;
          if (rep.held && rec.isolation.crowdSame !== false) { prepared = { rendererAtLogin: st.prepared.rendererAtLogin, report: rep }; state = { ...st, scenario: p.scenario, prepared }; }
          else {
            const bad = !rep.held ? `the pins did not hold (${rep.checks.filter((c) => !c.ok).map((c) => c.pin).join(', ')})` : 'the crowd is not where the prep left it';
            o.log(`[perf-steps] ${label}: assert failed (${bad}): preparing the scenario again`);
            tr = { kind: 'reprep', reason: `${tr.kind} assertion failed: ${bad}`, resetAccount: false, removeCrowd: true };
          }
        }
        if (tr.kind === 'move' || tr.kind === 'reprep') rec.prep.crowdRemoved = await dropState(tr.removeCrowd);
        // The account: whatever an earlier scenario's prep left on the character is undone here when this scenario does not set the same things itself, whatever happened to the page since.
        if (!prepared) {
          if (dirty && needsAccountReset(dirty, p.scenario)) {
            let held = false;
            try { held = await host.resetAccount(session.page, dirty); } catch (e) { o.log(`[perf-steps] ${label}: the account reset threw: ${(e as Error).message}`); }
            rec.prep.accountReset = held;
            if (held) dirty = null;
            else {
              // Not run: this step, and every later one, would measure in the wrong realm or as a god and still exit 0. The final restore decides what the character ends as.
              halted = `the account reset before ${label} did not hold (the earlier scenario ${dirty.name} left realm, prep or god state on the character); the remaining steps are not run and the restore goes first`;
              rec.status = 'error'; rec.exitCode = 1; rec.note = 'account reset did not hold: step not run'; rec.prep.kind = tr.kind; rec.prep.reason = tr.reason;
              state = null;
              o.log(`[perf-steps] ${label}: ${halted}`);
              continue;
            }
          }
          if (leavesAccountState(p.scenario)) dirty = p.scenario;
        }
        rec.prep.kind = tr.kind; rec.prep.reason = tr.reason;
        // 4. The step.
        let justPrepared: PreparedScenario | null = null, hash: string | null = null;
        const ctx: StepRunContext = {
          session, pre, prepared, log: o.log,
          marker: { runner: 'perf-steps', stepIndex: i + 1, prepKind: tr.kind, pageOpenedThisStep: rec.prep.sessionOpened, scenarioPreparedByRunner: prepared !== null },
          onPrepared: async (pp) => {
            justPrepared = pp;
            hash = await host.crowdHash(session!.page, p.scenario).catch(() => null);
            // The switch readings of the freshly prepared scenario (pins applied, nothing ablated yet) are what every later step must find again.
            baseline = await host.readHandles(session!.page).catch(() => null);
          },
        };
        let code: number;
        try { code = await p.run(ctx); } catch (e) { code = 1; rec.status = 'error'; rec.note = `threw: ${(e as Error).message}`.slice(0, 300); o.log(`[perf-steps] ${label}: ${(e as Error).stack ?? String(e)}`); }
        rec.exitCode = code;
        if (rec.status !== 'error') rec.status = code === 0 ? 'ok' : 'failed';
        // 5. What the page holds now.
        if (justPrepared) state = { scenario: p.scenario, prepared: justPrepared, spawned: p.spawns && hasSpawn(p.scenario), crowdHash: hash };
        else if (!prepared) {
          // The tool failed before its prep finished: whatever it spawned is still standing.
          if (p.spawns && hasSpawn(p.scenario)) await host.removeCrowd(session.page, p.scenario);
          state = null;
        }
        if (!(await host.alive(session.page))) { o.log(`[perf-steps] ${label}: the page no longer answers; the next step logs in again`); state = null; await closeSession().catch(() => undefined); }
      } catch (e) {
        rec.exitCode = 1; rec.status = 'error'; rec.note = `runner error: ${(e as Error).message}`.slice(0, 300);
        o.log(`[perf-steps] ${label}: ${(e as Error).stack ?? String(e)}`);
        state = null;
        await closeSession().catch(() => undefined);
      } finally {
        rec.durationS = (o.now() - tStep) / 1000;
        if (rec.status === 'ok' && rec.durationS > longestS) longestS = rec.durationS; // a failed step (a quick refusal, or a long hang) says nothing about how long a good one takes
        if (rec.exitCode !== null && rec.exitCode !== 0 && o.stopOnFail) stop = true;
        flush();
        o.log(`[perf-steps] ${label}: ${rec.status}${rec.exitCode === null ? '' : ` (exit ${rec.exitCode})`} in ${rec.durationS.toFixed(0)} s`);
      }
    }
  } finally {
    // The crowd goes before the page does; the character itself is perf-with-restore's, after this returns.
    try { await dropState(true); } catch (e) { o.log(`[perf-steps] crowd cleanup failed: ${(e as Error).message}`); }
    try { await closeSession(); } catch (e) { o.log(`[perf-steps] closing the session failed: ${(e as Error).message}`); }
    summary.endedAt = new Date(o.now()).toISOString();
    summary.complete = summary.steps.every((s) => s.status !== 'skipped');
    flush();
  }
  return summary;
}
