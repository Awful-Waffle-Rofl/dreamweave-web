/**
 * The step-list runner (tools/perf-steps.ts, tools/lib/perf-steps-lib.ts, perf-step-prep.ts, perf-step-tools.ts) and the pixel probes' untrusted-heading retry
 * (tools/lib/perf-pixel-retry.ts, probe-indoor-shots, perf-pixel-twin).
 *
 * Everything here runs the shipped code against a fake host / fake page, and asserts on what the host and the tools RECEIVE (the calls, their order and their arguments), never on
 * source text:
 *  - step parsing and the flags the runner owns;
 *  - planTransition: which prep a step gets (fresh, reuse, repin, move, reprep) and when the account is reset;
 *  - runSteps: sequencing (one login, one prep per scenario), isolation between steps (pins re-applied, leaked switches put back or the page reopened, a moved crowd), per-step
 *    output directories, per-step exit codes, a failing step not stopping the next, the budget, and the restore: perf-with-restore around the runner restores exactly once, whatever
 *    the steps ended with;
 *  - the retry: a heading whose positive control could not hide its target is asked again, any other untrusted reason is not.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadScenario, sceneFlagFor, type PerfPage, type PerfScenario, type PinReport } from '../tools/lib/perf-scenario.ts';
import {
  OVERRIDE_SETTERS, handleLeaks, handleResetJs, needsAccountReset, planTransition, sceneKey, type SessionState,
} from '../tools/lib/perf-step-prep.ts';
import {
  DEFAULT_UNKNOWN_EST_S, EXIT_STEPS_SKIPPED, RESIZE_SETTLE_MS, StepUsageError, parseInlineStep, parseStepFile, runSteps, stepLabels, tokenize, urlKey,
  type ParsedStep, type StepHost, type StepRunContext, type StepSession, type StepSpec,
} from '../tools/lib/perf-steps-lib.ts';
import { installStopSignal, parseStepsArgs, planFlags, resetAccountVia, restoreCoverageGap } from '../tools/perf-steps.ts';
import { parseAll, stepTools } from '../tools/lib/perf-step-tools.ts';
import { NOT_MEASURED } from '../tools/lib/perf-preflight.ts';
import { EXIT_RESTORE_FAILED, RESTORE_CROWDS_ENV, parseWithRestoreArgs, runCommandWithDeadline, withRestore, type WithRestoreDeps } from '../tools/perf-with-restore.ts';
import { EventEmitter } from 'node:events';
import { INJ_MIN_PIXELS, ARMS, COMPARISONS, FINISH_INSTALL_JS, INSTALL_TWIN_JS, sampleTwinTask, type ArmRecord, type SampleResult } from '../tools/lib/pixel-twin-lib.ts';
import { DEFAULT_PROBE_RETRIES, RETRY_WAIT_MS, isRetriableUntrusted, parseRetries, retrySummary, withProbeRetries } from '../tools/lib/perf-pixel-retry.ts';
import { shotTask, shotsOnSession, untrustedReasons, type ShotResult } from '../tools/probe-indoor-shots.ts';
import { readRendererJs } from '../tools/lib/perf-renderer.ts';
import { DEFAULT_WARM, parseArgs as parseTwinArgs, twinOnSession } from '../tools/perf-pixel-twin.ts';
import { ablateOnSession, type AblateOptions, type PerfAblateDeps } from '../tools/perf-ablate.ts';
import { FULL_WORLD, createFakeWorld } from './_harness/perfAblateWorld.ts';
import type { PreparedScenario } from '../tools/lib/perf-step-prep.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perf-steps-')); tmps.push(d); return d; };
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------------------------------------------------
// Scenarios: real files for the plain cases, derived copies for crowd / combat / realm shapes.

const hub = loadScenario('drift-hub-wall');
const hubWithPins = (over: Partial<PerfScenario['pins']>): PerfScenario => ({ ...hub, pins: { ...hub.pins, ...over } });
const tent = loadScenario('tent-a1a4-h96');
const dungeon = loadScenario('dungeon-1');
const withCrowd = (s: PerfScenario, name: string): PerfScenario => ({ ...s, name, population: { ...s.population, spawn: [{ wcid: 1, count: 3, ring: { radiusM: 8 } }] } });
const crowdA = withCrowd(tent, 'crowd-a');
const combat: PerfScenario = { ...crowdA, name: 'combat-a', prep: ['@god'], population: { ...crowdA.population, combat: true } };
const realm11: PerfScenario = { ...tent, name: 'realm-11', realm: 11 };

describe('step parsing', () => {
  it('tokenize groups quoted words and drops the quotes', () => {
    expect(tokenize(`indoor-shots drift-hub-wall --on 'window.a(true)' --off "window.a(false)"`)).toEqual(['indoor-shots', 'drift-hub-wall', '--on', 'window.a(true)', '--off', 'window.a(false)']);
    expect(() => tokenize(`a 'b`)).toThrow(StepUsageError);
  });
  it('an inline step is tool, scenario, then the tool args', () => {
    expect(parseInlineStep('ablate drift-hub-wall --ablate objects.anim --slices 8')).toEqual({ tool: 'ablate', scenario: 'drift-hub-wall', args: ['--ablate', 'objects.anim', '--slices', '8'] });
    expect(() => parseInlineStep('ablate')).toThrow(/<tool> <scenario>/);
    expect(() => parseInlineStep('frobnicate x')).toThrow(/tool must be one of/);
  });
  it('a step file is an array or {steps}, and each step is validated', () => {
    const a = parseStepFile(JSON.stringify([{ scenario: 's', tool: 'ablate', args: ['--ablate', 'x'], id: 'one', estS: 60 }]));
    expect(a).toEqual([{ tool: 'ablate', scenario: 's', args: ['--ablate', 'x'], id: 'one', estS: 60 }]);
    expect(parseStepFile(JSON.stringify({ steps: [{ scenario: 's', tool: 'pixel-twin' }] }))[0]!.args).toEqual([]);
    expect(() => parseStepFile('{')).toThrow(/not JSON/);
    expect(() => parseStepFile('[]')).toThrow(/non-empty/);
    expect(() => parseStepFile(JSON.stringify([{ scenario: 's', tool: 'ablate', id: 'a b' }]))).toThrow(/id must be/);
  });
  it('the flags the runner owns are refused in a step, not silently overridden', () => {
    for (const f of ['--scenario', '--label', '--runs-dir', '--out', '--attach', '--preflight-ports', '--attended']) {
      expect(() => parseStepFile(JSON.stringify([{ scenario: 's', tool: 'ablate', args: [f, 'x'] }])), f).toThrow(/owned by the step runner/);
    }
  });
  it('each step gets its own NN-id label, and two steps with one id are refused', () => {
    const steps: StepSpec[] = [{ tool: 'ablate', scenario: 'a', args: [] }, { tool: 'indoor-shots', scenario: 'a', args: [] }, { tool: 'ablate', scenario: 'a', args: [], id: 'again' }];
    expect(stepLabels(steps)).toEqual(['01-ablate-a', '02-indoor-shots-a', '03-again']);
    expect(() => stepLabels([steps[0]!, steps[0]!])).toThrow(/two steps are named/);
  });
  it('the CLI arguments: steps, budget from SIM_BUDGET_S, the reserve check, plan flags, a bad flag', () => {
    const file = JSON.stringify([{ scenario: 'drift-hub-wall', tool: 'ablate', args: [] }]);
    const read = (): string => file;
    const o = parseStepsArgs(['--steps', 'x.json', '--out', '/o', '--label', 'L', '--stop-on-fail'], { SIM_BUDGET_S: '1500' } as NodeJS.ProcessEnv, () => new Date(0), read);
    expect(o).toMatchObject({ out: '/o', label: 'L', stopOnFail: true, budgetS: 1500, reserveS: 240, plan: 'none' });
    expect(parseStepsArgs(['plan', '--steps', 'x.json', '--crowd-flags'], {}, () => new Date(0), read).plan).toBe('crowd-flags');
    expect(() => parseStepsArgs(['--steps', 'x.json', '--budget-s', '100'], {}, () => new Date(0), read)).toThrow(/no room for the restore reserve/);
    expect(() => parseStepsArgs(['--steps', 'x.json', '--bogus'], {}, () => new Date(0), read)).toThrow(/unknown argument/);
    // a top-level --param applied to no step: refused, not swallowed (a page param goes in the step's own args)
    expect(() => parseStepsArgs(['--steps', 'x.json', '--param', 'doorwayflood=0'], {}, () => new Date(0), read)).toThrow(/unknown argument '--param'/);
    expect(() => parseStepsArgs([], {}, () => new Date(0), read)).toThrow(/give the steps/);
    expect(() => parseStepsArgs(['--steps', 'x.json', '--step', 'ablate a'], {}, () => new Date(0), read)).toThrow(/not both/);
    expect(parseStepsArgs(['--step', 'ablate drift-hub-wall', '--step', 'pixel-twin tent-a1a4-h96'], {}, () => new Date(0), read).steps.map((s) => s.tool)).toEqual(['ablate', 'pixel-twin']);
  });
  it('plan flags: distinct scenarios in first-use order, one --scene flag per place', () => {
    const f = planFlags([hub, tent, hub]);
    expect(f.crowd).toEqual(['drift-hub-wall', 'tent-a1a4-h96']);
    expect(f.scene).toHaveLength(2);
    expect(f.scene).toEqual([sceneFlagFor(hub), sceneFlagFor(tent)]);
    expect(f.scene[0]).toBe('--scene 1:0x0007'); // the hub's realm 1 and landblock 0x0007
  });
  it('urlKey ignores the tool tag and the parameter order, never the rest', () => {
    expect(urlKey('http://h/?a=1&cb=perf-ablate&b=2')).toBe(urlKey('http://h/?b=2&a=1&cb=other'));
    expect(urlKey('http://h/?a=1&doorwayflood=0')).not.toBe(urlKey('http://h/?a=1'));
  });
});

describe('the real tools as steps', () => {
  const tools = stepTools({ deps: {} as never, env: {} });
  const where = { runDir: '/out/run', attended: false };
  const parse = (steps: StepSpec[]) => parseAll(steps, stepLabels(steps), tools, where);

  it('the shipped step files parse with every tool\'s own parser', () => {
    for (const f of ['hub-chain.json', 'two-scenes.json']) {
      const steps = parseStepFile(readFileSync(join(__dirname, '..', 'perf-lab', 'steps', f), 'utf8'), f);
      const parsed = parse(steps);
      expect(parsed.map((p) => p.scenario.name)).toEqual(steps.map((s) => s.scenario));
    }
  });
  it('each tool says what it spawns and which window it wants', () => {
    const [a, s, t] = parse([
      { tool: 'ablate', scenario: 'drift-hub-wall', args: ['--ablate', 'objects.anim'] },
      { tool: 'indoor-shots', scenario: 'drift-hub-wall', args: ['--on', 'A()', '--off', 'B()'] },
      { tool: 'pixel-twin', scenario: 'drift-hub-wall', args: ['--time-of-day', '0.25'] },
    ]);
    expect([a!.spawns, s!.spawns, t!.spawns]).toEqual([true, false, true]);
    expect(a!.viewport).toEqual({ width: 1568, height: 775 });
    expect(s!.viewport).toEqual({ width: 1280, height: 800 });
    expect(t!.scenario.pins.timeOfDay).toBe(0.25);
    // the pixel twin's override is another pin set on the same scene: a re-pin, not a move
    expect(planTransition({ scenario: a!.scenario, prepared: {} as never, spawned: false, crowdHash: null }, t!.scenario, true).kind).toBe('repin');
  });
  it('a bad step names its position and tool: an unknown ablation, a missing --on, an unknown shots flag, an unknown scenario, a repeated id', () => {
    expect(() => parse([{ tool: 'ablate', scenario: 'drift-hub-wall', args: ['--ablate', 'nope'] }])).toThrow(/step 1 \(ablate drift-hub-wall\): .*unknown ablation/);
    expect(() => parse([{ tool: 'indoor-shots', scenario: 'drift-hub-wall', args: ['--off', 'B()'] }])).toThrow(/--on .* required/);
    expect(() => parse([{ tool: 'indoor-shots', scenario: 'drift-hub-wall', args: ['--on', 'A()', '--off', 'B()', '--bogus', '1'] }])).toThrow(/unknown flag '--bogus'/);
    expect(() => parse([{ tool: 'pixel-twin', scenario: 'no-such-scenario', args: [] }])).toThrow(/step 1/);
    expect(() => parse([{ tool: 'pixel-twin', scenario: 'drift-hub-wall', args: ['--retries', '99'] }])).toThrow(/--retries/);
  });
});

describe('planTransition', () => {
  const state = (s: PerfScenario, spawned = false, crowdHash: string | null = null): SessionState => ({ scenario: s, prepared: { rendererAtLogin: {} as never, report: {} as never }, spawned, crowdHash });
  it('no state: fresh', () => { expect(planTransition(null, hub, true).kind).toBe('fresh'); });
  it('the same scenario: reuse; the same scene with other pins: repin (no teleport)', () => {
    expect(planTransition(state(hub), hub, true).kind).toBe('reuse');
    expect(planTransition(state(hub), hubWithPins({ timeOfDay: 0.123 }), true).kind).toBe('repin');
  });
  it('another scene: move, removing the old crowd only when one stands', () => {
    expect(planTransition(state(hub), tent, true)).toMatchObject({ kind: 'move', removeCrowd: false });
    expect(planTransition(state(crowdA, true), tent, true)).toMatchObject({ kind: 'move', removeCrowd: true });
  });
  it('a combat scenario is never reused; a crowd the previous step did not spawn (or one this step does not want) forces a re-prep', () => {
    expect(planTransition(state(combat, true), combat, true)).toMatchObject({ kind: 'reprep', removeCrowd: true });
    expect(planTransition(state(crowdA, false), crowdA, true)).toMatchObject({ kind: 'reprep', removeCrowd: false });
    expect(planTransition(state(crowdA, true), crowdA, false)).toMatchObject({ kind: 'reprep', removeCrowd: true });
    expect(planTransition(state(crowdA, true), crowdA, true).kind).toBe('reuse');
  });
  it('the account is reset between scenarios only when the old one left state the new one does not set again', () => {
    expect(needsAccountReset(tent, dungeon)).toBe(false);
    expect(needsAccountReset(hub, tent)).toBe(true); // the hub's prep says `@attackable off` and the tent does not say it again
    expect(needsAccountReset(realm11, tent)).toBe(true);
    expect(needsAccountReset(realm11, { ...tent, realm: 12 })).toBe(false);
    expect(needsAccountReset(combat, crowdA)).toBe(true);
    expect(needsAccountReset({ ...tent, prep: ['@attackable off'] }, { ...tent, prep: ['@attackable off'] })).toBe(false);
    expect(needsAccountReset({ ...tent, prep: ['@attackable off'] }, tent)).toBe(true);
    expect(planTransition(state(realm11), tent, true)).toMatchObject({ kind: 'move', resetAccount: true });
  });
  it('sceneKey ignores pins, name and notes but not the place or the crowd', () => {
    expect(sceneKey(hub)).toBe(sceneKey({ ...hubWithPins({ timeOfDay: 0.1 }), name: 'other', notes: 'x' }));
    expect(sceneKey(hub)).not.toBe(sceneKey(tent));
    expect(sceneKey(tent)).not.toBe(sceneKey(crowdA));
  });
  it('handleLeaks ignores the handles that change on their own; handleResetJs builds the setter call from the baseline, or null for an unknown handle', () => {
    expect(handleLeaks({ a: '1', 'terrainPool.frustumCulled': 'on' }, { a: '1', 'terrainPool.frustumCulled': 'off' })).toEqual([]);
    expect(handleLeaks({ 'acDebug.unreachedObjects': 'null' }, { 'acDebug.unreachedObjects': 'false' })).toEqual(['acDebug.unreachedObjects: null -> false']);
    expect(handleResetJs('acDebug.unreachedObjects', 'null')).toContain('d.setUnreachedObjects(null)');
    expect(handleLeaks({ 'acDebug.unreachedEmitters': 'null' }, { 'acDebug.unreachedEmitters': 'false' })).toEqual(['acDebug.unreachedEmitters: null -> false']);
    expect(handleResetJs('acDebug.unreachedEmitters', 'null')).toContain('d.setUnreachedEmitters(null)');
    expect(handleResetJs('acDebug.doorwayQuery', 'true/false')).toContain('d.setDoorwayQuery(true, false)');
    expect(handleResetJs('renderer.render', 'proto')).toBeNull();
    expect(Object.keys(OVERRIDE_SETTERS).every((k) => k.startsWith('acDebug.'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A fake host and fake tools, recording every call in one ordered log.

interface FakeOpts {
  /** pins report held per applyPins call (default true). */
  pinsHeld?: () => boolean;
  /** the crowd hash returned (default 'h1'). */
  hash?: () => string | null;
  /** handles returned by readHandles, in call order (the last one repeats). */
  handles?: Array<Record<string, string>>;
  /** acDebug scripts that put a handle back: when the page evaluates one of these, readHandles answers `afterReset`. */
  afterReset?: Record<string, string>;
  applyThrows?: boolean;
  /** the account reset's answer (default true); `resetThrows` makes it throw. */
  resetOk?: boolean;
  resetThrows?: boolean;
  aliveAfter?: (n: number) => boolean;
}

