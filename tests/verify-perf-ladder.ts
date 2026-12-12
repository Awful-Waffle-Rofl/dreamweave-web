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
  ARM_FLOOR_SPREADS, applyRow, controlShortfall, revertRow, PIN_RATIO_JS, READ_STATE_JS, RungRevertError, UNPIN_RATIO_JS, analyzeLadder, armDefs, armOfObserved, blankRefusal, bufferCode, buildRungRows, buildSteps, compareAllArms, compareLaunchArms,
  controlObserveJs, describeCode, formatLadderMd, hiddenSliceRefusal, panelsAddedNothing, panelsReplacedBase, parseArms, parseTarget, pinRefusal, planLaunches, refreshFromIntervals, scheduleFailureReason, summarizeArm,
  stepsNotApplicable, worldRefusal,
  type BaseState, type LadderBrowser, type LaunchResult, type PageState, type Target,
} from '../tools/lib/ladder-lib.ts';
import { ScheduleError, analyze, runAdaptive, runSchedule, buildSchedule, type SliceRecord } from '../tools/lib/perf-ablate-lib.ts';
import { sliceProbeOptions } from '../tools/perf-ablate.ts';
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
function fakeWindow(over: { dynamic?: boolean; panels?: boolean; panelIds?: string[]; visibility?: string; lagMs?: number } = {}) {
  const st = {
    inner: [1568, 775] as [number, number], outer: [1568, 775] as [number, number], dpr: 1, ratio: 1, panels: over.panels ?? false, panelIds: [...(over.panelIds ?? [])],
    visibility: over.visibility ?? 'visible', resizes: 0, buf: [1568, 775] as [number, number],
  };
  const live = (): [number, number] => [Math.floor(st.inner[0] * st.ratio), Math.floor(st.inner[1] * st.ratio)];
  // lagMs > 0: the drawing buffer follows a WINDOW change (a CDP command) that many ms later, as the game's resize handler does on the window's resize event; the page's own resize()
  // and setPixelRatio() update it at once. 0: the buffer is always the live product of the window and the ratio.
  const lag = over.lagMs ?? 0;
  const bufNow = (): [number, number] => (lag > 0 ? st.buf : live());
  const changed = (): void => { if (lag > 0) { const t = setTimeout(() => { st.buf = live(); }, lag); (t as { unref?: () => void }).unref?.(); } };
  const canvas = { get clientWidth() { return st.inner[0]; }, get clientHeight() { return st.inner[1]; } };
  const gl = { get drawingBufferWidth() { return bufNow()[0]; }, get drawingBufferHeight() { return bufNow()[1]; }, getExtension: () => null, getParameter: () => null };
  const renderer = { domElement: canvas, getContext: () => gl, getPixelRatio: () => st.ratio, setPixelRatio: (r: number) => { st.ratio = r; st.buf = live(); } };
  const sceneManager = { renderer, dynamicResolution: over.dynamic ? {} : null, resize: () => { st.resizes++; st.buf = live(); } };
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
      querySelectorAll: () => st.panelIds.map((id) => ({ dataset: { panel: id }, getBoundingClientRect: () => ({ width: 100, height: 100 }) })),
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  };
  const run = <T,>(js: string): T => runInNewContext(js, ctx) as T;
  // With a lag the page's waits are real (a few ms), so polling it lets the buffer catch up; without one they are instant.
  const wait = async (): Promise<void> => { if (lag > 0) await new Promise<void>((r) => setTimeout(r, 10)); };
  return { st, run, changed, page: { evaluate: async (js: string) => run(js), waitForTimeout: wait } as PerfPage, win };
}

