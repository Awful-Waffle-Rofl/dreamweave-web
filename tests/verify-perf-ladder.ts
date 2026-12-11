/**
 * The reality ladder (tools/perf-ladder.ts, tools/lib/ladder-lib.ts, tools/lib/browser-ctl.ts) and the ablation extensions it rides on (node-side hooks, a per-row settle, the `equals` control).
 *
 * What these pin: the node hooks run around the page tasks in a fixed order and are reverted when a slice throws; an `equals` control refuses a row whose condition did not take effect and never
 * calls an absent base reading "vacuous"; a revert that did not restore the base state refuses the row; rungs are cumulative; the arm order is balanced; every refusal (a missing capability, an unset
 * control directory, a refused or timed-out reply, a hidden window) is recorded with its reason and never skipped; the request/reply file protocol is atomic, strictly increasing and one-at-a-time;
 * cross-launch statistics treat a launch as one session and say when there is no confidence interval.
 *
 * The page is the shared fake game (tests/_harness/perfAblateWorld.ts). The rung page tasks that read the window (READ_STATE_JS and friends) run against a small fake window of their own, so the real
 * JS source is executed, not intercepted.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, describe, expect, it } from 'vitest';
import { judgeControl, type Ablation } from '../tools/lib/ablations.ts';
import { BrowserCtl, CtlError, ctlEnv, launchRefusal, type CtlEnv, type CtlReply, type LaunchSpec } from '../tools/lib/browser-ctl.ts';
import {
  PIN_RATIO_JS, READ_STATE_JS, UNPIN_RATIO_JS, analyzeLadder, armDefs, armOfObserved, bufferCode, buildRungRows, buildSteps, compareAllArms, compareLaunchArms, controlObserveJs, describeCode,
  formatLadderMd, parseArms, parseTarget, planLaunches, refreshFromIntervals, summarizeArm, stepsNotApplicable,
  type BaseState, type LadderBrowser, type LaunchResult, type PageState, type Target,
} from '../tools/lib/ladder-lib.ts';
import { analyze, runAdaptive, runSchedule, buildSchedule, type SliceRecord } from '../tools/lib/perf-ablate-lib.ts';
import { parseLadderArgs, runLadder, type LadderDeps, type LadderOptions } from '../tools/perf-ladder.ts';
import { FULL_WORLD, createFakeWorld } from './_harness/perfAblateWorld.ts';
import type { PerfPage } from '../tools/lib/perf-scenario.ts';
import type { PreflightResult } from '../tools/lib/perf-preflight.ts';

const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perf-ladder-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const RUN = { sliceMs: 500, settleMs: 100, tolerantFingerprint: false };
const TARGET: Target = { width: 1890, height: 1060, dpr: 1.5 };

// ---------------------------------------------------------------------------------------------------------------------
describe('equals control and node hooks on the ablation runner', () => {
  it('judgeControl equals: only the ablated readings are judged, and a base of 0 is not vacuous', () => {
    expect(judgeControl({ kind: 'equals', value: 7, tol: 0 }, [0, 0], [7, 7]).ok).toBe(true);
    const bad = judgeControl({ kind: 'equals', value: 7, tol: 0 }, [0], [7, 6]);
    expect(bad.ok).toBe(false);
    expect(bad.vacuous).toBeUndefined();
    expect(bad.reason).toMatch(/did not take effect: wanted 7 \(tol 0\), observed 7\/6/);
    expect(judgeControl({ kind: 'equals', value: 7, tol: 0.5 }, [], [7.4]).ok).toBe(true);
    expect(judgeControl({ kind: 'equals', value: 7, tol: 0 }, [], []).ok).toBe(false);
    expect(judgeControl({ kind: 'equals', value: 7, tol: 0 }, [], [Number.NaN]).reason).toMatch(/non-finite/);
  });

  /** A row whose whole state is a number in a fake browser (node-side) mirrored into the page under window.__cond, with every hook call logged. */
  function condRow(log: string[], state: { cond: number }, over: Partial<Ablation> & { throwIn?: 'settled' | 'apply'; revertMismatch?: string[] } = {}): Ablation {
    return {
      name: 'cond', describe: 'a condition set outside the page', apply: '(() => { return { touched: [] }; })()', revert: '(() => ({ restored: 0, gameOwned: [] }))()',
      control: { quantity: 'cond', observe: '(() => (window.__cond === undefined ? 0 : window.__cond))()', expect: { kind: 'equals', value: 5, tol: 0 } },
      node: {
        apply: async (page) => { log.push('node.apply'); if (over.throwIn === 'apply') throw new Error('apply failed'); state.cond = 5; await page.evaluate('window.__cond = 5'); return { set: 5 }; },
        settled: async () => { log.push('node.settled'); if (over.throwIn === 'settled') throw new Error('settled failed'); return { cond: state.cond }; },
        revert: async (page) => { log.push('node.revert'); state.cond = 0; await page.evaluate('window.__cond = 0'); return { restored: true, mismatched: over.revertMismatch ?? [] }; },
      },
      ...over,
    };
  }

  it('runs the node apply before the page apply, settles for the longer of the two waits, and reverts the page side before the node side', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const log: string[] = [];
    const waits: number[] = [];
    const page: PerfPage = {
      evaluate: (js) => { if (js.includes('touched: []')) log.push('page.apply'); if (js.includes('restored: 0')) log.push('page.revert'); return world.page.evaluate(js); },
      waitForTimeout: (ms) => { waits.push(ms); return world.page.waitForTimeout(ms); },
    };
    const state = { cond: 0 };
    const row = condRow(log, state, { settleMs: 1500 });
    const records = await runSchedule(page, buildSchedule(['cond'], 1), [row], RUN);
    const abl = records.find((r) => r.step.kind === 'ablation') as SliceRecord;
    // node.apply, then the page apply, the settle, the page apply again, the node's settled read, ... the page revert, then the node revert.
    const order = log.filter((l) => ['node.apply', 'page.apply', 'node.settled', 'page.revert', 'node.revert'].includes(l));
    expect(order).toEqual(['node.apply', 'page.apply', 'page.apply', 'node.settled', 'page.revert', 'node.revert']);
    expect(waits, 'the row asked for 1500 ms and the run for 100: the larger one waits').toContain(1500);
    expect(abl.nodeInfo).toMatchObject({ apply: { set: 5 }, settled: { cond: 5 }, revert: { restored: true } });
    expect(abl.observations.cond).toBe(5);
    const base = records.filter((r) => r.step.kind === 'base');
    expect(base.every((r) => r.nodeInfo === undefined)).toBe(true);
  });

  it('reverts the node hooks when the slice throws after they ran (settled throws), and when the node apply itself throws', async () => {
    for (const throwIn of ['settled', 'apply'] as const) {
      const world = createFakeWorld(FULL_WORLD);
      const log: string[] = [];
      const state = { cond: 0 };
      const row = condRow(log, state, { throwIn });
      await expect(runSchedule(world.page, buildSchedule(['cond'], 1), [row], RUN)).rejects.toThrow(/failed/);
      expect(log.filter((l) => l === 'node.revert').length, `${throwIn}: the node revert ran`).toBeGreaterThanOrEqual(1);
      expect(state.cond, `${throwIn}: the condition was put back`).toBe(0);
    }
  });

  it('refuses a row whose condition did not take effect, and one whose revert reports a mismatch; a row that holds is measured', async () => {
    const run = async (over: Parameters<typeof condRow>[2], dead = false): Promise<ReturnType<typeof analyze>['ablations']['cond']> => {
      const world = createFakeWorld(FULL_WORLD);
      const state = { cond: 0 };
      const row = condRow([], state, over);
      if (dead) row.control.expect = { kind: 'equals', value: 6, tol: 0 };
      const records = await runSchedule(world.page, buildSchedule(['cond'], 4), [row], RUN);
      return analyze(records, [row], { cycles: 4, seed: 3 }).ablations.cond;
    };
    const ok = await run({});
    expect(ok.refused).toBe(false);
    expect(ok.control.ok).toBe(true);
    const dead = await run({}, true);
    expect(dead).toMatchObject({ refused: true });
    expect(dead.vacuous).toBeUndefined();
    expect(dead.reason).toMatch(/control failed: the condition did not take effect: wanted 6/);
    const unrestored = await run({ revertMismatch: ['viewport 1568x775 after revert, base was 1890x1060'] });
    expect(unrestored.refused).toBe(true);
    expect(unrestored.reason).toMatch(/revert did not restore what the ablation touched: viewport 1568x775 after revert/);
  });

  it('a refusal-dropped row stops getting slices once its condition is known dead, and every base slice of the other rows still runs', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const dead = condRow([], { cond: 0 });
    dead.control.expect = { kind: 'equals', value: 6, tol: 0 };
    const live = { ...condRow([], { cond: 0 }), name: 'cond2' };
    const run = await runAdaptive(world.page, [dead, live], { cycles: 4, refusalDrop: true }, RUN);
    expect(run.stops.cond).toMatchObject({ cycles: 1, why: 'refused' });
    expect(run.stops.cond2).toBeUndefined();
    expect(run.records.filter((r) => r.step.ablation === 'cond')).toHaveLength(1);
    expect(run.records.filter((r) => r.step.ablation === 'cond2')).toHaveLength(4);
    expect(run.records.filter((r) => r.step.kind === 'base'), 'cycles x (rows + 1) base slices, as in the full schedule').toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/** A fake window for the page tasks of the rungs: the REAL JS source of READ_STATE_JS, PIN_RATIO_JS, UNPIN_RATIO_JS and the control run against it. */
function fakeWindow(over: { dynamic?: boolean; panels?: boolean; visibility?: string } = {}) {
  const st = { inner: [1568, 775] as [number, number], outer: [1568, 775] as [number, number], dpr: 1, ratio: 1, panels: over.panels ?? false, visibility: over.visibility ?? 'visible', resizes: 0 };
  const canvas = { get clientWidth() { return st.inner[0]; }, get clientHeight() { return st.inner[1]; } };
  const gl = { get drawingBufferWidth() { return Math.floor(st.inner[0] * st.ratio); }, get drawingBufferHeight() { return Math.floor(st.inner[1] * st.ratio); }, getExtension: () => null, getParameter: () => null };
  const renderer = { domElement: canvas, getContext: () => gl, getPixelRatio: () => st.ratio, setPixelRatio: (r: number) => { st.ratio = r; } };
  const sceneManager = { renderer, dynamicResolution: over.dynamic ? {} : null, resize: () => { st.resizes++; } };
  const panelEl = { getBoundingClientRect: () => (st.panels ? { width: 300, height: 400 } : { width: 0, height: 0 }), };
  const win: Record<string, unknown> = {
    __ac: { sceneManager },
    get innerWidth() { return st.inner[0]; }, get innerHeight() { return st.inner[1]; }, get outerWidth() { return st.outer[0]; }, get outerHeight() { return st.outer[1]; },
    get devicePixelRatio() { return st.dpr; },
  };
  const ctx = {
    window: win,
    document: {
      get visibilityState() { return st.visibility; },
      querySelector: (sel: string) => (sel === '[data-panels-window-frame]' ? { parentElement: panelEl } : null),
      querySelectorAll: () => (st.panels ? [{}, {}] : []),
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  };
  const run = <T,>(js: string): T => runInNewContext(js, ctx) as T;
  return { st, run, page: { evaluate: async (js: string) => run(js), waitForTimeout: async () => undefined } as PerfPage, win };
}

describe('the rung page tasks against a fake window', () => {
  it('READ_STATE_JS reports the window, the pixel ratio, the drawing buffer, the visibility and the panels window', () => {
    const w = fakeWindow({ panels: true });
    const s = w.run<PageState>(READ_STATE_JS);
    expect(s).toMatchObject({ innerWidth: 1568, innerHeight: 775, dpr: 1, ratio: 1, buffer: [1568, 775], canvasClient: [1568, 775], visibility: 'visible', panelsOpen: true, panelElements: 2, dynamicResolution: false });
  });

  it('PIN_RATIO_JS pins the buffer to the window ratio and UNPIN_RATIO_JS puts the saved ratio back; both refuse nothing silently under dynamic resolution', () => {
    const w = fakeWindow();
    w.st.inner = [1890, 1060]; w.st.dpr = 1.5;
    const pinned = w.run<{ ok: boolean; ratio: number; buffer: number[] }>(PIN_RATIO_JS);
    expect(pinned).toMatchObject({ ok: true, ratio: 1.5, buffer: [2835, 1590] });
    expect(w.st.resizes).toBe(1);
    w.run<unknown>(PIN_RATIO_JS); // idempotent: the saved ratio is the first one
    const back = w.run<{ restored: number; ratio: number }>(UNPIN_RATIO_JS);
    expect(back).toMatchObject({ restored: 1, ratio: 1 });
    expect(w.run<{ restored: number }>(UNPIN_RATIO_JS).restored).toBe(0);
    const dyn = fakeWindow({ dynamic: true });
    expect(dyn.run<{ ok: boolean; why: string }>(PIN_RATIO_JS)).toMatchObject({ ok: false });
    expect(dyn.st.ratio, 'the pin did not touch the ratio').toBe(1);
  });

  it('the control observes the drawing-buffer code, plus the missing-panels marker only when the row wants the panels window', () => {
    const w = fakeWindow();
    w.st.inner = [1890, 1060]; w.st.ratio = 1.5;
    expect(w.run<number>(controlObserveJs(false))).toBe(bufferCode(2835, 1590));
    expect(w.run<number>(controlObserveJs(true))).toBe(bufferCode(2835, 1590) + 1e10);
    w.st.panels = true;
    expect(w.run<number>(controlObserveJs(true))).toBe(bufferCode(2835, 1590));
    expect(describeCode(bufferCode(2835, 1590) + 1e10)).toBe('drawing buffer 2835x1590, panels window NOT up');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/** A fake browser: CDP calls change the fake window the way Emulation / Browser.setWindowBounds would, and are logged. */
function fakeBrowser(w: ReturnType<typeof fakeWindow>, mode: 'headless' | 'headed', over: { ignoreResize?: boolean; stuckPanels?: boolean } = {}) {
  const calls: string[] = [];
  const open = new Set<string>();
  const api: LadderBrowser = {
    mode,
    cdp: async (method, params = {}) => {
      calls.push(`${method} ${JSON.stringify(params)}`);
      if (method === 'Emulation.setDeviceMetricsOverride') { if (!over.ignoreResize) { w.st.inner = [params.width as number, params.height as number]; w.st.dpr = params.deviceScaleFactor as number; } }
      if (method === 'Emulation.clearDeviceMetricsOverride') { /* the window keeps its own size */ }
      if (method === 'Browser.getWindowForTarget') return { windowId: 7, bounds: { left: 10, top: 10, width: w.st.outer[0], height: w.st.outer[1], windowState: 'normal' } };
      if (method === 'Browser.setWindowBounds') {
        const b = params.bounds as { width?: number; height?: number };
        if (b.width !== undefined && b.height !== undefined && !over.ignoreResize) { w.st.outer = [b.width, b.height]; w.st.inner = [b.width - 16, b.height - 88]; }
      }
      return {};
    },
    // Each key toggles its own panel inside the one panels window, which is up while any panel is open.
    press: async (k) => { calls.push(`press ${k}`); if (over.stuckPanels) return; if (open.has(k)) open.delete(k); else open.add(k); w.st.panels = open.size > 0; },
    wait: async () => undefined,
  };
  return { api, calls };
}

function baseOf(w: ReturnType<typeof fakeWindow>): BaseState {
  return { innerWidth: w.st.inner[0], innerHeight: w.st.inner[1], dpr: w.st.dpr, ratio: w.st.ratio, bounds: { left: 10, top: 10, width: w.st.outer[0], height: w.st.outer[1], windowState: 'normal' } };
}

describe('rungs are cumulative rows whose hooks set and restore the browser', () => {
  it('headless: three rows canvas, canvas+dpr, canvas+dpr+panels; each applies its steps in order, reverts in reverse, and ends on the base state', async () => {
    const w = fakeWindow();
    const { api, calls } = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    const steps = buildSteps({ browser: api, target: TARGET, base, panelKeys: ['F12', 'F8'] });
    expect(steps.map((s) => s.id)).toEqual(['canvas', 'dpr', 'panels']);
    const rows = buildRungRows(steps, TARGET, base, [1568, 775]);
    expect(rows.map((r) => r.name)).toEqual(['canvas', 'canvas+dpr', 'canvas+dpr+panels']);
    expect(rows.map((r) => r.control.expect)).toEqual([
      { kind: 'equals', value: bufferCode(1890, 1060), tol: 0 }, { kind: 'equals', value: bufferCode(2835, 1590), tol: 0 }, { kind: 'equals', value: bufferCode(2835, 1590), tol: 0 },
    ]);
    const full = rows[2];
    const applied = (await full.node!.apply(w.page)) as { steps: Array<{ step: string }> };
    expect(applied.steps.map((s) => s.step)).toEqual(['canvas', 'dpr', 'panels']);
    // The page tasks of the dpr step run in the page (the node apply only moved the emulation).
    w.run<unknown>(full.apply);
    expect(w.run<number>(full.control.observe)).toBe(bufferCode(2835, 1590));
    expect(w.st.panels).toBe(true);
    w.run<unknown>(full.revert); // the runner runs the page revert BEFORE the node revert
    const reverted = (await full.node!.revert(w.page)) as { mismatched: string[] };
    expect(calls.filter((c) => c.startsWith('press'))).toEqual(['press F12', 'press F8', 'press F8', 'press F12']);
    expect(calls.filter((c) => c.startsWith('Emulation')).map((c) => JSON.parse(c.slice(c.indexOf('{'))).deviceScaleFactor)).toEqual([1, 1.5, 1, 1]); // apply: canvas (1), dpr (1.5); revert in reverse: dpr back to 1 at the target size, canvas back to the base size
    expect(reverted.mismatched, 'the base viewport, pixel ratio, buffer and closed panels are all back').toEqual([]);
  });

  it('the runner reports a rung whose emulation did not take effect as refused, with the control reading in its reason', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const w = fakeWindow();
    const { api } = fakeBrowser(w, 'headless', { ignoreResize: true });
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: [] }), TARGET, base, [1568, 775]);
    expect(rows.map((r) => r.name)).toEqual(['canvas', 'canvas+dpr']);
    // The fake game page handles the slices; the rung's own page tasks and control read the fake window.
    const routed: PerfPage = {
      evaluate: (js) => (js === rows[0].control.observe || js === rows[1].control.observe || js.includes('__ladderRatio0') || js === READ_STATE_JS ? Promise.resolve(w.run(js)) : world.page.evaluate(js)),
      waitForTimeout: (ms) => world.page.waitForTimeout(ms),
    };
    const records = await runSchedule(routed, buildSchedule(rows.map((r) => r.name), 4), rows, RUN);
    const out = analyze(records, rows, { cycles: 4, seed: 11, refreshMs: 16.7 }).ablations;
    expect(out.canvas).toMatchObject({ refused: true });
    expect(out.canvas.reason).toMatch(/^control failed: the condition did not take effect: wanted /);
    expect(out.canvas.reason).toContain(String(bufferCode(1568, 775)));
    const ladder = analyzeLadder(records, rows, { canvas: { reason: out.canvas.reason }, 'canvas+dpr': { reason: out['canvas+dpr'].reason } }, { cycles: 4, refreshMs: 16.7, seed: 11 });
    expect(ladder.rungs.every((r) => r.refused && r.stats === undefined)).toBe(true);
  });

  it('a headed arm has no DPR step (the launch sets it) and sizes the window by the measured chrome, then restores the bounds', async () => {
    const w = fakeWindow();
    w.st.outer = [1584, 863]; w.st.inner = [1568, 775];
    const { api, calls } = fakeBrowser(w, 'headed');
    const base = baseOf(w);
    const steps = buildSteps({ browser: api, target: TARGET, base, panelKeys: [] });
    expect(steps.map((s) => s.id)).toEqual(['canvas']);
    expect(stepsNotApplicable('headed', [])).toEqual([
      { step: 'dpr', reason: expect.stringContaining('headed-dsf arm') }, { step: 'panels', reason: 'no --panels keys were given' },
    ]);
    const [row] = buildRungRows(steps, TARGET, base, [1568, 775]);
    await row.node!.apply(w.page);
    expect(w.st.inner).toEqual([1890, 1060]);
    expect(calls.some((c) => c.startsWith('Emulation.clearDeviceMetricsOverride'))).toBe(true);
    expect(calls.some((c) => c.startsWith('Emulation.setDeviceMetricsOverride')), 'a headed arm never uses a metrics override').toBe(false);
    const rev = (await row.node!.revert(w.page)) as { mismatched: string[] };
    expect(w.st.inner).toEqual([1568, 775]);
    expect(rev.mismatched).toEqual([]);
  });

  it('a revert that leaves the window changed reports it as mismatched (the runner refuses the row)', async () => {
    const w = fakeWindow();
    const { api } = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: ['F12'] }), TARGET, base, [1568, 775]);
    const panelsRow = rows[2];
    await panelsRow.node!.apply(w.page);
    const stuck = fakeBrowser(w, 'headless', { stuckPanels: true });
    const stuckRows = buildRungRows(buildSteps({ browser: stuck.api, target: TARGET, base, panelKeys: ['F12'] }), TARGET, base, [1568, 775]);
    w.st.panels = true; // the panels window is up and the key does not close it
    const out = (await stuckRows[2].node!.revert(w.page)) as { mismatched: string[] };
    expect(out.mismatched).toContain('the panels window is still up after revert');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('target, arms and the launch plan', () => {
  it('parses a target and refuses anything else, with no default', () => {
    expect(parseTarget('1890x1060@1.5')).toEqual({ width: 1890, height: 1060, dpr: 1.5 });
    expect(() => parseTarget('1890x1060')).toThrow(/must look like/);
    expect(() => parseTarget('1890x1060@9')).toThrow(/within 0.5..4/);
    expect(() => parseLadderArgs(['--scenario', 'eastham-square'])).toThrow(/--target .* is required/);
  });

  it('plans the balanced order A B C C B A A B C, and the shorter ones', () => {
    const letters = (arms: Array<'headless' | 'headed' | 'headed-dsf'>, n: number): string => planLaunches(arms, n).map((p) => ({ headless: 'A', headed: 'B', 'headed-dsf': 'C' })[p.arm]).join(' ');
    expect(letters(['headless', 'headed', 'headed-dsf'], 3)).toBe('A B C C B A A B C');
    expect(letters(['headless', 'headed', 'headed-dsf'], 2)).toBe('A B C C B A');
    expect(letters(['headless', 'headed', 'headed-dsf'], 1)).toBe('A B C');
    expect(letters(['headless', 'headed'], 3)).toBe('A B B A A B');
    const p = planLaunches(['headless', 'headed', 'headed-dsf'], 3);
    expect(p.map((x) => x.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    for (const arm of ['headless', 'headed', 'headed-dsf']) expect(p.filter((x) => x.arm === arm).map((x) => x.seq)).toEqual([0, 1, 2]);
    expect(() => planLaunches(['headless'], 0)).toThrow(/positive integer/);
  });

  it('parses --arms, refusing unknown and repeated names', () => {
    expect(parseArms('headless,headed-dsf')).toEqual(['headless', 'headed-dsf']);
    expect(() => parseArms('firefox')).toThrow(/not one of/);
    expect(() => parseArms('headless,headless')).toThrow(/twice/);
  });

  it('asks for DSF 1 on arm B only when the machine can set one, and matches a running browser to the arm it is', () => {
    const noDsf = armDefs(TARGET, new Set(['headless', 'headed']));
    const withDsf = armDefs(TARGET, new Set(['headless', 'headed', 'dsf']));
    expect(noDsf.headed.launch).toEqual({ mode: 'headed', dsf: null });
    expect(withDsf.headed.launch).toEqual({ mode: 'headed', dsf: 1 });
    expect(withDsf['headed-dsf'].launch).toEqual({ mode: 'headed', dsf: 1.5 });
    expect(armOfObserved({ mode: 'headless', dpr: 1 }, withDsf)).toBe('headless');
    expect(armOfObserved({ mode: 'headed', dpr: 1.5 }, withDsf)).toBe('headed-dsf');
    expect(armOfObserved({ mode: 'headed', dpr: 1.25 }, withDsf)).toBeNull();
  });

  it('reads the refresh from blank-page intervals and refuses to invent one from too few', () => {
    expect(refreshFromIntervals(Array.from({ length: 40 }, (_, i) => (i % 10 === 0 ? 33.4 : 16.7)))).toBeCloseTo(16.7, 5);
    expect(refreshFromIntervals([16.7, 16.7, 16.7])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
function envOf(over: Record<string, string | undefined>): NodeJS.ProcessEnv { return { ...over } as NodeJS.ProcessEnv; }

describe('browser control: environment, capability refusals and the request/reply protocol', () => {
  it('reads the environment and drops unknown capability words', () => {
    expect(ctlEnv(envOf({}))).toEqual({ dir: null, caps: new Set(), waitS: 120 });
    const e = ctlEnv(envOf({ SIM_BROWSER_CTL: '/x/ctl', SIM_BROWSER_CAPS: 'headless, headed,dsf,webgpu', SIM_BROWSER_WAIT_S: '90' }));
    expect(e.dir).toBe('/x/ctl');
    expect([...e.caps].sort()).toEqual(['dsf', 'headed', 'headless']);
    expect(e.waitS).toBe(90);
    expect(ctlEnv(envOf({ SIM_BROWSER_WAIT_S: 'soon' })).waitS).toBe(120);
  });

  it('refuses a launch the environment cannot do, with the reason the report prints', () => {
    const none = ctlEnv(envOf({}));
    expect(launchRefusal({ mode: 'headless', dsf: null }, none)).toBe('no browser control (SIM_BROWSER_CTL unset)');
    const headlessOnly: CtlEnv = ctlEnv(envOf({ SIM_BROWSER_CTL: '/c', SIM_BROWSER_CAPS: 'headless' }));
    expect(launchRefusal({ mode: 'headless', dsf: null }, headlessOnly)).toBeNull();
    expect(launchRefusal({ mode: 'headed', dsf: null }, headlessOnly)).toMatch(/cannot launch a headed browser \(SIM_BROWSER_CAPS lacks headed\)/);
    const noDsf = ctlEnv(envOf({ SIM_BROWSER_CTL: '/c', SIM_BROWSER_CAPS: 'headless,headed' }));
    expect(launchRefusal({ mode: 'headed', dsf: 1.5 }, noDsf)).toMatch(/lacks dsf/);
    expect(launchRefusal({ mode: 'headed', dsf: null }, noDsf)).toBeNull();
  });

  /** A fake manager: answers each request file with the given reply (or none), the way the real one does (a temp file, then a rename). */
  function manager(dir: string, answer: (req: { n: number; launch: LaunchSpec }) => Partial<CtlReply> | null) {
    const seen: Array<{ n: number; launch: LaunchSpec; v: number; names: string[] }> = [];
    return {
      seen,
      /** Called from the injected sleep: looks for a new request and replies to it. */
      poll(): void {
        for (const f of readdirSync(dir).sort()) {
          const m = /^request-(\d+)\.json$/.exec(f);
          if (!m || existsSync(join(dir, `reply-${m[1]}.json`))) continue;
          const req = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { v: number; n: number; launch: LaunchSpec };
          seen.push({ ...req, names: readdirSync(dir) });
          const a = answer(req);
          if (a) writeFileSync(join(dir, `reply-${m[1]}.json`), JSON.stringify({ v: 1, n: req.n, ok: true, launch: req.launch, pid: 4242, renderer: 'FAKE GPU', flags: ['--mute-audio'], ...a }));
        }
      },
    };
  }
  const clientFor = (dir: string, m: ReturnType<typeof manager>, waitS = 5): BrowserCtl => {
    let t = 0;
    return new BrowserCtl(dir, { waitS, pollMs: 100, now: () => t, sleep: async (ms) => { t += ms; m.poll(); } });
  };

  it('writes a v1 request atomically, with n strictly increasing, and returns the reply', async () => {
    const dir = tmp();
    const m = manager(dir, () => ({}));
    const c = clientFor(dir, m);
    const r1 = await c.request({ mode: 'headless', dsf: null });
    const r2 = await c.request({ mode: 'headed', dsf: 1.5 });
    expect(r1).toMatchObject({ n: 1, ok: true, pid: 4242 });
    expect(r2.n).toBe(2);
    expect(m.seen.map((s) => s.n)).toEqual([1, 2]);
    expect(m.seen.every((s) => s.v === 1)).toBe(true);
    expect(m.seen[1].launch).toEqual({ mode: 'headed', dsf: 1.5 });
    // A request file only ever appears whole: the temp file is not named request-<n>.json, and is gone when the manager reads.
    for (const s of m.seen) expect(s.names.filter((x) => /^\.request-\d+\.json\.tmp$/.test(x))).toEqual([]);
  });

  it('continues numbering after what is already in the directory and keeps one request outstanding', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'request-4.json'), '{}'); writeFileSync(join(dir, 'reply-4.json'), '{}');
    const m = manager(dir, () => ({}));
    const c = clientFor(dir, m);
    expect(c.nextN).toBe(5);
    const [a, b] = [c.request({ mode: 'headless', dsf: null }), undefined];
    void b;
    expect((await a).n).toBe(5);
    expect(c.nextN).toBe(6);
  });

  it('turns a refused reply, an errored reply, a timeout and a malformed reply into CtlErrors of the right kind', async () => {
    const cases: Array<[Partial<CtlReply> | null, string, RegExp]> = [
      [{ ok: false, refused: 'no headed display on this machine' }, 'refused', /no headed display/],
      [{ ok: false, error: 'edge did not answer CDP in 60 s' }, 'error', /did not answer CDP/],
      [null, 'timeout', /no reply to request 1 within 5 s/],
      [{ v: 2 as 1 }, 'protocol', /not a v1 reply/],
      [{ launch: { mode: 'headless', dsf: null } }, 'protocol', /launched/],
    ];
    for (const [answer, kind, re] of cases) {
      const dir = tmp();
      const c = clientFor(dir, manager(dir, () => answer));
      const err = await c.request({ mode: 'headed', dsf: 1.5 }).then(() => null, (e: unknown) => e as CtlError);
      expect(err, kind).toBeInstanceOf(CtlError);
      expect(err!.kind).toBe(kind);
      expect(err!.message).toMatch(re);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('cross-launch statistics', () => {
  const launch = (arm: LaunchResult['arm'], index: number, fps: number, work: number, status: LaunchResult['status'] = 'ok'): LaunchResult => ({
    index, arm, seq: 0, status, ...(status === 'ok' ? {
      observed: { mode: arm === 'headless' ? 'headless' : 'headed', dpr: 1 },
      analysis: {
        refreshMs: 16.7, slowThresholdMs: 25.05,
        base: { fps, slowPct: 100 - fps, workMs: work, gpuMs: null, frameP50Ms: 1000 / fps, frameP95Ms: 2000 / fps, slices: 8 },
        rungs: [{ name: 'canvas', steps: ['canvas'], refused: false, stats: { fps: fps - 5, slowPct: 100 - fps + 5, workMs: work + 1, gpuMs: null, frameP50Ms: 1000 / (fps - 5), frameP95Ms: 2000 / (fps - 5), slices: 4 } }],
      },
    } : { reason: 'refused for the test' }),
  });

  it('a launch is one session: arm base values are one per ok launch, and a refused launch contributes none', () => {
    const s = summarizeArm('headless', [launch('headless', 0, 60, 6), launch('headless', 3, 58, 7), launch('headless', 6, 62, 6.5), launch('headless', 7, 10, 1, 'refused'), launch('headed', 1, 30, 9)]);
    expect(s.launches).toBe(3);
    expect(s.base.fps.values).toEqual([60, 58, 62]);
    expect(s.base.fps.median).toBe(60);
    expect(s.rungs.canvas.fps.values).toEqual([55, 53, 57]);
    expect(s.base.gpuMs.median, 'an unavailable stat is null, never 0').toBeNull();
    expect(s.spread.fps).toBeCloseTo(2, 6);
  });

  it('compares arms with a CI at 3 launches, with the pooled within-arm spread as the floor; below 3 it reports medians and spread only', () => {
    const a = [60, 58, 62], b = [35, 34, 36];
    const c = compareLaunchArms('headless', 'headed', 'fps', 'base', a, b, 5);
    expect(c.delta).toBe(-25);
    expect(c.ci95).not.toBeNull();
    expect(c.spread).toBeCloseTo(Math.sqrt((4 + 4 + 1 + 1) / 4), 6);
    expect(c.verdict).toBe('differs');
    const same = compareLaunchArms('headless', 'headed', 'fps', 'base', [60, 58, 62], [60.2, 58.1, 61.9], 5);
    expect(same.verdict).toBe('not-distinguishable');
    const two = compareLaunchArms('headless', 'headed', 'fps', 'base', [60, 58], [35, 34], 5);
    expect(two).toMatchObject({ ci95: null, verdict: 'no-ci', lowPower: true });
    expect(two.spread).not.toBeNull();
    const one = compareLaunchArms('headless', 'headed', 'fps', 'base', [60], [35], 5);
    expect(one).toMatchObject({ ci95: null, spread: null, verdict: 'no-ci' });
  });

  it('compareAllArms covers the base and every rung present in both arms', () => {
    const arms = [
      summarizeArm('headless', [launch('headless', 0, 60, 6), launch('headless', 3, 58, 7), launch('headless', 6, 62, 6.5)]),
      summarizeArm('headed', [launch('headed', 1, 35, 9), launch('headed', 4, 34, 9.5), launch('headed', 7, 36, 9.2)]),
    ];
    const all = compareAllArms(arms, 9);
    expect(new Set(all.map((x) => x.at))).toEqual(new Set(['base', 'canvas']));
    expect(all.filter((x) => x.stat === 'fps' && x.at === 'base')).toHaveLength(1);
  });

  it('the report states refusals with reasons, and says plainly when there is no CI', () => {
    const l = [launch('headless', 0, 60, 6), launch('headed', 1, 0, 0, 'refused')];
    const arms = [summarizeArm('headless', l), summarizeArm('headed', l)];
    const md = formatLadderMd({
      schema: 1, kind: 'ladder', label: 't', scenario: 'eastham-square', at: '2026-12-11T00:00:00Z', target: TARGET, panels: [],
      options: { arms: ['headless', 'headed'], perArm: 1, slices: 4, sliceMs: 4000, settleMs: 400, seed: 1 }, spreadsOnly: true, browserControl: { available: false, caps: [] },
      launches: l, arms, comparisons: [], refusals: [{ scope: 'launch', arm: 'headed', launch: 1, reason: 'no browser control (SIM_BROWSER_CTL unset)' }], notes: [],
    });
    expect(md).toContain('Fewer than 3 launches per arm');
    expect(md).toContain('launch 2: no browser control (SIM_BROWSER_CTL unset)');
    expect(md).toContain('refused for the test');
    expect([...md].some((ch) => ch === String.fromCharCode(0x2013) || ch === String.fromCharCode(0x2014)), 'no en or em dash in the report').toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('runLadder: refusals are recorded, never skipped', () => {
  const PRE = {} as PreflightResult;
  const baseOpts = (over: Partial<LadderOptions> = {}): LadderOptions => ({
    scenario: 'eastham-square', target: TARGET, panels: [], arms: ['headless', 'headed', 'headed-dsf'], perArm: 1, slices: 4, sliceMs: 500, settleMs: 100, seed: 3, label: 'unit', runsDir: tmp(), json: false, attended: false, ...over,
  });
  const okLaunch = (p: { index: number; arm: LaunchResult['arm']; seq: number }, mode: 'headless' | 'headed', dpr: number): LaunchResult => ({
    index: p.index, arm: p.arm, seq: p.seq, status: 'ok', observed: { mode, dpr },
    analysis: { refreshMs: 16.7, slowThresholdMs: 25, base: { fps: 60, slowPct: 1, workMs: 5, gpuMs: 3, frameP50Ms: 16.7, frameP95Ms: 20, slices: 8 }, rungs: [{ name: 'canvas', steps: ['canvas'], refused: true, reason: 'control failed: for the test' }] },
  });
  function deps(env: CtlEnv, over: Partial<LadderDeps> = {}): { d: LadderDeps; requested: LaunchSpec[]; ran: string[] } {
    const requested: LaunchSpec[] = []; const ran: string[] = [];
    const d: LadderDeps = {
      loadScenario: (n) => ({ name: n, pins: { degmul: 1, renderAdapt: 0 } }) as never,
      runLive: (fn) => fn(PRE),
      ctlEnv: env,
      requestLaunch: async (spec) => { requested.push(spec); return { v: 1, n: requested.length, ok: true, launch: spec, pid: 1, renderer: 'FAKE', flags: [] }; },
      observeCurrent: async () => ({ mode: 'headless', dpr: 1 }),
      runLaunch: async (p, arm) => { ran.push(arm.id); return okLaunch(p, arm.launch.mode, arm.wantDpr); },
      now: () => new Date('2026-12-11T00:00:00Z'), log: () => undefined,
      ...over,
    };
    return { d, requested, ran };
  }

  it('without browser control only the current launch runs; every other arm is refused with the unset-CTL reason, and a repeat of the current arm too', async () => {
    const { d, requested, ran } = deps(ctlEnv(envOf({})));
    const out = await runLadder(baseOpts({ perArm: 2 }), d);
    expect(requested, 'no restart is ever requested without a control directory').toEqual([]);
    expect(ran).toEqual(['headless']);
    expect(out.exitCode).toBe(3);
    const r = out.result!;
    const refused = r.launches.filter((l) => l.status === 'refused');
    expect(refused).toHaveLength(5);
    for (const l of refused) expect(l.reason).toMatch(/^no browser control \(SIM_BROWSER_CTL unset\)/);
    expect(refused.find((l) => l.arm === 'headless')!.reason).toMatch(/a repeat launch would need a restart/);
    expect(r.refusals.filter((f) => f.scope === 'arm').map((f) => f.arm)).toEqual(['headed', 'headed-dsf']);
  });

  it('with only the headless capability, headed arms are refused with the capability reason and no restart is requested for them', async () => {
    const { d, requested, ran } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless' })));
    const out = await runLadder(baseOpts(), d);
    expect(requested).toEqual([{ mode: 'headless', dsf: null }]);
    expect(ran).toEqual(['headless']);
    const refusedReasons = out.result!.launches.filter((l) => l.status === 'refused').map((l) => l.reason);
    expect(refusedReasons).toHaveLength(2);
    expect(refusedReasons.every((r) => /SIM_BROWSER_CAPS lacks headed/.test(r as string))).toBe(true);
    expect(out.exitCode).toBe(3);
  });

  it('records a refused reply and a timed-out reply as launch refusals with the manager\'s words, and carries on with the other launches', async () => {
    let n = 0;
    const { d, ran } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), {
      requestLaunch: async (spec) => {
        n++;
        if (spec.mode === 'headed' && spec.dsf === 1) throw new CtlError('no display on this machine', 'refused');
        if (spec.mode === 'headed') throw new CtlError('no reply to request 3 within 120 s', 'timeout');
        return { v: 1, n, ok: true, launch: spec, pid: 1, renderer: 'FAKE', flags: [] };
      },
    });
    const out = await runLadder(baseOpts(), d);
    const by = (arm: string): LaunchResult => out.result!.launches.find((l) => l.arm === arm)!;
    expect(by('headed')).toMatchObject({ status: 'refused' });
    expect(by('headed').reason).toBe('the manager did not start the launch (refused): no display on this machine');
    expect(by('headed-dsf').reason).toBe('the manager did not start the launch (timeout): no reply to request 3 within 120 s');
    expect(ran).toEqual(['headless']);
  });

  it('runs every arm in the balanced order when the manager can do everything, and exits 0 only when nothing was refused', async () => {
    const { d, requested } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), {
      runLaunch: async (p, arm) => ({ ...okLaunch(p, arm.launch.mode, arm.wantDpr), analysis: { ...okLaunch(p, arm.launch.mode, arm.wantDpr).analysis!, rungs: [] } }),
    });
    const out = await runLadder(baseOpts({ perArm: 3, arms: ['headless', 'headed', 'headed-dsf'] }), d);
    expect(requested.map((s) => `${s.mode}:${s.dsf}`)).toEqual(['headless:null', 'headed:1', 'headed:1.5', 'headed:1.5', 'headed:1', 'headless:null', 'headless:null', 'headed:1', 'headed:1.5']);
    expect(out.exitCode).toBe(0);
    expect(out.result!.spreadsOnly).toBe(false);
    expect(out.result!.comparisons.length).toBeGreaterThan(0);
  });

  it('a launch that throws is recorded as failed and the next launch still runs; a rung refusal inside an ok launch is listed', async () => {
    let i = 0;
    const { d } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), {
      runLaunch: async (p, arm) => { if (i++ === 0) throw new Error('login never completed'); return okLaunch(p, arm.launch.mode, arm.wantDpr); },
    });
    const out = await runLadder(baseOpts({ arms: ['headless', 'headed'] }), d);
    expect(out.result!.launches.map((l) => l.status)).toEqual(['failed', 'ok']);
    expect(out.result!.refusals.some((f) => f.scope === 'launch' && /login never completed/.test(f.reason))).toBe(true);
    expect(out.result!.refusals.some((f) => f.scope === 'rung' && f.rung === 'canvas' && /control failed/.test(f.reason))).toBe(true);
    expect(out.exitCode).toBe(3);
  });

  it('a bad scenario name exits 64 before the lock; the run writes ladder.json and ladder.md', async () => {
    const bad = deps(ctlEnv(envOf({})), { loadScenario: () => { throw new Error('unknown scenario nope'); } });
    expect((await runLadder(baseOpts(), bad.d)).exitCode).toBe(64);
    const opts = baseOpts({ arms: ['headless'] });
    const { d } = deps(ctlEnv(envOf({})));
    await runLadder(opts, d);
    const dir = join(opts.runsDir, opts.label);
    expect(JSON.parse(readFileSync(join(dir, 'ladder.json'), 'utf8'))).toMatchObject({ kind: 'ladder', scenario: 'eastham-square', target: TARGET });
    expect(readFileSync(join(dir, 'ladder.md'), 'utf8')).toContain('# Reality ladder: eastham-square (unit)');
  });
});