function fakeHost(log: string[], o: FakeOpts = {}): StepHost & { sessions: number; evals: string[] } {
  let handleCalls = 0, resetSeen = false, applyCalls = 0, aliveCalls = 0;
  const evals: string[] = [];
  const host = {
    sessions: 0, evals,
    async openSession(spec: { url: string; viewport: { width: number; height: number }; scenario: PerfScenario }): Promise<StepSession> {
      host.sessions++;
      log.push(`open ${spec.scenario.name} ${spec.viewport.width}x${spec.viewport.height}`);
      const page: PerfPage = { evaluate: async (js: string) => { evals.push(js); if (/setUnreachedObjects\(null\)/.test(js)) resetSeen = true; return null; }, waitForTimeout: async () => undefined };
      return { page, setViewport: async (v) => { log.push(`viewport ${v.width}x${v.height}`); }, close: async () => { log.push('close'); } };
    },
    closeOwnPages: async () => { log.push('closeOwnPages'); },
    async applyPins(_p: PerfPage, s: PerfScenario): Promise<PinReport> {
      applyCalls++;
      if (o.applyThrows && applyCalls === 1) throw new Error('page gone');
      log.push(`applyPins ${s.name} tod ${s.pins.timeOfDay}`);
      const held = o.pinsHeld ? o.pinsHeld() : true;
      return { held, checks: held ? [] : [{ pin: 'heading', want: 1, got: 2, ok: false }], state: {} as never };
    },
    async readHandles(): Promise<Record<string, string>> {
      const list = o.handles ?? [{ 'acDebug.unreachedObjects': 'null' }];
      const h = list[Math.min(handleCalls++, list.length - 1)]!;
      return resetSeen && o.afterReset ? o.afterReset : h;
    },
    async crowdHash(_p: PerfPage, s: PerfScenario): Promise<string | null> { return s.population.spawn?.length ? (o.hash ? o.hash() : 'h1') : null; },
    removeCrowd: async (_p: PerfPage, s: PerfScenario) => { log.push(`removeCrowd ${s.name}`); },
    resetAccount: async (_p: PerfPage, left: PerfScenario) => { log.push(`resetAccount ${left.name}`); if (o.resetThrows) throw new Error('reset blew up'); return o.resetOk ?? true; },
    alive: async () => (o.aliveAfter ? o.aliveAfter(++aliveCalls) : true),
  };
  return host;
}