describe('the rung page tasks against a fake window', () => {
  it('READ_STATE_JS reports the window, the pixel ratio, the drawing buffer, the visibility and the panels window', () => {
    const w = fakeWindow({ panels: true, panelIds: ['0x21000034', '0x21000001'] });
    const s = w.run<PageState>(READ_STATE_JS);
    expect(s).toMatchObject({ innerWidth: 1568, innerHeight: 775, dpr: 1, ratio: 1, buffer: [1568, 775], canvasClient: [1568, 775], visibility: 'visible', panelsOpen: true, panelElements: 2, panelIds: ['0x21000001', '0x21000034'], dynamicResolution: false });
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
interface FakeBrowserOptions {
  /** Every window change is ignored (the browser never follows). */
  ignoreResize?: boolean;
  /** Only the first N viewport overrides take effect; later ones are ignored (a revert that does not take). */
  ignoreSetsAfter?: number;
  stuckPanels?: boolean;
  /** The panels window shows ONE panel at a time (PanelsWindow.ts): a key opens its panel in place of the current one, and the current panel's own key closes the window. */
  onePanel?: boolean;
  /** A headless clear of the metrics override lands on the browser's default window (1256x708, DPR 1), as measured live. */
  clearResetsToDefaultWindow?: boolean;
}

/** `over` is read at each call, so a test can flip a fault on between an apply and a revert. */
function fakeBrowser(w: ReturnType<typeof fakeWindow>, mode: 'headless' | 'headed', over: FakeBrowserOptions = {}) {
  const calls: string[] = [];
  // Each key toggles its own panel (id `P_<key>`) inside the one panels window, which is up while any panel is open; panels already open in the window are the keys' too.
  const open = new Set<string>(w.st.panelIds.map((id) => id.replace(/^P_/, '')));
  let sets = 0;
  const api: LadderBrowser = {
    mode,
    cdp: async (method, params = {}) => {
      calls.push(`${method} ${JSON.stringify(params)}`);
      if (method === 'Emulation.setDeviceMetricsOverride') {
        sets++;
        if (!over.ignoreResize && (over.ignoreSetsAfter === undefined || sets <= over.ignoreSetsAfter)) { w.st.inner = [params.width as number, params.height as number]; w.st.dpr = params.deviceScaleFactor as number; w.changed(); }
      }
      if (method === 'Emulation.clearDeviceMetricsOverride') { if (mode === 'headless' && over.clearResetsToDefaultWindow) { w.st.inner = [1256, 708]; w.st.dpr = 1; w.changed(); } /* a headed window keeps its own size */ }
      if (method === 'Browser.getWindowForTarget') return { windowId: 7, bounds: { left: 10, top: 10, width: w.st.outer[0], height: w.st.outer[1], windowState: 'normal' } };
      if (method === 'Browser.setWindowBounds') {
        const b = params.bounds as { width?: number; height?: number };
        if (b.width !== undefined && b.height !== undefined && !over.ignoreResize) { w.st.outer = [b.width, b.height]; w.st.inner = [b.width - 16, b.height - 88]; w.changed(); }
      }
      return {};
    },
    press: async (k) => {
      calls.push(`press ${k}`);
      if (over.stuckPanels) return;
      if (over.onePanel) { const was = open.has(k); open.clear(); if (!was) open.add(k); } else if (open.has(k)) open.delete(k); else open.add(k);
      w.st.panels = open.size > 0; w.st.panelIds = [...open].map((x) => `P_${x}`).sort();
    },
    wait: async () => undefined,
  };
  return { api, calls, over };
}

function baseOf(w: ReturnType<typeof fakeWindow>): BaseState {
  return { innerWidth: w.st.inner[0], innerHeight: w.st.inner[1], dpr: w.st.dpr, ratio: w.st.ratio, panelsOpen: w.st.panels, panelIds: [...w.st.panelIds].sort(), bounds: { left: 10, top: 10, width: w.st.outer[0], height: w.st.outer[1], windowState: 'normal' } };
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
    expect(rows.map((r) => r.control.expect)).toMatchObject([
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
    expect(calls.filter((c) => c.startsWith('Emulation.setDeviceMetricsOverride')).map((c) => JSON.parse(c.slice(c.indexOf('{'))).deviceScaleFactor)).toEqual([1, 1.5, 1, 1]); // apply: canvas (1), dpr (1.5); revert in reverse: dpr back to 1 at the target size, canvas back to the base size
    expect(calls.filter((c) => c.startsWith('Emulation.clearDeviceMetricsOverride')), 'a headless revert never clears the override: live, a clear took the launch\'s own viewport with it').toHaveLength(0);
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
    expect(out.canvas.reason).toMatch(/^control failed: the condition did not take effect: wanted drawing buffer 1890x1060 \(tol 0\), observed drawing buffer 1568x775/);
    expect(out['canvas+dpr'].reason, 'the control readings are decoded, never raw codes').toContain(describeCode(bufferCode(2835, 1590)));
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

  it('panel keys on a window that shows one panel at a time: the second key REPLACES the first (an opening, not a closing), and the revert presses only while the window differs from base', async () => {
    // First live perf-trace run: --panels F12,F8 ended with no panels window. F8 replaced the inventory, the step read the lost panel as "a key closed a base panel", pressed F8 again (closing the
    // window), and the revert then pressed F12, which opened the inventory again ("the panels window is still up after revert").
    const w = fakeWindow();
    const fb = fakeBrowser(w, 'headless', { onePanel: true });
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: fb.api, target: TARGET, base, panelKeys: ['F12', 'F8'] }), TARGET, base, [1568, 775]);
    const full = rows[2];
    const { node } = await applyRow(w.page, full);
    expect(w.st.panels, 'the panels window is up with the last key\'s panel').toBe(true);
    expect(w.st.panelIds).toEqual(['P_F8']);
    const step = (node as { steps: Array<{ step: string; added: Array<{ key: string; replaced: string[] }>; noEffect: string[]; restoredAtOnce: unknown[] }> }).steps.find((x) => x.step === 'panels')!;
    expect(step.added.map((a) => a.key)).toEqual(['F12', 'F8']);
    expect(step.added[1].replaced).toEqual(['P_F12']);
    expect(step.restoredAtOnce).toEqual([]); expect(step.noEffect).toEqual([]);
    expect(w.run<number>(full.control.observe), 'the control sees the panels window up').toBe(bufferCode(2835, 1590));
    const out = await revertRow(w.page, full);
    expect((out.node as { mismatched: string[] }).mismatched).toEqual([]);
    expect(w.st.panels).toBe(false); expect(w.st.panelIds).toEqual([]);
    expect(fb.calls.filter((c) => c.startsWith('press'))).toEqual(['press F12', 'press F8', 'press F8']); // F12 is NOT pressed back: the window was already closed
  });

  it('a key that only closes a panel the base had open is pressed back at once and counted as no opening', async () => {
    const w = fakeWindow({ panels: true, panelIds: ['P_F12'] });
    const fb = fakeBrowser(w, 'headless', { onePanel: true });
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: fb.api, target: TARGET, base, panelKeys: ['F12'] }), TARGET, base, [1568, 775]);
    const { node } = await applyRow(w.page, rows[2]);
    expect(fb.calls.filter((c) => c.startsWith('press'))).toEqual(['press F12', 'press F12']);
    expect(w.st.panelIds).toEqual(['P_F12']);
    expect(panelsAddedNothing(node)).toMatch(/no panel key opened anything.*1 key\(s\) closed a panel that was open at base/);
  });

  it('a key that REPLACES a panel open at base is refused at the apply, with the key and the panel named (a key press cannot put it back)', async () => {
    const w = fakeWindow({ panels: true, panelIds: ['P_F12'] });
    const fb = fakeBrowser(w, 'headless', { onePanel: true });
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: fb.api, target: TARGET, base, panelKeys: ['F8'] }), TARGET, base, [1568, 775]);
    const { node } = await applyRow(w.page, rows[2]);
    expect(w.st.panelIds).toEqual(['P_F8']); // F8 replaced the base panel
    expect(panelsAddedNothing(node), 'it is an opening, so the "nothing opened" refusal does not fire').toBeNull();
    expect(panelsReplacedBase(node)).toMatch(/^key F8 replaced a panel that was open at base \(P_F12\); a key press cannot put it back/);
    // The positive control: the same key with nothing open at base replaces nothing.
    const w2 = fakeWindow(); const fb2 = fakeBrowser(w2, 'headless', { onePanel: true }); const base2 = baseOf(w2);
    const rows2 = buildRungRows(buildSteps({ browser: fb2.api, target: TARGET, base: base2, panelKeys: ['F8'] }), TARGET, base2, [1568, 775]);
    expect(panelsReplacedBase((await applyRow(w2.page, rows2[2])).node)).toBeNull();
    // Keys opened one after the other in an empty window replace each other, not a base panel: not refused.
    const w3 = fakeWindow(); const fb3 = fakeBrowser(w3, 'headless', { onePanel: true }); const base3 = baseOf(w3);
    const rows3 = buildRungRows(buildSteps({ browser: fb3.api, target: TARGET, base: base3, panelKeys: ['F12', 'F8'] }), TARGET, base3, [1568, 775]);
    expect(panelsReplacedBase((await applyRow(w3.page, rows3[2])).node)).toBeNull();
  });

  it('reverting in the runner\'s order (page task, then node hook) restores a headless target; the other order fails on the pinned renderer ratio', async () => {
    const mk = async () => {
      const w = fakeWindow(); const fb = fakeBrowser(w, 'headless'); const base = baseOf(w);
      const rows = buildRungRows(buildSteps({ browser: fb.api, target: TARGET, base, panelKeys: [] }), TARGET, base, [1568, 775]);
      await applyRow(w.page, rows[1]);
      return { w, row: rows[1] };
    };
    const a = await mk();
    expect(a.w.st.ratio).toBe(1.5);
    await revertRow(a.w.page, a.row);
    expect(a.w.st.ratio).toBe(1); expect(a.w.run<PageState>(READ_STATE_JS).buffer).toEqual([1568, 775]); expect(a.w.st.dpr).toBe(1);
    const b = await mk();
    const err = await b.row.node!.revert(b.w.page).then(() => null, (e: unknown) => e as RungRevertError); // the node hook alone, with the pin still in force
    expect(err).toBeInstanceOf(RungRevertError);
    expect(err!.message).toMatch(/renderer pixel ratio 1\.5 after revert, base was 1/);
  });

  it('the control shortfall reads once: what the control saw, then what the row needs', () => {
    const t = controlShortfall(bufferCode(2835, 1590) + 1e10, bufferCode(2835, 1590), true);
    expect(t).toBe('the control read drawing buffer 2835x1590, panels window NOT up; the row needs drawing buffer 2835x1590, panels window up');
    expect(controlShortfall(bufferCode(1890, 1060), bufferCode(2835, 1590), false)).toBe('the control read drawing buffer 1890x1060; the row needs drawing buffer 2835x1590');
  });

  it('a revert that leaves the browser changed THROWS (it is fatal to the launch, not a refused row), naming what is still different', async () => {
    const w = fakeWindow();
    const fb = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: fb.api, target: TARGET, base, panelKeys: ['F12'] }), TARGET, base, [1568, 775]);
    await rows[2].node!.apply(w.page);
    fb.over.stuckPanels = true; // the panels window is up and the key no longer closes it
    const err = await rows[2].node!.revert(w.page).then(() => null, (e: unknown) => e as RungRevertError);
    expect(err).toBeInstanceOf(RungRevertError);
    expect(err!.mismatched).toContain('the panels window is still up after revert');
    expect(err!.message).toMatch(/^revert did not restore base: /);
  });

  it('F1: a revert that does not take ends the run before any later base slice is measured; with a revert that does take, the same run completes', async () => {
    const run = async (ignoreSetsAfter?: number): Promise<{ records: SliceRecord[]; error: ScheduleError | null }> => {
      const world = createFakeWorld(FULL_WORLD);
      const w = fakeWindow();
      const { api } = fakeBrowser(w, 'headless', ignoreSetsAfter === undefined ? {} : { ignoreSetsAfter });
      const base = baseOf(w);
      const rows = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: [] }), TARGET, base, [1568, 775]).slice(0, 1);
      const routed: PerfPage = {
        evaluate: (js) => (js === rows[0].control.observe || js === READ_STATE_JS ? Promise.resolve(w.run(js)) : world.page.evaluate(js)),
        waitForTimeout: (ms) => world.page.waitForTimeout(ms),
      };
      try { return { records: (await runAdaptive(routed, rows, { cycles: 2, refusalDrop: false }, RUN)).records, error: null }; } catch (e) { return { records: (e as ScheduleError).records, error: e as ScheduleError }; }
    };
    const healthy = await run();
    expect(healthy.error).toBeNull();
    expect(healthy.records.filter((r) => r.step.kind === 'base').length, 'the positive control: 2 cycles of B A B A B... all ran').toBeGreaterThanOrEqual(4);
    const broken = await run(1); // the apply's override takes effect, the revert's does not
    expect(broken.error, 'the run stopped').toBeInstanceOf(ScheduleError);
    expect(broken.error!.message).toMatch(/revert did not restore base: .*viewport 1890x1060 after revert, base was 1568x775/);
    expect(broken.records.map((r) => r.step.kind), 'only the base slice that ran BEFORE the failed rung exists: no base slice measured in the unrestored browser reaches the analysis').toEqual(['base']);
    expect(scheduleFailureReason([`[perf-ablate] ${broken.error!.message}; the active ablation was reverted, 1 slices saved to /x/records.partial.json`])).toMatch(/^revert did not restore base: .*viewport 1890x1060/);
  });

  it('F2: the revert and the apply wait for the page to follow the window (the buffer updates after the command returns), and give up after a deadline', async () => {
    const w = fakeWindow({ lagMs: 15 });
    const { api } = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    const [row] = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: [] }), TARGET, base, [1568, 775]);
    const applied = (await row.node!.apply(w.page)) as { steps: Array<{ converged: boolean; reads: number }> };
    expect(applied.steps[0].converged).toBe(true);
    expect(applied.steps[0].reads, 'the first read saw the stale buffer: the race is real in this fake').toBeGreaterThan(1);
    expect(w.st.buf).toEqual([1890, 1060]);
    const reverted = (await row.node!.revert(w.page)) as { mismatched: string[]; reads: number };
    expect(reverted.mismatched).toEqual([]);
    expect(reverted.reads).toBeGreaterThan(1);
    // A buffer that never follows is not waited for forever: the revert throws once the polls run out.
    const stuck = fakeWindow({ lagMs: 60_000 });
    const sb = fakeBrowser(stuck, 'headless');
    const [srow] = buildRungRows(buildSteps({ browser: sb.api, target: TARGET, base: baseOf(stuck), panelKeys: [] }), TARGET, baseOf(stuck), [1568, 775]);
    stuck.st.inner = [1890, 1060]; stuck.st.buf = [1890, 1060];
    const err = await srow.node!.revert(stuck.page).then(() => null, (e: unknown) => e as RungRevertError);
    expect(err).toBeInstanceOf(RungRevertError);
    expect(err!.mismatched.join(' ')).toContain('drawing buffer 1890x1060 after revert, base was 1568x775');
  }, 20_000);

  it('the headless canvas revert re-asserts the base size and never clears the override: live (Eastham, headless Edge) a clear + setViewportSize left 1256x708, the unemulated window', async () => {
    const w = fakeWindow();
    const { api, calls } = fakeBrowser(w, 'headless', { clearResetsToDefaultWindow: true });
    const base = baseOf(w);
    const [row] = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: [] }), TARGET, base, [1568, 775]);
    await row.node!.apply(w.page);
    const reverted = (await row.node!.revert(w.page)) as { mismatched: string[] };
    expect(reverted.mismatched).toEqual([]);
    expect(w.st.inner).toEqual([1568, 775]);
    expect(calls.some((c) => c.startsWith('Emulation.clearDeviceMetricsOverride'))).toBe(false);
    // The fake does model the live behaviour: a clear lands on the default window.
    await api.cdp('Emulation.clearDeviceMetricsOverride');
    expect(w.st.inner).toEqual([1256, 708]);
  });

  it('the panels rung has one name in every arm, and a headed arm has no dpr step', () => {
    const w = fakeWindow();
    const headed = buildSteps({ browser: fakeBrowser(w, 'headed').api, target: TARGET, base: baseOf(w), panelKeys: ['F12'] });
    expect(headed.map((s) => s.id)).toEqual(['canvas', 'panels']);
    const names = (steps: typeof headed): string[] => buildRungRows(steps, TARGET, baseOf(w), [1568, 775]).map((r) => r.name);
    expect(names(headed)).toEqual(['canvas', 'canvas+dpr+panels']);
    const headless = buildSteps({ browser: fakeBrowser(w, 'headless').api, target: TARGET, base: baseOf(w), panelKeys: ['F12'] });
    expect(names(headless)).toEqual(['canvas', 'canvas+dpr', 'canvas+dpr+panels']);
    const rows = buildRungRows(headed, TARGET, baseOf(w), [1568, 775]);
    expect(rows[1].describe).toContain('no DPR step in this arm');
    expect(rows[1].control.expect).toMatchObject({ value: bufferCode(1890, 1060) }); // the launch's own ratio (1 here), not the target's
  });

  it('F7: panels already open at base stay open: the revert closes only what the rung\'s keys opened, and the base ids are recorded', async () => {
    const w = fakeWindow({ panels: true, panelIds: ['P_F9'] });
    const { api, calls } = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    expect(base).toMatchObject({ panelsOpen: true, panelIds: ['P_F9'] });
    const rows = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: ['F12', 'F8'] }), TARGET, base, [1568, 775]);
    const applied = (await rows[2].node!.apply(w.page)) as { steps: Array<{ step: string; added?: Array<{ key: string; panels: string[] }>; panelsAtBase?: string[] }> };
    const p = applied.steps.find((s) => s.step === 'panels')!;
    expect(p.panelsAtBase).toEqual(['P_F9']);
    expect(p.added).toEqual([{ key: 'F12', panels: ['P_F12'], replaced: [] }, { key: 'F8', panels: ['P_F8'], replaced: [] }]);
    expect(w.st.panelIds).toEqual(['P_F12', 'P_F8', 'P_F9']);
    const reverted = (await rows[2].node!.revert(w.page)) as { mismatched: string[] };
    expect(reverted.mismatched).toEqual([]);
    expect(w.st.panelIds, 'P_F9 was the player\'s: still open').toEqual(['P_F9']);
    expect(w.st.panels).toBe(true);
    expect(calls.filter((c) => c.startsWith('press'))).toEqual(['press F12', 'press F8', 'press F8', 'press F12']);
  });

  it('F7: a key that closes a panel open at base is pressed back at once, and a panels rung whose keys opened nothing is refused, never reported as panels', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const w = fakeWindow({ panels: true, panelIds: ['P_F9'] });
    const { api } = fakeBrowser(w, 'headless');
    const base = baseOf(w);
    const rows = buildRungRows(buildSteps({ browser: api, target: TARGET, base, panelKeys: ['F9'] }), TARGET, base, [1568, 775]);
    const info = await rows[2].node!.apply(w.page);
    expect(w.st.panelIds, 'F9 closed the player\'s panel and was pressed again: it is back').toEqual(['P_F9']);
    expect(panelsAddedNothing(info)).toMatch(/no panel key opened anything .*panels already open at base: P_F9; 1 key\(s\) closed a panel that was open at base and were pressed back/);
    expect(panelsAddedNothing({ steps: [{ step: 'canvas' }] }), 'a rung without a panels step is never refused for it').toBeNull();
    const routed: PerfPage = {
      evaluate: (js) => (rows.some((r) => js === r.control.observe) || js.includes('__ladderRatio0') || js === READ_STATE_JS ? Promise.resolve(w.run(js)) : world.page.evaluate(js)),
      waitForTimeout: (ms) => world.page.waitForTimeout(ms),
    };
    const records = await runSchedule(routed, buildSchedule(rows.map((r) => r.name), 4), rows, RUN);
    const out = analyze(records, rows, { cycles: 4, seed: 5, refreshMs: 16.7 }).ablations;
    const refused: Record<string, { reason?: string }> = {};
    for (const [n, r] of Object.entries(out)) if (r.refused) refused[n] = { reason: r.reason };
    const ladder = analyzeLadder(records, rows, refused, { cycles: 4, refreshMs: 16.7, seed: 5 });
    const panels = ladder.rungs.find((r) => r.name === 'canvas+dpr+panels')!;
    expect(panels).toMatchObject({ refused: true });
    expect(panels.reason).toMatch(/no panel key opened anything/);
    expect(ladder.rungs.find((r) => r.name === 'canvas+dpr')!.refused, 'the rungs before it are unaffected').toBe(false);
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
  function manager(dir: string, answer: (req: { n: number; launch: LaunchSpec }) => Partial<CtlReply> | string | null) {
    const seen: Array<{ n: number; launch: LaunchSpec; v: number; names: string[] }> = [];
    const asked = new Set<number>();
    return {
      seen,
      /** Called from the injected sleep: looks for a new request and replies to it (once per request: a request answered with nothing stays unanswered). A string answer is written as the file's raw bytes. */
      poll(): void {
        for (const f of readdirSync(dir).sort()) {
          const m = /^request-(\d+)\.json$/.exec(f);
          if (!m || asked.has(Number(m[1])) || existsSync(join(dir, `reply-${m[1]}.json`))) continue;
          asked.add(Number(m[1]));
          const req = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { v: number; n: number; launch: LaunchSpec };
          seen.push({ ...req, names: readdirSync(dir) });
          const a = answer(req);
          if (typeof a === 'string') writeFileSync(join(dir, `reply-${m[1]}.json`), a);
          else if (a) writeFileSync(join(dir, `reply-${m[1]}.json`), JSON.stringify({ v: 1, n: req.n, ok: true, launch: req.launch, pid: 4242, renderer: 'FAKE GPU', flags: ['--mute-audio'], ...a }));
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
    const cases: Array<[Partial<CtlReply> | string | null, string, RegExp]> = [
      [{ ok: false, refused: 'no headed display on this machine' }, 'refused', /no headed display/],
      [{ ok: false, error: 'edge did not answer CDP in 60 s' }, 'error', /did not answer CDP/],
      [null, 'timeout', /no reply to request 1 within 5 s/],
      [{ v: 2 as 1 }, 'protocol', /not a v1 reply/],
      [{ launch: { mode: 'headless', dsf: null } }, 'protocol', /launched/],
      // F5: a reply that does not parse is a fault at once (no retry until the timeout), not a timeout.
      ['{"v":1,"n":1,"ok":tr', 'protocol', /^malformed reply: reply-1\.json is not valid JSON/],
      ['', 'protocol', /^malformed reply: reply-1\.json is not valid JSON/],
      // A reply to another request, a null body, a non-object body, an ok reply with no launch or a launch with no mode.
      [{ n: 2 }, 'protocol', /not a v1 reply to request 1 \(v 1, n 2\)/],
      ['null', 'protocol', /^malformed reply: reply-1\.json is not a JSON object \(null\)/],
      ['[1]', 'protocol', /^malformed reply: reply-1\.json is not a JSON object \(an array\)/],
      ['{"v":1,"n":1,"ok":true}', 'protocol', /^malformed reply: reply-1\.json is ok with no usable launch/],
      ['{"v":1,"n":1,"ok":true,"launch":{"dsf":1}}', 'protocol', /^malformed reply: reply-1\.json is ok with no usable launch/],
      ['{"v":1,"n":1,"ok":"yes"}', 'protocol', /^malformed reply: reply-1\.json has no boolean ok/],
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

  it('F5: after a timeout no new request is written until the old one is answered (a late reply counts) or abandoned', async () => {
    const dir = tmp();
    let answering = false;
    const m = manager(dir, () => (answering ? {} : null));
    const c = clientFor(dir, m, 2);
    const first = await c.request({ mode: 'headless', dsf: null }).then(() => null, (e: unknown) => e as CtlError);
    expect(first!.kind).toBe('timeout');
    expect(c.outstanding).toBe(1);
    // The manager is still silent: the next ask fails at once, and writes nothing.
    const second = await c.request({ mode: 'headed', dsf: 1 }).then(() => null, (e: unknown) => e as CtlError);
    expect(second).toBeInstanceOf(CtlError);
    expect(second!.kind).toBe('outstanding');
    expect(second!.message).toMatch(/request 1 timed out and is still unanswered: request 2 was not written/);
    expect(existsSync(join(dir, 'request-2.json'))).toBe(false);
    expect(readdirSync(dir).filter((f) => /^request-/.test(f))).toEqual(['request-1.json']);
    // The old reply arrives late: it ends the old request, and the next one goes out as n 2.
    writeFileSync(join(dir, 'reply-1.json'), JSON.stringify({ v: 1, n: 1, ok: true, launch: { mode: 'headless', dsf: null }, pid: 1, renderer: 'X', flags: [] }));
    answering = true;
    const third = await c.request({ mode: 'headed', dsf: 1 });
    expect(third.n).toBe(2);
    expect(c.outstanding).toBeNull();
    // An explicit abandon also frees the line.
    const dir2 = tmp();
    let answer2 = false;
    const c2 = clientFor(dir2, manager(dir2, () => (answer2 ? {} : null)), 1);
    await c2.request({ mode: 'headless', dsf: null }).catch(() => undefined);
    expect(c2.outstanding).toBe(1);
    c2.abandon();
    expect(c2.outstanding).toBeNull();
    answer2 = true;
    expect((await c2.request({ mode: 'headless', dsf: null })).n).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('cross-launch statistics', () => {
  const launch = (arm: LaunchResult['arm'], index: number, fps: number, work: number, status: LaunchResult['status'] = 'ok', refreshMs = 16.7): LaunchResult => ({
    index, arm, seq: 0, status, ...(status === 'ok' ? {
      observed: { mode: arm === 'headless' ? 'headless' : 'headed', dpr: 1 },
      analysis: {
        refreshMs, slowThresholdMs: refreshMs * 1.5,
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
    expect(c.floor).toBeCloseTo(3 * Math.sqrt((4 + 4 + 1 + 1) / 4), 6);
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

  it('F3: the cross-launch floor is 3 pooled launch sds; a seeded A/A simulation keeps false "differs" at 3 launches per arm at or below 4%, and shows 1 sd does not', () => {
    // mulberry32 + Box-Muller: normal launch values with the SAME mean in both arms (identical arms), 3 launches each, the rule applied exactly as the report applies it.
    const rng = (seed: number) => () => { let t = (seed = (seed + 0x6D2B79F5) >>> 0); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const rate = (floorSpreads: number, trials: number): number => {
      const r = rng(20261211);
      const normal = (): number => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
      let falseDiffers = 0;
      for (let i = 0; i < trials; i++) {
        const a = [normal(), normal(), normal()].map((x) => 50 + x), b = [normal(), normal(), normal()].map((x) => 50 + x);
        if (compareLaunchArms('headless', 'headed', 'workMs', 'base', a, b, 1000 + i, floorSpreads, 300).verdict === 'differs') falseDiffers++;
      }
      return falseDiffers / trials;
    };
    const at3 = rate(ARM_FLOOR_SPREADS, 1500);
    expect(ARM_FLOOR_SPREADS).toBe(3);
    // perf-stats.ts header: its A/A floor stays at or below about 3.5% false positives at 3 per arm (CI alone: 9.9%); a reviewer Monte Carlo of this rule gave 2.5% at 3 sd and 9.1% at 1 sd.
    expect(at3, `3 sd: ${(100 * at3).toFixed(2)}% false differs`).toBeLessThanOrEqual(0.04);
    const at1 = rate(1, 1500);
    expect(at1, `1 sd (the first version): ${(100 * at1).toFixed(2)}% false differs, which the simulation must be able to see`).toBeGreaterThan(0.06);
  }, 60_000);

  it('F4: fps and slow % are not compared between arms whose refresh differs by more than 5%; the ms stats still are, and the arms table carries each refresh', () => {
    const a = summarizeArm('headless', [launch('headless', 0, 60, 6, 'ok', 16.7), launch('headless', 3, 58, 7, 'ok', 16.7), launch('headless', 6, 62, 6.5, 'ok', 16.7)]);
    const b = summarizeArm('headed', [launch('headed', 1, 140, 9, 'ok', 6.94), launch('headed', 4, 138, 9.5, 'ok', 6.94), launch('headed', 7, 142, 9.2, 'ok', 6.94)]);
    expect(a.refreshMs).toBeCloseTo(16.7, 6);
    expect(b.refreshValues).toEqual([6.94, 6.94, 6.94]);
    const all = compareAllArms([a, b], 9);
    for (const stat of ['fps', 'slowPct'] as const) {
      const c = all.find((x) => x.stat === stat && x.at === 'base')!;
      expect(c.verdict).toBe('not-comparable');
      expect(c.note).toMatch(/refresh 16\.70 ms vs 6\.94 ms differ by more than 5%/);
      expect(c.ci95).toBeNull();
    }
    for (const stat of ['workMs', 'frameP50Ms', 'frameP95Ms'] as const) expect(all.find((x) => x.stat === stat && x.at === 'base')!.verdict, stat).not.toBe('not-comparable');
    // Within 5% (16.7 vs 16.9) they compare.
    const near = summarizeArm('headed', [launch('headed', 1, 35, 9, 'ok', 16.9), launch('headed', 4, 34, 9.5, 'ok', 16.9), launch('headed', 7, 36, 9.2, 'ok', 16.9)]);
    expect(compareAllArms([a, near], 9).find((x) => x.stat === 'fps' && x.at === 'base')!.verdict).toBe('differs');
    const md = formatLadderMd({
      schema: 1, kind: 'ladder', label: 't', scenario: 's', at: '2026-12-11T00:00:00Z', target: TARGET, panels: [], options: { arms: ['headless', 'headed'], perArm: 3, slices: 4, sliceMs: 4000, settleMs: 400, seed: 1 },
      spreadsOnly: false, browserControl: { available: true, caps: ['headless', 'headed'] }, launches: [], arms: [a, b], comparisons: all, refusals: [], notes: [],
    });
    expect(md).toMatch(/\| headed \| 3 \| 6\.94, 6\.94, 6\.94 \|/);
    expect(md).toContain('not-comparable (refresh 16.70 ms vs 6.94 ms differ by more than 5%');
  });

  it('the panels rung compares across arms because it has the same name in each', () => {
    const rung = (name: string) => ({ name, steps: ['canvas', 'dpr', 'panels'] as Array<'canvas' | 'dpr' | 'panels'>, refused: false, stats: { fps: 50, slowPct: 10, workMs: 8, gpuMs: null, frameP50Ms: 20, frameP95Ms: 30, slices: 4 } });
    const withPanels = (arm: LaunchResult['arm'], index: number, workMs: number): LaunchResult => {
      const l = launch(arm, index, 60, 6);
      return { ...l, analysis: { ...l.analysis!, rungs: [{ ...rung('canvas+dpr+panels'), stats: { ...rung('x').stats, workMs } }] } };
    };
    const s = [summarizeArm('headless', [withPanels('headless', 0, 8), withPanels('headless', 3, 8.2), withPanels('headless', 6, 7.9)]), summarizeArm('headed', [withPanels('headed', 1, 12), withPanels('headed', 4, 12.2), withPanels('headed', 7, 11.9)])];
    const at = compareAllArms(s, 4).filter((c) => c.at === 'canvas+dpr+panels' && c.stat === 'workMs');
    expect(at).toHaveLength(1);
    expect(at[0].verdict).toBe('differs');
  });

  it('the report states refusals with reasons, and says plainly when there is no CI', () => {
    const l = [launch('headless', 0, 60, 6), launch('headed', 1, 0, 0, 'refused')];
    const arms = [summarizeArm('headless', l), summarizeArm('headed', l)];
    const md = formatLadderMd({
      schema: 1, kind: 'ladder', label: 't', scenario: 'eastham-square', at: '2026-12-11T00:00:00Z', target: TARGET, panels: [],
      options: { arms: ['headless', 'headed'], perArm: 1, slices: 4, sliceMs: 4000, settleMs: 400, seed: 1 }, spreadsOnly: true, browserControl: { available: false, caps: [] },
      launches: l, arms, comparisons: [], refusals: [{ scope: 'launch', arm: 'headed', launch: 1, reason: 'no browser control (SIM_BROWSER_CTL unset)' }], notes: [],
    });
    expect(md).toContain('Fewer than 3 completed launches in an arm');
    expect(md).toContain('completed launches per arm: headless 1, headed 0');
    expect(md).toMatch(/\| headless \| 1 \| 16\.70 \|/); // the arms table carries each launch's refresh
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

  it('the under-3-launches banner follows the launches that COMPLETED: one refused launch of three leaves an arm at 2, and the report says so', async () => {
    let headed = 0;
    const { d } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), {
      requestLaunch: async (spec) => { if (spec.mode === 'headed' && ++headed === 2) throw new CtlError('the display went away', 'error'); return { v: 1, n: 1, ok: true, launch: spec, pid: 1, renderer: 'FAKE', flags: [] }; },
      runLaunch: async (p, arm) => ({ ...okLaunch(p, arm.launch.mode, arm.wantDpr), analysis: { ...okLaunch(p, arm.launch.mode, arm.wantDpr).analysis!, rungs: [] } }),
    });
    const out = await runLadder(baseOpts({ perArm: 3, arms: ['headless', 'headed'] }), d);
    expect(out.result!.arms.map((s) => s.launches)).toEqual([3, 2]);
    expect(out.result!.spreadsOnly).toBe(true);
    const md = formatLadderMd(out.result!);
    expect(md).toContain('completed launches per arm: headless 3, headed 2');
    // And all three completing clears it.
    const ok = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), { runLaunch: async (p, arm) => ({ ...okLaunch(p, arm.launch.mode, arm.wantDpr), analysis: { ...okLaunch(p, arm.launch.mode, arm.wantDpr).analysis!, rungs: [] } }) });
    expect((await runLadder(baseOpts({ perArm: 3, arms: ['headless', 'headed'] }), ok.d)).result!.spreadsOnly).toBe(false);
  });

  it('records whether the manager wiped the profile (the reply\'s wiped field) in ladder.json and the report; absent is recorded as null', async () => {
    let n = 0;
    const { d } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: '/ctl', SIM_BROWSER_CAPS: 'headless,headed,dsf' })), {
      requestLaunch: async (spec) => ({ v: 1, n: ++n, ok: true, launch: spec, pid: 1, renderer: 'FAKE', flags: [], ...(n === 2 ? { wiped: true } : n === 3 ? { wiped: false } : {}) }),
      runLaunch: async (p, arm, _pre, _sc, restart) => ({ ...okLaunch(p, arm.launch.mode, arm.wantDpr), restart, analysis: { ...okLaunch(p, arm.launch.mode, arm.wantDpr).analysis!, rungs: [] } }),
    });
    const opts = baseOpts();
    const out = await runLadder(opts, d);
    expect(out.result!.launches.map((l) => l.restart?.wiped)).toEqual([null, true, false]);
    const onDisk = JSON.parse(readFileSync(join(opts.runsDir, opts.label, 'ladder.json'), 'utf8')) as { launches: Array<{ restart: { wiped: boolean | null } }> };
    expect(onDisk.launches.map((l) => l.restart.wiped)).toEqual([null, true, false]);
    expect(readFileSync(join(opts.runsDir, opts.label, 'ladder.md'), 'utf8')).toContain('The manager wiped the browser profile for this launch');
  });

  it('F5: a hung manager costs ONE wait, not one per launch: after the timeout the other restart launches are refused at once and no further request is written', async () => {
    const dir = tmp();
    let t = 0;
    const ctl = new BrowserCtl(dir, { waitS: 1, pollMs: 100, now: () => t, sleep: async (ms) => { t += ms; } }); // nobody ever answers
    const { d, ran } = deps(ctlEnv(envOf({ SIM_BROWSER_CTL: dir, SIM_BROWSER_CAPS: 'headless,headed,dsf' })), { requestLaunch: (spec) => ctl.request(spec) });
    const out = await runLadder(baseOpts({ perArm: 2 }), d);
    expect(ran).toEqual([]);
    const reasons = out.result!.launches.map((l) => l.reason as string);
    expect(reasons[0]).toBe('the manager did not start the launch (timeout): no reply to request 1 within 1 s');
    for (const r of reasons.slice(1)) expect(r).toMatch(/^the manager did not start the launch \(outstanding\): request 1 timed out and is still unanswered/);
    expect(readdirSync(dir).filter((f) => /^request-/.test(f)), 'one request on disk').toEqual(['request-1.json']);
    expect(t, 'one wait only').toBe(1000);
    expect(out.exitCode).toBe(3);
  });
});

describe('what a launch is refused for (the decisions runRealLaunch makes, pure)', () => {
  const arms = armDefs(TARGET, new Set(['headless', 'headed', 'dsf']));
  it('after the blank page: wrong mode, wrong DPR, a hidden headed window, no refresh', () => {
    expect(blankRefusal(arms.headless, { mode: 'headless', dpr: 1 }, 'visible', 16.7)).toBeNull();
    expect(blankRefusal(arms.headless, { mode: 'headed', dpr: 1 }, 'visible', 16.7)).toBe('the browser is headed, arm headless needs headless');
    expect(blankRefusal(arms['headed-dsf'], { mode: 'headed', dpr: 1.25 }, 'visible', 16.7)).toBe('the headed browser reports devicePixelRatio 1.25, arm headed-dsf needs 1.5');
    expect(blankRefusal(armDefs(TARGET, new Set(['headless', 'headed'])).headed, { mode: 'headed', dpr: 1.25 }, 'visible', 16.7)).toMatch(/needs 1 \(the machine has no dsf capability/);
    expect(blankRefusal(arms.headed, { mode: 'headed', dpr: 1 }, 'hidden', 16.7)).toBe(`hidden window: document.visibilityState was 'hidden' on the blank page`);
    expect(blankRefusal(arms.headless, { mode: 'headless', dpr: 1 }, 'hidden', 16.7), 'a headless page has no window to hide').toBeNull();
    expect(blankRefusal(arms.headless, { mode: 'headless', dpr: 1 }, 'visible', null)).toMatch(/too few rAF intervals/);
  });

  it('in the world: a software rasteriser, a hidden headed window; and a scenario pin that did not hold', () => {
    expect(worldRefusal({ mode: 'headless', visibility: 'visible', software: false, gpu: 'ANGLE (NVIDIA)' })).toBeNull();
    expect(worldRefusal({ mode: 'headless', visibility: 'visible', software: true, gpu: 'SwiftShader' })).toBe('the page renders on a software rasteriser (SwiftShader): frame times say nothing about a real GPU');
    expect(worldRefusal({ mode: 'headed', visibility: 'hidden', software: false, gpu: 'x' })).toBe(`hidden window: document.visibilityState was 'hidden' in the world`);
    expect(worldRefusal({ mode: 'headless', visibility: 'hidden', software: false, gpu: 'x' })).toBeNull();
    expect(pinRefusal({ held: true, checks: [{ pin: 'degmul', ok: true }] })).toBeNull();
    expect(pinRefusal({ held: false, checks: [{ pin: 'degmul', ok: true }, { pin: 'renderAdapt', ok: false }, { pin: 'tier', ok: false }] })).toBe('a scenario pin did not hold: renderAdapt, tier');
  });

  it('after the slices: a headed launch whose window was not visible at the end of any slice is refused; a headless one never is', () => {
    const recs = [{ extra: 'visible' }, { extra: 'hidden' }, { extra: undefined }, { extra: 'visible' }];
    expect(hiddenSliceRefusal('headed', recs)).toMatch(/^hidden window: document.visibilityState was not 'visible' at the end of 2 of 4 slices/);
    expect(hiddenSliceRefusal('headed', [{ extra: 'visible' }, { extra: 'visible' }])).toBeNull();
    expect(hiddenSliceRefusal('headless', recs)).toBeNull();
  });

  it('F6: a combat run\'s own probe and the ladder\'s visibility read coexist (neither replaces the other), in the options and in the slice record', async () => {
    const combat = async (): Promise<unknown> => ({ engaged: 2 });
    const vis = async (): Promise<unknown> => 'visible';
    expect(sliceProbeOptions(combat, vis)).toEqual({ sliceProbe: combat, extraProbe: vis });
    expect(sliceProbeOptions(null, vis)).toEqual({ extraProbe: vis });
    expect(sliceProbeOptions(combat, undefined)).toEqual({ sliceProbe: combat });
    const world = createFakeWorld(FULL_WORLD);
    const records = await runSchedule(world.page, buildSchedule(['cond'], 1), [{
      name: 'cond', describe: 'x', apply: '({ touched: [] })', revert: '({ restored: 0, gameOwned: [] })',
      control: { quantity: 'q', observe: '1', expect: { kind: 'equals', value: 1, tol: 0 } },
    }], { ...RUN, ...sliceProbeOptions(combat, vis) });
    expect(records.every((r) => (r.probe as { engaged: number }).engaged === 2 && r.extra === 'visible')).toBe(true);
    expect(hiddenSliceRefusal('headed', records), 'the visibility read survives next to the combat probe').toBeNull();
  });
});