interface FakeStep { scenario: PerfScenario; spawns?: boolean; viewport?: { width: number; height: number }; url?: string; code?: number; throws?: boolean; skipPrep?: boolean; tool?: StepSpec['tool'] }

/** A step whose "tool" prepares its scenario itself (calls onPrepared) unless it is handed `prepared`, and records what it received. */
function fakeParsed(log: string[], f: FakeStep, name: string): { spec: StepSpec; parsed: ParsedStep } {
  const spec: StepSpec = { tool: f.tool ?? 'ablate', scenario: f.scenario.name, args: [], id: name };
  const parsed: ParsedStep = {
    scenario: f.scenario, spawns: f.spawns ?? true, viewport: f.viewport ?? { width: 1568, height: 775 },
    url: async () => f.url ?? 'http://h/?degmul=1&cb=x',
    async run(ctx: StepRunContext): Promise<number> {
      log.push(`marker ${name} ${ctx.marker.prepKind} opened=${ctx.marker.pageOpenedThisStep} byRunner=${ctx.marker.scenarioPreparedByRunner} idx=${ctx.marker.stepIndex}`);
      if (ctx.prepared) log.push(`run ${name} prepared`);
      else {
        log.push(`run ${name} own-prep`);
        if (!f.skipPrep) await ctx.onPrepared({ rendererAtLogin: { gpu: 'g', canvas: { width: 1, height: 1 }, dpr: 1, pixelRatio: 1, software: false }, report: { held: true, checks: [], state: {} as never } });
      }
      if (f.throws) throw new Error('tool exploded');
      return f.code ?? 0;
    },
  };
  return { spec, parsed };
}

async function run(fs: FakeStep[], o: FakeOpts = {}, opts: { deadlineMs?: number | null; now?: () => number; stopOnFail?: boolean; estS?: number[]; shouldStop?: () => boolean; sleeps?: number[] } = {}) {
  const log: string[] = [];
  const host = fakeHost(log, o);
  const built = fs.map((f, i) => fakeParsed(log, f, `s${i + 1}`));
  const steps = built.map((b, i) => (opts.estS?.[i] !== undefined ? { ...b.spec, estS: opts.estS[i]! } : b.spec));
  const out = tmp();
  const summary = await runSteps(steps, built.map((b) => b.parsed), stepLabels(steps), host, NOT_MEASURED, {
    label: 'run', outRoot: out, attended: false, deadlineMs: opts.deadlineMs ?? null, now: opts.now ?? (() => 0), sleep: async (ms) => { opts.sleeps?.push(ms); },
    log: () => undefined, stopOnFail: opts.stopOnFail, shouldStop: opts.shouldStop,
  });
  return { summary, log, host, out };
}

describe('runSteps: sequencing', () => {
  it('three steps on one scenario: one login, one prep by the first tool, the later two re-apply the pins and run prepared', async () => {
    const { summary, log, host } = await run([{ scenario: hub }, { scenario: hub }, { scenario: hub }]);
    expect(host.sessions).toBe(1);
    expect(log.filter((l) => l.startsWith('open'))).toHaveLength(1);
    expect(log.filter((l) => l.endsWith('own-prep'))).toEqual(['run s1 own-prep']);
    expect(log.filter((l) => l.endsWith('prepared'))).toEqual(['run s2 prepared', 'run s3 prepared']);
    expect(log.filter((l) => l.startsWith('applyPins'))).toHaveLength(2);
    expect(summary.steps.map((s) => s.prep.kind)).toEqual(['fresh', 'reuse', 'reuse']);
    expect(summary.exitCode).toBe(0);
    expect(summary.complete).toBe(true);
    // the page is closed once, at the end, and never restored by the runner
    expect(log.filter((l) => l === 'close')).toHaveLength(1);
    expect(log.some((l) => l.startsWith('resetAccount'))).toBe(false);
  });

  it('a second scenario: the old crowd goes, the account is reset only when the old scenario left state, and there is still one login', async () => {
    const r = await run([{ scenario: crowdA }, { scenario: realm11, spawns: false }, { scenario: tent, spawns: false }]);
    expect(r.host.sessions).toBe(1);
    expect(r.summary.steps.map((s) => s.prep.kind)).toEqual(['fresh', 'move', 'move']);
    expect(r.log.indexOf('removeCrowd crowd-a')).toBeGreaterThan(r.log.indexOf('run s1 own-prep'));
    expect(r.log.indexOf('removeCrowd crowd-a')).toBeLessThan(r.log.indexOf('run s2 own-prep'));
    // crowd-a left nothing on the character, realm-11 did and tent does not set it again
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
    expect(r.summary.steps[2]!.prep.accountReset).toBe(true);
    expect(r.summary.steps[1]!.prep.accountReset).toBeNull();
  });

  it('the time-of-day override is a re-pin of the same scene: pins applied for the new scenario, no second own-prep', async () => {
    const r = await run([{ scenario: hub }, { scenario: hubWithPins({ timeOfDay: 0.123 }) }]);
    expect(r.summary.steps.map((s) => s.prep.kind)).toEqual(['fresh', 'repin']);
    expect(r.log).toContain('applyPins drift-hub-wall tod 0.123');
    expect(r.log.filter((l) => l.endsWith('own-prep'))).toHaveLength(1);
  });

  it('a step that needs another page URL logs in again (crowd removed first); another window size only resizes', async () => {
    const sleeps: number[] = [];
    const url = await run([{ scenario: hub, url: 'http://h/?a=1' }, { scenario: hub, url: 'http://h/?a=1&doorwayflood=0' }, { scenario: hub, url: 'http://h/?a=1&doorwayflood=0', viewport: { width: 1280, height: 800 } }], {}, { sleeps });
    expect(url.host.sessions).toBe(2);
    expect(url.summary.steps.map((s) => [s.prep.sessionOpened, s.prep.resized])).toEqual([[true, false], [true, false], [false, true]]);
    expect(url.log).toContain('viewport 1280x800');
    expect(sleeps).toContain(RESIZE_SETTLE_MS);
    // the reopened session prepares the scenario again with the tool's own prep
    expect(url.summary.steps[1]!.prep.kind).toBe('fresh');
  });

  it('a tool that failed before its prep finished leaves no state: the next step prepares again, and its crowd is removed', async () => {
    const r = await run([{ scenario: crowdA, skipPrep: true, code: 3 }, { scenario: crowdA }]);
    expect(r.log).toContain('removeCrowd crowd-a');
    expect(r.summary.steps.map((s) => s.prep.kind)).toEqual(['fresh', 'fresh']);
    expect(r.log.filter((l) => l.endsWith('own-prep'))).toHaveLength(2);
  });
});

describe('runSteps: isolation between steps', () => {
  it('pins that do not hold on a reused scenario: the step is prepared again by its tool, not run on a drifted scene', async () => {
    let n = 0;
    const r = await run([{ scenario: crowdA }, { scenario: crowdA }], { pinsHeld: () => n++ > 0 });
    expect(r.summary.steps[1]!.prep.kind).toBe('reprep');
    expect(r.summary.steps[1]!.prep.reason).toMatch(/assertion failed: the pins did not hold \(heading\)/);
    expect(r.summary.steps[1]!.isolation.pinsHeld).toBe(false);
    expect(r.log).toContain('removeCrowd crowd-a');
    expect(r.log.filter((l) => l.endsWith('own-prep'))).toHaveLength(2);
  });

  it('a crowd that is not where the prep left it: prepared again', async () => {
    const hashes = ['h1', 'moved'];
    let i = 0;
    const r = await run([{ scenario: crowdA }, { scenario: crowdA }], { hash: () => hashes[Math.min(i++, hashes.length - 1)]! });
    expect(r.summary.steps[1]!.isolation.crowdSame).toBe(false);
    expect(r.summary.steps[1]!.prep.kind).toBe('reprep');
  });

  it('a switch a step left set is put back and verified by reading the handles again; the page is not reopened', async () => {
    const r = await run([{ scenario: hub }, { scenario: hub }], { handles: [{ 'acDebug.unreachedObjects': 'null' }, { 'acDebug.unreachedObjects': 'false' }], afterReset: { 'acDebug.unreachedObjects': 'null' } });
    const iso = r.summary.steps[1]!.isolation;
    expect(iso.handleLeaks).toEqual(['acDebug.unreachedObjects: null -> false']);
    expect(iso.handleReset).toMatch(/^put back \(1 switch\)/);
    expect(iso.reopened).toBe(false);
    expect(r.host.sessions).toBe(1);
    expect(r.host.evals.some((e) => e.includes('setUnreachedObjects(null)'))).toBe(true);
  });

  it('a switch that cannot be put back reopens the page: the step then starts from a login, with its own prep', async () => {
    const r = await run([{ scenario: crowdA }, { scenario: crowdA }], { handles: [{ 'renderer.render': 'proto' }, { 'renderer.render': 'fn7' }, { 'renderer.render': 'fn7' }, { 'renderer.render': 'proto' }] });
    const s2 = r.summary.steps[1]!;
    expect(s2.isolation.reopened).toBe(true);
    expect(s2.isolation.handleReset).toMatch(/page reopened/);
    expect(r.host.sessions).toBe(2);
    expect(r.log.indexOf('removeCrowd crowd-a')).toBeLessThan(r.log.lastIndexOf('open crowd-a 1568x775'));
    expect(s2.prep.kind).toBe('fresh');
    expect(r.log.filter((l) => l.endsWith('own-prep'))).toHaveLength(2);
  });

  it('no leak: no reset, no reopen', async () => {
    const r = await run([{ scenario: hub }, { scenario: hub }]);
    expect(r.summary.steps[1]!.isolation).toMatchObject({ handleLeaks: [], handleReset: 'not needed', reopened: false });
  });
});

describe('runSteps: outputs, failures, the budget', () => {
  it('every step has its own directory under <out>/<label>, and steps.json lists the per-step exit codes', async () => {
    const r = await run([{ scenario: hub, code: 0 }, { scenario: hub, code: 4 }, { scenario: hub, code: 3 }]);
    const dirs = r.summary.steps.map((s) => s.dir);
    expect(new Set(dirs).size).toBe(3);
    expect(dirs.map((d) => d.slice(join(r.out, 'run').length + 1))).toEqual(['01-s1', '02-s2', '03-s3']);
    const file = JSON.parse(readFileSync(join(r.out, 'run', 'steps.json'), 'utf8')) as typeof r.summary;
    expect(file.steps.map((s) => s.exitCode)).toEqual([0, 4, 3]);
    expect(file.steps.map((s) => s.status)).toEqual(['ok', 'failed', 'failed']);
    expect(file.exitCode).toBe(4);
  });

  it('a failing step does not stop the next one; the session is still closed and the first failing code is the run\'s', async () => {
    const r = await run([{ scenario: hub, code: 3 }, { scenario: hub, code: 0 }]);
    expect(r.summary.steps.map((s) => s.exitCode)).toEqual([3, 0]);
    expect(r.summary.exitCode).toBe(3);
    expect(r.log[r.log.length - 1]).toBe('closeOwnPages');
    expect(r.log.filter((l) => l === 'close')).toHaveLength(1);
  });

  it('--stop-on-fail: the later steps are recorded as skipped and never run', async () => {
    const r = await run([{ scenario: hub, code: 3 }, { scenario: hub }], {}, { stopOnFail: true });
    expect(r.summary.steps.map((s) => s.status)).toEqual(['failed', 'skipped']);
    expect(r.log.some((l) => l.startsWith('run s2'))).toBe(false);
    expect(r.summary.complete).toBe(false);
    expect(r.summary.exitCode).toBe(3);
  });

  it('a step that throws is an error with exit 1 and the run goes on', async () => {
    const r = await run([{ scenario: hub, throws: true }, { scenario: hub }]);
    expect(r.summary.steps.map((s) => [s.status, s.exitCode])).toEqual([['error', 1], ['ok', 0]]);
    expect(r.summary.steps[0]!.note).toMatch(/^threw: tool exploded/);
    // a tool that threw after its prep leaves a usable page: the next step reuses it instead of logging in again
    expect(r.host.sessions).toBe(1);
    expect(r.summary.steps.map((x) => x.prep.kind)).toEqual(['fresh', 'reuse']);
  });

  it('a tool that fails before its prep finished: whatever it spawned is removed and the next step starts from a fresh prep', async () => {
    const r = await run([{ scenario: crowdA, skipPrep: true, code: 3 }, { scenario: crowdA }]);
    expect(r.summary.steps.map((x) => [x.status, x.exitCode])).toEqual([['failed', 3], ['ok', 0]]);
    expect(r.log.indexOf('removeCrowd crowd-a')).toBeGreaterThan(r.log.indexOf('run s1 own-prep'));
    expect(r.log.indexOf('removeCrowd crowd-a')).toBeLessThan(r.log.indexOf('run s2 own-prep'));
    expect(r.summary.steps[1]!.prep.kind).toBe('fresh');
  });

  it('a host failure inside a step is that step\'s error, the session is dropped and the next step logs in again', async () => {
    const r = await run([{ scenario: hub }, { scenario: hub }], { applyThrows: true });
    expect(r.summary.steps.map((s) => [s.status, s.exitCode])).toEqual([['ok', 0], ['error', 1]]);
    const r3 = await run([{ scenario: hub }, { scenario: hub }, { scenario: hub }], { applyThrows: true });
    expect(r3.summary.steps.map((s) => s.status)).toEqual(['ok', 'error', 'ok']);
    expect(r3.host.sessions).toBe(2);
    expect(r3.summary.steps[2]!.prep.kind).toBe('fresh');
  });

  it('a page that stopped answering ends the session; the next step logs in again', async () => {
    const r = await run([{ scenario: hub }, { scenario: hub }], { aliveAfter: (n) => n > 1 });
    expect(r.host.sessions).toBe(2);
    expect(r.summary.steps.map((s) => s.prep.sessionOpened)).toEqual([true, true]);
  });

  it('a step whose estimate does not fit before the command deadline is not started; all-ok-but-skipped exits 5', async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub }, 's2'), fakeParsed(log, { scenario: hub }, 's3')];
    const steps = [{ ...b[0]!.spec, estS: 100 }, { ...b[1]!.spec, estS: 400 }, { ...b[2]!.spec, estS: 60 }];
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { clock.t += 200_000; return original(ctx); };
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, {
      label: 'bud', outRoot: tmp(), attended: false, deadlineMs: 600_000, now: () => clock.t, sleep: async () => undefined, log: () => undefined,
    });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'skipped', 'ok']);
    expect(s.steps[1]!.note).toMatch(/not started/);
    expect(log.some((l) => l.startsWith('run s2'))).toBe(false);
    expect(s.exitCode).toBe(EXIT_STEPS_SKIPPED);
    expect(s.complete).toBe(false);
  });

  it('a stop request (SIGTERM) starts no further step', async () => {
    let stop = false;
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub }, 's2')];
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { stop = true; return original(ctx); };
    const steps = b.map((x) => x.spec);
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'st', outRoot: tmp(), attended: false, deadlineMs: null, now: () => 0, sleep: async () => undefined, log: () => undefined, shouldStop: () => stop });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'skipped']);
    expect(log.filter((l) => l === 'close')).toHaveLength(1);
  });
});

describe('perf-with-restore around the runner: restore once, also after failures', () => {
  async function wrapped(fs: FakeStep[], o: FakeOpts = {}): Promise<{ code: number; restores: string[][]; summaryCode: number }> {
    const restores: string[][] = [];
    let summaryCode = -1;
    const d: WithRestoreDeps = {
      runCommand: async () => { const r = await run(fs, o); summaryCode = r.summary.exitCode; return r.summary.exitCode; },
      runRestore: async (args) => { restores.push(args); return 0; },
      sleep: async () => undefined, log: () => undefined,
    };
    const opts = parseWithRestoreArgs(['--crowd', 'crowd-a', '--crowd', 'combat-a', '--', 'x']);
    return { code: await withRestore(opts, d), restores, summaryCode };
  }

  it('a clean run restores once, after the last step, with every scenario named once', async () => {
    const r = await wrapped([{ scenario: crowdA }, { scenario: combat }, { scenario: crowdA }]);
    expect(r.code).toBe(0);
    expect(r.restores).toEqual([['--crowd', 'crowd-a', '--crowd', 'combat-a', '--restore']]);
  });

  it('a failing step (and a throwing one) still ends in exactly one restore, and the run\'s own code is kept', async () => {
    const failing = await wrapped([{ scenario: crowdA, code: 3 }, { scenario: crowdA, throws: true }, { scenario: crowdA, code: 4 }]);
    expect(failing.restores).toHaveLength(1);
    expect(failing.code).toBe(3);
    expect(failing.summaryCode).toBe(3);
  });

  it('a restore that never reaches 0 is exit 79 whatever the steps did', async () => {
    const d: WithRestoreDeps = { runCommand: async () => 0, runRestore: async () => 2, sleep: async () => undefined, log: () => undefined };
    expect(await withRestore(parseWithRestoreArgs(['--crowd', 'crowd-a', '--', 'x']), d)).toBe(EXIT_RESTORE_FAILED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The retry

const resultFor = (over: Partial<ShotResult> = {}): ShotResult => ({
  ok: true, w: 4, h: 4, renders: { ON: 1, OFF: 1, ON2: 1, INJ: 1 }, on: { n: 0, maxD: 0, bbox: null }, repeat: { n: 0, maxD: 0 }, inj: { n: INJ_MIN_PIXELS + 5, maxD: 80, what: 'a door' },
  onB64: Buffer.alloc(64, 7).toString('base64'), offB64: Buffer.alloc(64, 7).toString('base64'), ...over,
});
const blind = (): ShotResult => resultFor({ inj: { n: 3, maxD: 2, what: 'a door' } });

describe('the untrusted-heading retry', () => {
  it('only the unobserved positive control is retriable', () => {
    expect(isRetriableUntrusted(untrustedReasons(blind()))).toBe(true);
    expect(isRetriableUntrusted(untrustedReasons(resultFor({ repeat: { n: 4, maxD: 1 } })))).toBe(false);
    expect(isRetriableUntrusted(untrustedReasons(resultFor({ repeat: { n: 4, maxD: 1 }, inj: { n: 0, maxD: 0, what: 'x' } })))).toBe(false);
    expect(isRetriableUntrusted(untrustedReasons(resultFor({ renders: { ON: 2, OFF: 1, ON2: 1, INJ: 1 } })))).toBe(false);
    expect(isRetriableUntrusted(untrustedReasons(resultFor({ ok: false, why: 'boom' })))).toBe(false);
    expect(isRetriableUntrusted([])).toBe(false);
  });

  it('withProbeRetries: recovers on a later attempt, stops at the cap, never retries another reason, waits between attempts', async () => {
    const seq = [blind(), blind(), resultFor()];
    let i = 0, waits = 0;
    const r = await withProbeRetries(async () => seq[i++]!, untrustedReasons, 2, async () => { waits++; });
    expect(r).toMatchObject({ attempts: 3, reasons: [] });
    expect(r.earlier.map((e) => e.attempt)).toEqual([1, 2]);
    expect(waits).toBe(2);
    let n = 0;
    const capped = await withProbeRetries(async () => { n++; return blind(); }, untrustedReasons, 2);
    expect(n).toBe(3);
    expect(capped.reasons.join()).toMatch(/positive control was not observed/);
    n = 0;
    const other = await withProbeRetries(async () => { n++; return resultFor({ repeat: { n: 9, maxD: 1 } }); }, untrustedReasons, 5);
    expect(n).toBe(1);
    expect(other.attempts).toBe(1);
    n = 0;
    await withProbeRetries(async () => { n++; return blind(); }, untrustedReasons, 0);
    expect(n).toBe(1);
  });

  it('parseRetries: the standalone default is 0 (the old verdicts), a step defaults to 2, 0 to 10, anything else a usage error; retrySummary counts recovered and still-untrusted', () => {
    expect(parseRetries(undefined)).toBe(0);
    expect(parseRetries(undefined, DEFAULT_PROBE_RETRIES)).toBe(2);
    expect(parseRetries('3', DEFAULT_PROBE_RETRIES)).toBe(3);
    expect(parseRetries('0')).toBe(0);
    expect(() => parseRetries('11')).toThrow();
    expect(() => parseRetries('x')).toThrow();
    expect(retrySummary([{ attempts: 1, untrusted: false }])).toBe('retries: none needed');
    expect(retrySummary([{ attempts: 3, untrusted: false }, { attempts: 2, untrusted: true }, { attempts: 1, untrusted: false }])).toBe('retries: 2 of 3 retried (3 extra attempts), 1 recovered, 1 still untrusted');
  });

  /** A fake page for shotsOnSession: answers the install tasks and hands out the scripted heading results. */
  function shotsPage(script: ShotResult[], waits: number[] = []): { page: PerfPage; calls: () => number } {
    let calls = 0;
    const task = shotTask('ON()', 'OFF()', 1);
    return {
      calls: () => calls,
      page: {
        evaluate: async (js: string) => {
          if (js === INSTALL_TWIN_JS) return { ok: true };
          if (js === FINISH_INSTALL_JS) return { found: true, seen: 1 };
          if (js === task) return script[Math.min(calls++, script.length - 1)];
          return null;
        },
        waitForTimeout: async (ms: number) => { waits.push(ms); },
      },
    };
  }
  const shotsDeps = { goto: async () => ({ arrived: true, report: { held: true, checks: [], state: {} as never } }), log: () => undefined };
  const shotOpts = (retries: number) => ({ headings: [90], onJs: 'ON()', offJs: 'OFF()', warm: 1, settleMs: 0, retries });

  it('probe-indoor-shots: a heading whose positive control was blind is asked again and ends trusted (exit 0), the attempts are in pixel-shots.json', async () => {
    const dir = tmp();
    const waits: number[] = [];
    const { page, calls } = shotsPage([blind(), resultFor()], waits);
    const code = await shotsOnSession(page, hub, shotOpts(2), dir, shotsDeps, { rendererAtLogin: {} as never, report: {} as never });
    expect(code).toBe(0);
    expect(calls()).toBe(2);
    expect(waits).toContain(RETRY_WAIT_MS);
    const j = JSON.parse(readFileSync(join(dir, 'pixel-shots.json'), 'utf8')) as { retries: number; rows: Array<{ attempts: number; untrusted: string[]; earlierUntrusted: Array<{ reasons: string[] }> }> };
    expect(j.retries).toBe(2);
    expect(j.rows[0]).toMatchObject({ attempts: 2, untrusted: [] });
    expect(j.rows[0]!.earlierUntrusted[0]!.reasons[0]).toMatch(/positive control was not observed/);
  });

  it('probe-indoor-shots: still blind after the retries is untrusted (exit 3) with 1 + retries attempts; a repeat-control failure is not retried; retries 0 is the old behaviour', async () => {
    const a = shotsPage([blind()]);
    expect(await shotsOnSession(a.page, hub, shotOpts(2), tmp(), shotsDeps, { rendererAtLogin: {} as never, report: {} as never })).toBe(3);
    expect(a.calls()).toBe(3);
    const b = shotsPage([resultFor({ repeat: { n: 5, maxD: 2 } })]);
    expect(await shotsOnSession(b.page, hub, shotOpts(2), tmp(), shotsDeps, { rendererAtLogin: {} as never, report: {} as never })).toBe(3);
    expect(b.calls()).toBe(1);
    const c = shotsPage([blind()]);
    expect(await shotsOnSession(c.page, hub, shotOpts(0), tmp(), shotsDeps, { rendererAtLogin: {} as never, report: {} as never })).toBe(3);
    expect(c.calls()).toBe(1);
  });

  it('probe-indoor-shots on a prepared scenario does not call goto; unprepared, it does once and hands the prep back', async () => {
    let gotos = 0;
    const deps = { goto: async () => { gotos++; return { arrived: true, report: { held: true, checks: [], state: {} as never } }; }, log: () => undefined };
    await shotsOnSession(shotsPage([resultFor()]).page, hub, shotOpts(0), tmp(), deps, { rendererAtLogin: {} as never, report: {} as never });
    expect(gotos).toBe(0);
    let got: unknown = null;
    await shotsOnSession(shotsPage([resultFor()]).page, hub, shotOpts(0), tmp(), deps, undefined, async (p) => { got = p; }, { gpu: 'g' } as never);
    expect(gotos).toBe(1);
    expect(got).toMatchObject({ rendererAtLogin: { gpu: 'g' } });
  });

  // The pixel twin: the same retry in its sample loop.
  const arm = (): ArmRecord => ({ renders: 1, walkOn: false, offscreenOn: false, lodOn: false, cutOn: false, offscreenFailed: false, cutWired: true, walks: 0, suppressed: 0, lodSkipped: 0, lodEvaluated: 0, cutClipInstances: 1, cutPlainInstances: 0, fillOn: false, fillSkipped: 0, pcullOn: false, pfreezeOn: false, pcullBounded: 0, pfreezeFrozen: 0, pfreezeEmitters: 0 });
  const sample = (inj: number): SampleResult => {
    const arms: SampleResult['arms'] = {};
    // which switch each arm turns on (the lib's own table: ALL and ALL2 every switch, OFF and INJ none, the others one each)
    const ON: Record<string, string[]> = {
      ALL: ['walkOn', 'offscreenOn', 'lodOn', 'cutOn', 'fillOn', 'pcullOn', 'pfreezeOn'], ALL2: ['walkOn', 'offscreenOn', 'lodOn', 'cutOn', 'fillOn', 'pcullOn', 'pfreezeOn'],
      WALK: ['walkOn'], OFFSCREEN: ['offscreenOn'], LOD: ['lodOn'], CUT: ['cutOn'], FILL: ['fillOn'], PCULL: ['pcullOn'], PFREEZE: ['pfreezeOn'],
    };
    for (const a of ARMS) arms[a] = { ...arm(), ...Object.fromEntries((ON[a] ?? []).map((k) => [k, true])) };
    // the particle in-view freeze must have had an emitter out of view in at least one sample, or the run is untrusted (main's judgeRun)
    arms.PFREEZE = { ...arms.PFREEZE!, pfreezeFrozen: 2, pfreezeEmitters: 5 };
    // the arms that must have had work to be able to differ (judgeSample: a PCULL arm that bounded nothing, a FILL arm that skipped no filler, prove nothing)
    arms.PCULL = { ...arms.PCULL!, pcullBounded: 3 };
    arms.FILL = { ...arms.FILL!, fillSkipped: 2 };
    const cmp: SampleResult['cmp'] = {};
    for (const [k] of COMPARISONS) cmp[k] = k === 'injVsOff' ? { n: inj, maxD: 9, bbox: [0, 0, 1, 1] } : { n: 0, maxD: 0, bbox: null };
    return { ok: true, w: 4, h: 4, arms, cmp, injected: { guid: 1, name: 'drudge', ndc: [0, 0], depth: 1 } };
  };

  async function twin(script: SampleResult[], retries: number): Promise<{ code: number; samples: number; json: { samples: Array<{ attempts: number; verdict: string }> } }> {
    let samples = 0;
    const task = sampleTwinTask({ warm: DEFAULT_WARM });
    const page: PerfPage = {
      evaluate: async (js: string) => {
        if (js === readRendererJs()) return { gpu: 'GPU', canvas: { width: 4, height: 4 }, dpr: 1, pixelRatio: 1 };
        if (js === INSTALL_TWIN_JS) return { ok: true };
        if (js === FINISH_INSTALL_JS) return { found: true, seen: 1 };
        if (js === task) return script[Math.min(samples++, script.length - 1)];
        return null;
      },
      waitForTimeout: async () => undefined,
    };
    const dir = tmp();
    const opts = parseTwinArgs(['--scenario', 'drift-hub-wall', '--frames', '1', '--span-ms', '0', '--settle-ms', '0', '--hold-ms', '0', '--retries', String(retries), '--label', 'tw', '--runs-dir', dir]);
    const deps = { log: () => undefined, now: () => new Date(0), readPins: async () => ({ held: true, checks: [], state: {} }) } as unknown as PerfAblateDeps;
    const code = await twinOnSession(opts, deps, hub, NOT_MEASURED, page, { rendererAtLogin: {} as never, report: {} as never });
    return { code, samples, json: JSON.parse(readFileSync(join(dir, 'tw', 'pixel-twin.json'), 'utf8')) };
  }

  it('perf-pixel-twin: a sample whose positive control was blind is sampled again; recovered it is trusted, the exit is 0 and the attempts are in the JSON', async () => {
    const r = await twin([sample(2), sample(INJ_MIN_PIXELS + 10)], 2);
    expect(r.code).toBe(0);
    expect(r.samples).toBe(2);
    expect(r.json.samples[0]).toMatchObject({ attempts: 2, verdict: 'identical' });
  });

  it('perf-pixel-twin: still blind after the retries is untrusted (exit 3); retries 0 samples once', async () => {
    const a = await twin([sample(2)], 2);
    expect(a.code).toBe(3);
    expect(a.samples).toBe(3);
    expect(a.json.samples[0]!.verdict).toBe('untrusted');
    const b = await twin([sample(2)], 0);
    expect(b.samples).toBe(1);
    expect(b.code).toBe(3);
  });

  // ---- review round (#396): F6 (step default retries) and F7 (the marker)
  it('each step receives its position, how its scenario was reached and whether the page was warm', async () => {
    const r = await run([{ scenario: hub }, { scenario: hub }, { scenario: tent, spawns: false }]);
    expect(r.log.filter((l) => l.startsWith('marker'))).toEqual([
      'marker s1 fresh opened=true byRunner=false idx=1',
      'marker s2 reuse opened=false byRunner=true idx=2',
      'marker s3 move opened=false byRunner=false idx=3',
    ]);
  });

  const hubDeps = { log: () => undefined, now: () => new Date(0), readPins: async () => ({ held: true, checks: [], state: {} }) } as unknown as PerfAblateDeps;
  const marker = { runner: 'perf-steps', stepIndex: 2, prepKind: 'reuse', pageOpenedThisStep: false, scenarioPreparedByRunner: true } as const;
  const ctxFor = (page: PerfPage): StepRunContext => ({
    session: { page, setViewport: async () => undefined, close: async () => undefined }, pre: NOT_MEASURED,
    prepared: { rendererAtLogin: {} as never, report: {} as never }, onPrepared: async () => undefined, marker, log: () => undefined,
  });
  function twinPage(counter: { n: number }): PerfPage {
    const task = sampleTwinTask({ warm: DEFAULT_WARM });
    return {
      evaluate: async (js: string) => {
        if (js === readRendererJs()) return { gpu: 'GPU', canvas: { width: 4, height: 4 }, dpr: 1, pixelRatio: 1 };
        if (js === INSTALL_TWIN_JS) return { ok: true };
        if (js === FINISH_INSTALL_JS) return { found: true, seen: 1 };
        if (js === task) { counter.n++; return sample(2); }
        return null;
      },
      waitForTimeout: async () => undefined,
    };
  }
  const twinArgs = ['--frames', '1', '--span-ms', '0', '--settle-ms', '0', '--hold-ms', '0'];

  it('a pixel-twin step retries by default (1 + 2 attempts) and writes the marker; --retries in the step wins; the standalone parse defaults to 0', async () => {
    const dir = tmp();
    const tools = stepTools({ deps: hubDeps, env: {} });
    const step = (args: string[]): StepSpec => ({ tool: 'pixel-twin', scenario: 'drift-hub-wall', args });
    const a = { n: 0 };
    await tools.get('pixel-twin')!.parse(step(twinArgs), { label: 'tw1', runDir: dir, attended: false }).run(ctxFor(twinPage(a)));
    expect(a.n).toBe(3);
    const j = JSON.parse(readFileSync(join(dir, 'tw1', 'pixel-twin.json'), 'utf8')) as { stepSession: unknown; options: Record<string, unknown> };
    expect(j.stepSession).toEqual(marker);
    expect(j.options.stepSession).toBeUndefined();
    const b = { n: 0 };
    await tools.get('pixel-twin')!.parse(step([...twinArgs, '--retries', '0']), { label: 'tw2', runDir: dir, attended: false }).run(ctxFor(twinPage(b)));
    expect(b.n).toBe(1);
    expect(parseTwinArgs(['--scenario', 'drift-hub-wall', '--label', 'x', '--runs-dir', dir]).retries).toBe(0);
  });

  it('an indoor-shots step retries by default and writes the marker; a standalone run (no marker) writes none', async () => {
    const dir = tmp();
    const task = shotTask('ON()', 'OFF()', 4);
    let calls = 0;
    const page: PerfPage = {
      evaluate: async (js: string) => { if (js === INSTALL_TWIN_JS) return { ok: true }; if (js === FINISH_INSTALL_JS) return { found: true, seen: 1 }; if (js === task) { calls++; return blind(); } return null; },
      waitForTimeout: async () => undefined,
    };
    const tools = stepTools({ deps: hubDeps, env: {} });
    const ps = tools.get('indoor-shots')!.parse({ tool: 'indoor-shots', scenario: 'drift-hub-wall', args: ['--on', 'ON()', '--off', 'OFF()', '--headings', '90'] }, { label: 'sh', runDir: dir, attended: false });
    await ps.run(ctxFor(page));
    expect(calls).toBe(3);
    const j = JSON.parse(readFileSync(join(dir, 'sh', 'pixel-shots.json'), 'utf8')) as { stepSession?: unknown; retries: number };
    expect(j.stepSession).toEqual(marker);
    expect(j.retries).toBe(2);
    const alone = tmp();
    await shotsOnSession(shotsPage([resultFor()]).page, hub, { headings: [90], onJs: 'ON()', offJs: 'OFF()', warm: 1, settleMs: 0, retries: 0 }, alone, shotsDeps, { rendererAtLogin: {} as never, report: {} as never });
    expect((JSON.parse(readFileSync(join(alone, 'pixel-shots.json'), 'utf8')) as { stepSession?: unknown }).stepSession).toBeUndefined();
  });

  it('a perf-ablate STEP (the adapter, not ablateOnSession directly) hands its marker to the tool', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const held: PinReport = { held: true, checks: [], state: {} as never };
    const scn = { name: 'fake-view', population: {} } as PerfScenario;
    const deps = { runLive: async () => 0, closeOwnPages: async () => undefined, settle: async () => ({ ok: true, settled: true, reads: 1, reasons: [], fingerprint: null }), openSession: async () => ({ page: world.page, close: async () => undefined }), loadScenario: () => scn, goto: async () => ({ arrived: true, report: held }), readPins: async () => held, now: () => new Date(0), log: () => undefined } as unknown as PerfAblateDeps;
    const dir = tmp();
    const tools = stepTools({ deps, env: {}, load: () => scn });
    const ps = tools.get('ablate')!.parse({ tool: 'ablate', scenario: 'fake-view', args: ['--ablate', 'objects.anim', '--slices', '6', '--slice-ms', '500', '--settle-ms', '100'] }, { label: 'ad', runDir: dir, attended: false });
    const ctx: StepRunContext = {
      session: { page: world.page as unknown as PerfPage, setViewport: async () => undefined, close: async () => undefined }, pre: NOT_MEASURED,
      prepared: { rendererAtLogin: { gpu: 'GPU', canvas: { width: 1, height: 1 }, dpr: 1, pixelRatio: 1, software: false }, report: held }, onPrepared: async () => undefined, marker, log: () => undefined,
    };
    await ps.run(ctx);
    expect((JSON.parse(readFileSync(join(dir, 'ad', 'ablate.json'), 'utf8')) as { stepSession?: unknown }).stepSession).toEqual(marker);
  });

  it('perf-ablate writes the marker into ablate.json only when it ran as a step', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const held: PinReport = { held: true, checks: [], state: {} as never };
    const scn = { name: 'fake-view', population: {} } as PerfScenario;
    const deps = { runLive: async () => 0, closeOwnPages: async () => undefined, settle: async () => ({ ok: true, settled: true, reads: 1, reasons: [], fingerprint: null }), openSession: async () => ({ page: world.page, close: async () => undefined }), loadScenario: () => scn, goto: async () => ({ arrived: true, report: held }), readPins: async () => held, now: () => new Date(0), log: () => undefined } as unknown as PerfAblateDeps;
    const base: AblateOptions = { scenario: 'fake-view', ablate: ['objects.anim'], slices: 6, sliceMs: 500, settleMs: 100, seed: 11, label: 'm', runsDir: tmp(), json: false, settlePopulation: false, refusalDrop: true, attended: false };
    const prepared: PreparedScenario = { rendererAtLogin: { gpu: 'GPU', canvas: { width: 1, height: 1 }, dpr: 1, pixelRatio: 1, software: false }, report: held };
    await ablateOnSession({ ...base, stepSession: marker }, deps, scn, NOT_MEASURED, { page: world.page, close: async () => undefined }, prepared);
    expect((JSON.parse(readFileSync(join(base.runsDir, 'm', 'ablate.json'), 'utf8')) as { stepSession?: unknown }).stepSession).toEqual(marker);
    const alone = { ...base, label: 'm2' };
    await ablateOnSession(alone, deps, scn, NOT_MEASURED, { page: world.page, close: async () => undefined }, prepared);
    expect((JSON.parse(readFileSync(join(base.runsDir, 'm2', 'ablate.json'), 'utf8')) as { stepSession?: unknown }).stepSession).toBeUndefined();
  });
});

describe('ablateOnSession: the prep handover', () => {
  const held: PinReport = { held: true, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }], state: {} as never };
  const scenario = { name: 'fake-view', population: {} } as PerfScenario;
  function build(gotos: string[]) {
    const world = createFakeWorld(FULL_WORLD);
    const logs: string[] = [];
    const deps = {
      runLive: async () => 0, closeOwnPages: async () => undefined,
      settle: async () => ({ ok: true, settled: true, reads: 1, reasons: [], fingerprint: null }),
      openSession: async () => ({ page: world.page, close: async () => undefined }),
      loadScenario: () => scenario,
      goto: async () => { gotos.push('goto'); return { arrived: true, report: held }; },
      readPins: async () => held, now: () => new Date(0), log: (m: string) => logs.push(m),
    } as unknown as PerfAblateDeps;
    const dir = tmp();
    const opts: AblateOptions = { scenario: 'fake-view', ablate: ['objects.anim'], slices: 6, sliceMs: 500, settleMs: 100, seed: 11, label: 'unit', runsDir: dir, json: false, settlePopulation: false, refusalDrop: true, attended: false };
    return { world, deps, opts, logs, dir };
  }

  it('unprepared: the tool\'s own goto runs once and what it established is handed to onPrepared', async () => {
    const gotos: string[] = [];
    const { world, deps, opts } = build(gotos);
    let got: PreparedScenario | null = null;
    const out = await ablateOnSession(opts, deps, scenario, { ok: true, reasons: [], errors: [], facts: {} as never }, { page: world.page, close: async () => undefined }, undefined, async (p) => { got = p; });
    expect(gotos).toEqual(['goto']);
    expect(got).not.toBeNull();
    expect(got!.report).toBe(held);
    expect(got!.rendererAtLogin.gpu).toMatch(/NVIDIA/);
    expect(out.result).not.toBeNull();
  });

  it('prepared: no goto and no onPrepared, the measurement still runs and writes its own directory', async () => {
    const gotos: string[] = [];
    const { world, deps, opts, dir } = build(gotos);
    const prepared: PreparedScenario = { rendererAtLogin: { gpu: 'GPU', canvas: { width: 1, height: 1 }, dpr: 1, pixelRatio: 1, software: false }, report: held };
    let called = 0;
    const out = await ablateOnSession(opts, deps, scenario, { ok: true, reasons: [], errors: [], facts: {} as never }, { page: world.page, close: async () => undefined }, prepared, async () => { called++; });
    expect(gotos).toEqual([]);
    expect(called).toBe(0);
    expect(out.result?.rendererAtLogin.gpu).toBe('GPU');
    expect(readFileSync(join(dir, 'unit', 'ablate.json'), 'utf8')).toContain('objects.anim');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review round (#396): the account stays clean whenever scenario state is lost, a failed reset stops the list, the budget guard, the wrapper's crowd list, the markers.

describe('the account is reset whenever the runner loses its scenario state (F1)', () => {
  const realmStep = { scenario: realm11, spawns: false };
  const plainStep = { scenario: tent, spawns: false };

  it('another page URL (the session is closed and reopened): the realm scenario\'s account state is still undone before the next scenario', async () => {
    const r = await run([{ ...realmStep, url: 'http://h/?a=1' }, { ...plainStep, url: 'http://h/?a=1&x=2' }]);
    expect(r.host.sessions).toBe(2);
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
    // the reset goes out before the second step's tool runs its own prep
    expect(r.log.indexOf('resetAccount realm-11')).toBeLessThan(r.log.indexOf('run s2 own-prep'));
    expect(r.summary.steps[1]!.prep.accountReset).toBe(true);
  });

  it('a tool that failed before its prep finished: the next scenario still resets the account', async () => {
    const r = await run([{ ...realmStep, skipPrep: true, code: 3 }, plainStep]);
    expect(r.summary.steps.map((s) => s.exitCode)).toEqual([3, 0]);
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
  });

  it('a dead page: the next scenario, on a new login, still resets the account', async () => {
    const r = await run([realmStep, plainStep], { aliveAfter: (n) => n > 1 });
    expect(r.host.sessions).toBe(2);
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
  });

  it('a leaked switch that cannot be put back reopens the page: the account reset still comes', async () => {
    const r = await run([realmStep, { ...plainStep }], { handles: [{ 'renderer.render': 'proto' }, { 'renderer.render': 'fn7' }, { 'renderer.render': 'fn7' }, { 'renderer.render': 'proto' }] });
    expect(r.summary.steps[1]!.isolation.reopened).toBe(true);
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
  });

  it('the same scenario twice does not reset; the reset is done once, not on every later step', async () => {
    const r = await run([realmStep, realmStep, plainStep, { scenario: dungeon, spawns: false }], {});
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toEqual(['resetAccount realm-11']);
  });

  it('a scenario that sets the same prep again needs no reset between the two', async () => {
    const other: PerfScenario = { ...realm11, name: 'realm-11b', teleport: tent.teleport };
    const r = await run([realmStep, { scenario: other, spawns: false }]);
    expect(r.log.some((l) => l.startsWith('resetAccount'))).toBe(false);
  });
});

describe('a failed account reset stops the list (F2)', () => {
  const steps: FakeStep[] = [{ scenario: realm11, spawns: false }, { scenario: tent, spawns: false }, { scenario: tent, spawns: false }];

  it('the step is an error (exit 1) and not run, the rest are not run, and the run still ends cleanly for the restore', async () => {
    const r = await run(steps, { resetOk: false });
    expect(r.summary.steps.map((s) => s.status)).toEqual(['ok', 'error', 'skipped']);
    expect(r.summary.steps[1]!.note).toMatch(/account reset did not hold/);
    expect(r.summary.steps[2]!.note).toMatch(/^not run: the account reset before 02/);
    expect(r.log.some((l) => l.startsWith('run s2'))).toBe(false);
    expect(r.log.some((l) => l.startsWith('run s3'))).toBe(false);
    expect(r.summary.exitCode).toBe(1);
    expect(r.summary.complete).toBe(false);
    expect(r.log.filter((l) => l === 'close')).toHaveLength(1);
    expect(r.log.filter((l) => l.startsWith('resetAccount'))).toHaveLength(1);
  });

  it('a reset that throws is the same failure', async () => {
    const r = await run(steps, { resetThrows: true });
    expect(r.summary.steps.map((s) => s.status)).toEqual(['ok', 'error', 'skipped']);
  });

  it('and perf-with-restore still restores exactly once afterwards', async () => {
    const restores: string[][] = [];
    const d: WithRestoreDeps = { runCommand: async () => (await run(steps, { resetOk: false })).summary.exitCode, runRestore: async (a) => { restores.push(a); return 0; }, sleep: async () => undefined, log: () => undefined };
    expect(await withRestore(parseWithRestoreArgs(['--crowd', 'realm-11', '--crowd', 'tent-a1a4-h96', '--', 'x']), d)).toBe(1);
    expect(restores).toHaveLength(1);
  });
});

describe('the budget guard (F4)', () => {
  it('a step with no estS is not started in the last margin (a default estimate stands in)', async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub }, 's2')];
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { clock.t += 569_000; return original(ctx); };
    const steps = b.map((x) => x.spec);
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'b', outRoot: tmp(), attended: false, deadlineMs: 600_000, now: () => clock.t, sleep: async () => undefined, log: () => undefined });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'skipped']);
    expect(s.steps[1]!.note).toMatch(/no estS: assumed/);
    expect(DEFAULT_UNKNOWN_EST_S).toBeGreaterThan(30);
  });

  it('after a step has finished, the longest finished step is the estimate for the next one without estS', async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub }, 's2'), fakeParsed(log, { scenario: hub }, 's3')];
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { clock.t += 300_000; return original(ctx); };
    const steps = b.map((x) => x.spec);
    // 300 s used by step 1; step 2 (est 300 s from step 1) fits (600 s <= 800 - 30) and ends at 600 s; step 3 would end at 900 s > 770
    const o2 = b[1]!.parsed.run;
    b[1]!.parsed.run = async (ctx) => { clock.t += 300_000; return o2(ctx); };
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'b2', outRoot: tmp(), attended: false, deadlineMs: 800_000, now: () => clock.t, sleep: async () => undefined, log: () => undefined });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'ok', 'skipped']);
  });

  it('a failed step\'s time is kept out of the estimate for a step with no estS', async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub, code: 3 }, 's1'), fakeParsed(log, { scenario: hub }, 's2')];
    const original = b[0]!.parsed.run;
    // step 1 fails after 500 s; if that counted, step 2 (no estS) would be assumed to need 500 s and not fit before 700 - 30 s
    b[0]!.parsed.run = async (ctx) => { clock.t += 500_000; return original(ctx); };
    const steps = b.map((x) => x.spec);
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'fe', outRoot: tmp(), attended: false, deadlineMs: 700_000, now: () => clock.t, sleep: async () => undefined, log: () => undefined });
    expect(s.steps.map((x) => x.status)).toEqual(['failed', 'ok']);
  });

  it('a quick finished step does not shrink the estimate below the default floor for a step with no estS', async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub, code: 3 }, 's2'), fakeParsed(log, { scenario: hub }, 's3')];
    const o1 = b[0]!.parsed.run;
    const o2 = b[1]!.parsed.run;
    // step 1 ends ok after 10 s; step 2 fails after 480 s (kept out of the estimate); step 3 has no estS at 490 s of 600 s:
    // a 10 s estimate would fit (500 <= 570) but the default floor (120 s) does not (610 > 570)
    b[0]!.parsed.run = async (ctx) => { clock.t += 10_000; return o1(ctx); };
    b[1]!.parsed.run = async (ctx) => { clock.t += 480_000; return o2(ctx); };
    const steps = b.map((x) => x.spec);
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'fl2', outRoot: tmp(), attended: false, deadlineMs: 600_000, now: () => clock.t, sleep: async () => undefined, log: () => undefined });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'failed', 'skipped']);
    expect(s.steps[2]!.note).toMatch(/no estS: assumed/);
  });

  it('the step in flight is on disk as `running` before it runs, so a killed run names where it died', async () => {
    const out = tmp();
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1')];
    let onDisk = '';
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { onDisk = readFileSync(join(out, 'fl', 'steps.json'), 'utf8'); return original(ctx); };
    const steps = b.map((x) => x.spec);
    await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'fl', outRoot: out, attended: false, deadlineMs: null, now: () => 0, sleep: async () => undefined, log: () => undefined });
    expect((JSON.parse(onDisk) as { steps: Array<{ status: string; startedAt: string | null }> }).steps[0]).toMatchObject({ status: 'running' });
    expect((JSON.parse(readFileSync(join(out, 'fl', 'steps.json'), 'utf8')) as { steps: Array<{ status: string }> }).steps[0]!.status).toBe('ok');
  });
});

describe('the wrapper\'s crowd list against the step list (F5)', () => {
  it('withRestore tells the command which scenarios it will restore, and a real child sees it', async () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const d: WithRestoreDeps = { runCommand: async (_c, _d, env) => { seen.push(env); return 0; }, runRestore: async () => 0, sleep: async () => undefined, log: () => undefined };
    await withRestore(parseWithRestoreArgs(['--crowd', 'a', '--crowd', 'b', '--', 'x']), d);
    expect(seen[0]).toEqual({ [RESTORE_CROWDS_ENV]: 'a,b' });
    const code = await runCommandWithDeadline([process.execPath, '-e', `process.exit(process.env.${RESTORE_CROWDS_ENV} === 'a,b' ? 7 : 1)`], null, () => undefined, () => undefined, 500, seen[0]);
    expect(code).toBe(7);
  });

  const st = (scenario: PerfScenario, spawns = true) => ({ scenario, spawns });

  it('a list that uses a crowd scenario the wrapper does not name is refused; a superset, no wrapper, a repeated scenario and a step that spawns nothing are fine', () => {
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: 'crowd-a' }, [st(crowdA), st(withCrowd(tent, 'crowd-b')), st(withCrowd(tent, 'crowd-b'))])).toEqual(['crowd-b']);
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: '' }, [st(crowdA)])).toEqual(['crowd-a']);
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: 'crowd-a,tent-a1a4-h96,other' }, [st(crowdA), st(tent)])).toEqual([]);
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: ' crowd-a , ' }, [st(crowdA)])).toEqual([]);
    expect(restoreCoverageGap({}, [st(crowdA)])).toEqual([]);
    // an indoor-shots step on a crowd scenario spawns nothing, so there is no crowd for the restore to sweep
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: '' }, [st(crowdA, false)])).toEqual([]);
  });

  it('a wrapper with no --crowd still runs a list that uses no crowd scenario (realm, indoor and plain scenarios are not crowds)', () => {
    expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: '' }, [st(hub, false), st(tent), st(realm11), st(dungeon), st(hub)])).toEqual([]);
    // the shipped step files: both are crowd-free
    for (const f of ['hub-chain.json', 'two-scenes.json']) {
      const steps = parseStepFile(readFileSync(join(__dirname, '..', 'perf-lab', 'steps', f), 'utf8'), f);
      const parsed = parseAll(steps, stepLabels(steps), stepTools({ deps: {} as never, env: {} }), { runDir: '/out/run', attended: false });
      expect(restoreCoverageGap({ [RESTORE_CROWDS_ENV]: '' }, parsed)).toEqual([]);
    }
  });
});

describe('the SIGTERM handler and the real host wiring (F9)', () => {
  it('SIGTERM sets the stop flag, dispose removes the listener, and a stop request starts no further step', async () => {
    const proc = new EventEmitter() as unknown as Pick<NodeJS.Process, 'on' | 'off'> & EventEmitter;
    const sig = installStopSignal(proc);
    expect(sig.stopped()).toBe(false);
    expect(proc.listenerCount('SIGTERM')).toBe(1);
    const log: string[] = [];
    const host = fakeHost(log);
    const b = [fakeParsed(log, { scenario: hub }, 's1'), fakeParsed(log, { scenario: hub }, 's2')];
    const original = b[0]!.parsed.run;
    b[0]!.parsed.run = async (ctx) => { proc.emit('SIGTERM'); return original(ctx); };
    const steps = b.map((x) => x.spec);
    const s = await runSteps(steps, b.map((x) => x.parsed), stepLabels(steps), host, NOT_MEASURED, { label: 'sg', outRoot: tmp(), attended: false, deadlineMs: null, now: () => 0, sleep: async () => undefined, log: () => undefined, shouldStop: () => sig.stopped() });
    expect(s.steps.map((x) => x.status)).toEqual(['ok', 'skipped']);
    expect(sig.stopped()).toBe(true);
    sig.dispose();
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('the account reset hands restoreSession the restore-only arguments, the scenario that left state, no home scenario, and answers its exit code', async () => {
    const calls: unknown[][] = [];
    const fakeRestore = (async (...a: unknown[]) => { calls.push(a); return calls.length === 1 ? 0 : 2; }) as never;
    const page = { evaluate: async () => null, waitForTimeout: async () => undefined } as PerfPage;
    const noop = async (): Promise<void> => undefined;
    expect(await resetAccountVia(fakeRestore, page, realm11, () => undefined, noop, noop, noop)).toBe(true);
    expect(await resetAccountVia(fakeRestore, page, realm11, () => undefined, noop, noop, noop)).toBe(false);
    const [pg, o, scenarios, home] = calls[0]!;
    expect(pg).toBe(page);
    expect(o).toMatchObject({ crowds: [], sweep: false, restore: true });
    expect((scenarios as PerfScenario[]).map((x) => x.name)).toEqual(['realm-11']);
    expect(home).toBeNull();
  });
});
