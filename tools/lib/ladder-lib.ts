/**
 * The reality ladder's parts (the CLI is tools/perf-ladder.ts): the target, the launch arms and their balanced order, the cumulative rungs as ablation rows with node-side hooks,
 * the per-launch statistics and the cross-launch comparison, and the report. Every median, CI and floor comes from tools/lib/perf-stats.ts through perf-ablate-lib.ts.
 *
 * What the ladder answers: the lab (headless, canvas 1568x775 emulated, DPR 1, no UI panels) can show 60 fps where a player's windowed browser shows 35. Each rung moves ONE
 * condition of the lab toward the player's browser, cumulatively against the same base slices of the same launch:
 *
 *     base  ->  + canvas (the target's width x height)  ->  + DPR (the target's device pixel ratio)  ->  + panels (the named panel keys open)
 *
 * so a step's cost is the difference of neighbouring rungs. Rungs are ablation rows (ablations.ts) whose state lives in the browser rather than the page: `Ablation.node` hooks set and
 * restore the window or the CDP emulation, and the control is a condition (`equals`) the page must report after the settle (the drawing buffer reached the target), or the row is refused.
 *
 * Launch arms (a browser restart each, tools/lib/browser-ctl.ts): A headless at DPR 1, B headed at DPR 1, C headed at the target's device scale factor. Their order is balanced
 * (A B C C B A A B C for three launches per arm) so a drifting machine does not favour one arm; each launch's base slices give one value per metric, and arms are compared across launches.
 */
import { compareArms, diffOfMedians, median, pooledArmSpread, verdict, type NoiseFloor, type Verdict } from './perf-stats.ts';
import { gpuSummary, type RecordedFrame } from './perf-frame-recorder.ts';
import { SLOW_FRAME_FACTOR, floorOf, metricSeries, sliceFrameRate, usableIntervals, type SliceRecord } from './perf-ablate-lib.ts';
import type { Ablation, NodeHooks } from './ablations.ts';
import type { LaunchMode, LaunchSpec, BrowserCap } from './browser-ctl.ts';
import type { PerfPage } from './perf-scenario.ts';

export const LADDER_SCHEMA = 1;

// ---------------------------------------------------------------------------------------------------------------------
// Target

export interface Target { width: number; height: number; dpr: number }

/** `1890x1060@1.5` -> { width, height, dpr }. Throws a one-line message on anything else (there is no default target: the owner's real one is not known). */
export function parseTarget(text: string): Target {
  const m = /^(\d{3,5})x(\d{3,5})@(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!m) throw new Error(`--target must look like 1890x1060@1.5 (width x height @ device pixel ratio), got '${text}'`);
  const t = { width: Number(m[1]), height: Number(m[2]), dpr: Number(m[3]) };
  if (!(t.dpr >= 0.5 && t.dpr <= 4)) throw new Error(`--target's device pixel ratio must be within 0.5..4, got ${t.dpr}`);
  return t;
}

export const targetText = (t: Target): string => `${t.width}x${t.height}@${t.dpr}`;

// ---------------------------------------------------------------------------------------------------------------------
// Arms and the launch plan

export type ArmId = 'headless' | 'headed' | 'headed-dsf';
export const ARM_IDS: readonly ArmId[] = ['headless', 'headed', 'headed-dsf'];

export interface ArmDef {
  id: ArmId;
  /** The arm letter the report uses (A B C). */
  letter: 'A' | 'B' | 'C';
  /** What a restart is asked for. */
  launch: LaunchSpec;
  /** The window.devicePixelRatio a launch of this arm must report before any rung (headless: the lab's own 1; headed: 1 for B, the target's for C). */
  wantDpr: number;
}

const LETTER: Record<ArmId, ArmDef['letter']> = { headless: 'A', headed: 'B', 'headed-dsf': 'C' };

/**
 * The three arms. B asks for an explicit DSF of 1 only when the machine can set one; without the `dsf` capability it asks for a plain headed launch and the tool checks the DPR it
 * got (a headed browser on a scaled desktop reports 1.25, and that arm is then refused, not renamed).
 */
export function armDefs(target: Target, caps: ReadonlySet<BrowserCap>): Record<ArmId, ArmDef> {
  return {
    headless: { id: 'headless', letter: 'A', launch: { mode: 'headless', dsf: null }, wantDpr: 1 },
    headed: { id: 'headed', letter: 'B', launch: { mode: 'headed', dsf: caps.has('dsf') ? 1 : null }, wantDpr: 1 },
    'headed-dsf': { id: 'headed-dsf', letter: 'C', launch: { mode: 'headed', dsf: target.dpr }, wantDpr: target.dpr },
  };
}

export function parseArms(text: string): ArmId[] {
  const out: ArmId[] = [];
  for (const w of text.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!(ARM_IDS as readonly string[]).includes(w)) throw new Error(`--arms names '${w}', which is not one of ${ARM_IDS.join(', ')}`);
    if (out.includes(w as ArmId)) throw new Error(`--arms names '${w}' twice`);
    out.push(w as ArmId);
  }
  if (out.length === 0) throw new Error('--arms named no arm');
  return out;
}

export interface PlannedLaunch { index: number; arm: ArmId; /** 0-based launch number within its arm. */ seq: number }

/**
 * Balanced launch order: block 1 runs the arms in order, block 2 in reverse, block 3 in order again (A B C | C B A | A B C), `perArm` blocks, so each arm's launches are spread over the run
 * and a drift in the machine (thermals, another process) is shared between arms instead of landing on one.
 */
export function planLaunches(arms: readonly ArmId[], perArm: number): PlannedLaunch[] {
  if (!Number.isInteger(perArm) || perArm < 1) throw new Error(`launches per arm must be a positive integer, got ${perArm}`);
  const out: PlannedLaunch[] = [];
  for (let b = 0; b < perArm; b++) for (const arm of b % 2 === 0 ? arms : [...arms].reverse()) out.push({ index: out.length, arm, seq: b });
  return out;
}

/** What a launch actually is, read from the browser: headless or headed, and its device pixel ratio. */
export interface ObservedLaunch { mode: LaunchMode; dpr: number }

/** Which arm (if any) an already-running browser IS, for a run without browser control: only the current launch exists. */
export function armOfObserved(o: ObservedLaunch, arms: Record<ArmId, ArmDef>): ArmId | null {
  for (const id of ARM_IDS) { const a = arms[id]; if (a.launch.mode === o.mode && Math.abs(a.wantDpr - o.dpr) < 1e-6) return id; }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rungs

/** What the rungs need of the browser. A fake in the tests; tools/perf-ladder.ts wires Playwright and CDP to it. */
export interface LadderBrowser {
  mode: LaunchMode;
  /** A CDP command on the game page's session (Emulation.*, Browser.getWindowForTarget / setWindowBounds). */
  cdp(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** A key press on the page (the retail panel keys). */
  press(key: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

/** The base state every rung is reverted to, read once at the start of the launch before any rung. */
export interface BaseState {
  innerWidth: number;
  innerHeight: number;
  dpr: number;
  /** The renderer's own pixel ratio (three's getPixelRatio). */
  ratio: number;
  /** Headed only: the window's bounds to put back. */
  bounds?: { left?: number; top?: number; width: number; height: number; windowState?: string };
}

export type StepId = 'canvas' | 'dpr' | 'panels';

export interface RungStep {
  id: StepId;
  /** The page task pair (JS source). */
  page: { apply: string; revert: string };
  node: NodeHooks;
  /** Settle wait this step needs, ms. */
  settleMs: number;
}

export const RUNG_SETTLE_MS = 1500;
export const PANEL_SETTLE_MS = 1800;

/** One read of the state a rung sets, as JSON: the window, the pixel ratio, the drawing buffer, visibility, and whether the panels window is up. */
export const READ_STATE_JS = `(() => {
  const ac = window.__ac; const r = ac && ac.sceneManager && ac.sceneManager.renderer; const gl = r && r.getContext ? r.getContext() : null; const c = r && r.domElement;
  const pw = document.querySelector('[data-panels-window-frame]'); const pe = pw && pw.parentElement;
  let panels = false;
  if (pe) { const b = pe.getBoundingClientRect(); const cs = getComputedStyle(pe); panels = b.width > 0 && b.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; }
  return { innerWidth: window.innerWidth, innerHeight: window.innerHeight, outerWidth: window.outerWidth, outerHeight: window.outerHeight, dpr: window.devicePixelRatio,
    ratio: r && r.getPixelRatio ? r.getPixelRatio() : null, buffer: gl ? [gl.drawingBufferWidth, gl.drawingBufferHeight] : null,
    canvasClient: c ? [c.clientWidth, c.clientHeight] : null, visibility: document.visibilityState, panelsOpen: panels,
    panelElements: document.querySelectorAll('[data-panel]').length, dynamicResolution: !!(ac && ac.sceneManager && ac.sceneManager.dynamicResolution) };
})()`;

export interface PageState {
  innerWidth: number; innerHeight: number; outerWidth: number; outerHeight: number; dpr: number; ratio: number | null;
  buffer: [number, number] | null; canvasClient: [number, number] | null; visibility: string; panelsOpen: boolean; panelElements: number; dynamicResolution: boolean;
}

export const readState = async (page: PerfPage): Promise<PageState> => (await page.evaluate(READ_STATE_JS)) as PageState;

/** The page task that pins the world buffer to the CURRENT window.devicePixelRatio (the renderer reads DPR once at start-up, SceneManager.initRenderer, and only follows it under dynamic resolution; tools/gfx-ab.ts pinScaleJs does the same). */
export const PIN_RATIO_JS = `(() => {
  const sm = window.__ac.sceneManager; const r = sm.renderer; const c = r.domElement;
  if (sm.dynamicResolution) return { ok: false, why: 'dynamic resolution is active (the page was loaded with renderAdapt on): it would override the pin', touched: [] };
  if (window.__ladderRatio0 === undefined) window.__ladderRatio0 = r.getPixelRatio();
  r.setPixelRatio(window.devicePixelRatio);
  sm.resize(c.clientWidth, c.clientHeight);
  return { ok: true, ratio: r.getPixelRatio(), buffer: [r.getContext().drawingBufferWidth, r.getContext().drawingBufferHeight], touched: [] };
})()`;

export const UNPIN_RATIO_JS = `(() => {
  const sm = window.__ac.sceneManager; const r = sm.renderer; const c = r.domElement;
  if (window.__ladderRatio0 === undefined) return { restored: 0, gameOwned: [] };
  const was = window.__ladderRatio0; delete window.__ladderRatio0;
  r.setPixelRatio(was); sm.resize(c.clientWidth, c.clientHeight);
  return { restored: 1, gameOwned: [], ratio: r.getPixelRatio() };
})()`;

const NO_PAGE_APPLY = '({ touched: [] })';
const NO_PAGE_REVERT = '({ restored: 0, gameOwned: [] })';

export interface StepContext {
  browser: LadderBrowser;
  target: Target;
  base: BaseState;
  /** The retail panel keys the panels step presses (empty = no panels step). */
  panelKeys: readonly string[];
}

/** The window or emulation size, headless: one CDP override (what the lab's own viewport is). */
async function setEmulation(b: LadderBrowser, width: number, height: number, dsf: number): Promise<void> {
  await b.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dsf, mobile: false });
}

/** Headed: size the WINDOW so the viewport is width x height (outer bounds are the viewport plus the browser chrome, measured), and clear any emulation. */
async function setWindowViewport(b: LadderBrowser, page: PerfPage, width: number, height: number): Promise<unknown> {
  await b.cdp('Emulation.clearDeviceMetricsOverride');
  const win = (await b.cdp('Browser.getWindowForTarget')) as { windowId: number; bounds: { width?: number; height?: number } };
  await b.cdp('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
  let st = await readState(page);
  const attempts: Array<{ inner: [number, number]; asked: [number, number] }> = [];
  let askW = width + (st.outerWidth - st.innerWidth), askH = height + (st.outerHeight - st.innerHeight);
  for (let i = 0; i < 3; i++) {
    await b.cdp('Browser.setWindowBounds', { windowId: win.windowId, bounds: { width: askW, height: askH } });
    await b.wait(400);
    st = await readState(page);
    attempts.push({ inner: [st.innerWidth, st.innerHeight], asked: [askW, askH] });
    if (st.innerWidth === width && st.innerHeight === height) break;
    askW += width - st.innerWidth; askH += height - st.innerHeight; // the chrome is not constant (a DPI-scaled window): correct by what is still missing
  }
  return { windowId: win.windowId, attempts };
}

/**
 * The three steps, in ladder order. Each step's node hooks and page tasks are idempotent and tolerant of a revert after a half-finished apply. A step that does not apply to this arm is NOT
 * returned: the caller records it as not applicable with the reason (`stepsNotApplicable`).
 */
export function buildSteps(ctx: StepContext): RungStep[] {
  const { browser, target, base } = ctx;
  const steps: RungStep[] = [];
  steps.push({
    id: 'canvas', settleMs: RUNG_SETTLE_MS,
    page: { apply: NO_PAGE_APPLY, revert: NO_PAGE_REVERT },
    node: browser.mode === 'headless'
      ? {
        apply: async () => { await setEmulation(browser, target.width, target.height, base.dpr); return { how: 'Emulation.setDeviceMetricsOverride', size: [target.width, target.height], dsf: base.dpr }; },
        revert: async () => { await setEmulation(browser, base.innerWidth, base.innerHeight, base.dpr); return { how: 'Emulation.setDeviceMetricsOverride', size: [base.innerWidth, base.innerHeight], dsf: base.dpr }; },
      }
      : {
        apply: async (page) => ({ how: 'Browser.setWindowBounds', ...(await setWindowViewport(browser, page, target.width, target.height) as object) }),
        revert: async (page) => {
          await browser.cdp('Emulation.clearDeviceMetricsOverride');
          const win = (await browser.cdp('Browser.getWindowForTarget')) as { windowId: number };
          const b = base.bounds;
          if (b) { await browser.cdp('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } }); await browser.cdp('Browser.setWindowBounds', { windowId: win.windowId, bounds: { width: b.width, height: b.height, ...(b.left !== undefined ? { left: b.left } : {}), ...(b.top !== undefined ? { top: b.top } : {}) } }); }
          await browser.wait(400);
          return { how: 'Browser.setWindowBounds', restoredTo: b ?? null, inner: (({ innerWidth, innerHeight }) => [innerWidth, innerHeight])(await readState(page)) };
        },
      },
  });
  // The DPR step exists only where the tool sets the ratio itself: headless (an emulated deviceScaleFactor). A headed window's ratio is the launch's, which is arm C.
  if (browser.mode === 'headless') {
    steps.push({
      id: 'dpr', settleMs: RUNG_SETTLE_MS,
      page: { apply: PIN_RATIO_JS, revert: UNPIN_RATIO_JS },
      node: {
        apply: async () => { await setEmulation(browser, target.width, target.height, target.dpr); await browser.wait(300); return { how: 'Emulation.setDeviceMetricsOverride', size: [target.width, target.height], dsf: target.dpr }; },
        revert: async () => { await setEmulation(browser, target.width, target.height, base.dpr); return { how: 'Emulation.setDeviceMetricsOverride', size: [target.width, target.height], dsf: base.dpr }; },
      },
    });
  }
  if (ctx.panelKeys.length > 0) {
    const keys = [...ctx.panelKeys];
    steps.push({
      id: 'panels', settleMs: PANEL_SETTLE_MS,
      page: { apply: NO_PAGE_APPLY, revert: NO_PAGE_REVERT },
      node: {
        apply: async (page) => {
          const before = await readState(page);
          if (before.panelsOpen) return { pressed: [], alreadyOpen: true };
          for (const k of keys) { await browser.press(k); await browser.wait(600); }
          return { pressed: keys, alreadyOpen: false };
        },
        revert: async (page) => {
          const before = await readState(page);
          if (!before.panelsOpen) return { pressed: [], alreadyClosed: true };
          for (const k of [...keys].reverse()) { await browser.press(k); await browser.wait(250); }
          return { pressed: [...keys].reverse(), alreadyClosed: false };
        },
      },
    });
  }
  return steps;
}

/** Why a step is absent from an arm, for the report (never a silent skip). */
export function stepsNotApplicable(mode: LaunchMode, panelKeys: readonly string[]): Array<{ step: StepId; reason: string }> {
  const out: Array<{ step: StepId; reason: string }> = [];
  if (mode === 'headed') out.push({ step: 'dpr', reason: 'a headed window takes its pixel ratio from the launch (the headed-dsf arm), so the tool does not emulate one' });
  if (panelKeys.length === 0) out.push({ step: 'panels', reason: 'no --panels keys were given' });
  return out;
}

/** The drawing-buffer condition code a row's control observes and expects: width * 1e5 + height, plus 1e10 while the row wants the panels window up and it is not. */
export const BUFFER_CODE_BASE = 100000;
export const PANELS_MISSING_CODE = 1e10;
export const bufferCode = (w: number, h: number): number => w * BUFFER_CODE_BASE + h;

export function describeCode(code: number): string {
  const missing = code >= PANELS_MISSING_CODE;
  const c = missing ? code - PANELS_MISSING_CODE : code;
  return `drawing buffer ${Math.floor(c / BUFFER_CODE_BASE)}x${c % BUFFER_CODE_BASE}${missing ? ', panels window NOT up' : ''}`;
}

/** The page expression a rung's control evaluates: the drawing-buffer code, plus the missing-panels marker when `wantPanels`. */
export function controlObserveJs(wantPanels: boolean): string {
  return `(() => {
    const r = window.__ac.sceneManager.renderer; const gl = r.getContext();
    const pw = document.querySelector('[data-panels-window-frame]'); const pe = pw && pw.parentElement; let up = false;
    if (pe) { const b = pe.getBoundingClientRect(); const cs = getComputedStyle(pe); up = b.width > 0 && b.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; }
    return gl.drawingBufferWidth * ${BUFFER_CODE_BASE} + gl.drawingBufferHeight + (${wantPanels ? 'true' : 'false'} && !up ? ${PANELS_MISSING_CODE} : 0);
  })()`;
}

/** The names of the cumulative rows, one per step: `canvas`, `canvas+dpr`, `canvas+dpr+panels`. */
export const rungName = (steps: readonly RungStep[], upTo: number): string => steps.slice(0, upTo + 1).map((s) => s.id).join('+');

/**
 * The ablation rows of one launch: row k applies steps 0..k in order and reverts them in reverse order, so every rung is measured against the same base slices. Its control is that the
 * drawing buffer reached the target size times the pixel ratio the row sets (and, when the row includes panels, that the panels window is up); its revert is verified against `base`
 * (window size, pixel ratio, drawing buffer) and a difference refuses the row, as an unrestored scene does.
 */
export function buildRungRows(steps: readonly RungStep[], target: Target, base: BaseState, baseBuffer: [number, number]): Ablation[] {
  const rows: Ablation[] = [];
  for (let k = 0; k < steps.length; k++) {
    const mine = steps.slice(0, k + 1);
    const setsDpr = mine.some((s) => s.id === 'dpr');
    const wantPanels = mine.some((s) => s.id === 'panels');
    const ratio = setsDpr ? target.dpr : base.ratio;
    const expected = bufferCode(Math.floor(target.width * ratio), Math.floor(target.height * ratio));
    const name = rungName(steps, k);
    const combine = (tasks: string[]): string => `(() => [${tasks.map((t) => `(${t})`).join(', ')}])()`;
    const node: NodeHooks = {
      apply: async (page) => {
        const infos: unknown[] = [];
        for (const s of mine) infos.push({ step: s.id, ...(await s.node.apply(page) as object) });
        return { steps: infos };
      },
      revert: async (page) => {
        const infos: unknown[] = []; const errors: string[] = [];
        for (const s of [...mine].reverse()) {
          try { infos.push({ step: s.id, ...(await s.node.revert(page) as object) }); } catch (e) { errors.push(`${s.id}: ${(e as Error).message}`); }
        }
        const st = await readState(page);
        const mismatched = [...errors.map((e) => `revert threw ${e}`)];
        if (st.innerWidth !== base.innerWidth || st.innerHeight !== base.innerHeight) mismatched.push(`viewport ${st.innerWidth}x${st.innerHeight} after revert, base was ${base.innerWidth}x${base.innerHeight}`);
        if (Math.abs(st.dpr - base.dpr) > 1e-6) mismatched.push(`devicePixelRatio ${st.dpr} after revert, base was ${base.dpr}`);
        if (st.ratio !== null && Math.abs(st.ratio - base.ratio) > 1e-6) mismatched.push(`renderer pixel ratio ${st.ratio} after revert, base was ${base.ratio}`);
        if (st.buffer && (st.buffer[0] !== baseBuffer[0] || st.buffer[1] !== baseBuffer[1])) mismatched.push(`drawing buffer ${st.buffer[0]}x${st.buffer[1]} after revert, base was ${baseBuffer[0]}x${baseBuffer[1]}`);
        if (mine.some((s) => s.id === 'panels') && st.panelsOpen) mismatched.push('the panels window is still up after revert');
        return { steps: infos, mismatched, after: st };
      },
      settled: async (page) => readState(page),
    };
    rows.push({
      name,
      describe: `the lab moved to ${mine.map((s) => ({ canvas: `canvas ${target.width}x${target.height}`, dpr: `DPR ${target.dpr}`, panels: 'panels open' }[s.id])).join(', then ')} (cumulative; the cost of this rung alone is its difference from the rung before)`,
      apply: combine(mine.map((s) => s.page.apply)),
      revert: combine([...mine].reverse().map((s) => s.page.revert)),
      control: { quantity: `drawing buffer width*${BUFFER_CODE_BASE}+height${wantPanels ? ' (+1e10 while the panels window is down)' : ''}`, observe: controlObserveJs(wantPanels), expect: { kind: 'equals', value: expected, tol: 0 } },
      node,
      settleMs: Math.max(...mine.map((s) => s.settleMs)),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-launch statistics

/** What the player sees and what the machine paid, for one set of slices: each field the median over the slices of that slice's value; null = unavailable (never 0). */
export interface RungStats {
  fps: number | null;
  slowPct: number | null;
  workMs: number;
  gpuMs: number | null;
  /** rAF interval percentiles, ms: the medians over slices of each slice's p50 / p95. */
  frameP50Ms: number | null;
  frameP95Ms: number | null;
  slices: number;
}

export const STAT_KEYS = ['fps', 'slowPct', 'workMs', 'gpuMs', 'frameP50Ms', 'frameP95Ms'] as const;
export type StatKey = (typeof STAT_KEYS)[number];
/** Which direction is better, for the report's wording. */
export const HIGHER_IS_BETTER: Record<StatKey, boolean> = { fps: true, slowPct: false, workMs: false, gpuMs: false, frameP50Ms: false, frameP95Ms: false };

function quantile(sorted: readonly number[], q: number): number {
  const i = (sorted.length - 1) * q; const lo = Math.floor(i); const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** One slice's scalar for each stat, as perf-stats' unit-of-replication shape (a 1-element array; `workMs` keeps the slice's frames so its session median is the slice median). Null when the slice cannot say. */
export function sliceScalars(frames: readonly RecordedFrame[], slowMs: number): Record<StatKey, number[] | null> {
  const fr = sliceFrameRate(frames, slowMs);
  const iv = usableIntervals(frames).sort((a, b) => a - b);
  const gpu = gpuSummary(frames).ms;
  return {
    fps: fr ? [fr.fps] : null, slowPct: fr ? [fr.slowPct] : null,
    workMs: metricSeries(frames, 'work'),
    gpuMs: gpu === null ? null : [gpu],
    frameP50Ms: iv.length ? [quantile(iv, 0.5)] : null, frameP95Ms: iv.length ? [quantile(iv, 0.95)] : null,
  };
}

/** The per-slice series of one stat over a set of slices; null when any slice has no value for it (a stat is never computed over a partial set). */
export function seriesOf(records: readonly SliceRecord[], key: StatKey, slowMs: number): number[][] | null {
  const out: number[][] = [];
  for (const r of records) { const v = sliceScalars(r.frames, slowMs)[key]; if (!v) return null; out.push(v); }
  return out;
}

const medOfSlices = (s: number[][] | null): number | null => (s ? median(s.map((x) => median(x))) : null);

export function statsOf(records: readonly SliceRecord[], slowMs: number): RungStats {
  const g = (k: StatKey): number | null => medOfSlices(seriesOf(records, k, slowMs));
  return { fps: g('fps'), slowPct: g('slowPct'), workMs: g('workMs') as number, gpuMs: g('gpuMs'), frameP50Ms: g('frameP50Ms'), frameP95Ms: g('frameP95Ms'), slices: records.length };
}

export interface StatDelta { delta: number; ci95: [number, number]; floor: number; verdict: Verdict; lowPower: boolean }

/** Per stat, the difference `cand - base` with its bootstrap CI over slices and the base/base floor (compareArms); null for a stat either arm cannot report. */
export type DeltaSet = Record<StatKey, StatDelta | null>;

export interface RungResult {
  name: string;
  /** The steps this cumulative rung includes, in order. */
  steps: StepId[];
  refused: boolean;
  reason?: string;
  /** The rung's own slices. Absent when refused. */
  stats?: RungStats;
  /** Against the base slice before each of its slices (the pairing perf-ablate uses). */
  vsBase?: DeltaSet;
  /** Against the previous measured rung (the base for the first): this step's own cost. */
  vsPrevious?: DeltaSet;
  /** The name of the rung `vsPrevious` is against ('base' or a rung name). */
  previous?: string;
  /** What the node hooks and the control saw in this rung's first slice. */
  evidence?: unknown;
}

export interface LadderAnalysis {
  refreshMs: number;
  slowThresholdMs: number;
  base: RungStats;
  rungs: RungResult[];
}

/**
 * The ladder of one launch from its recorded slices. `refused` is what perf-ablate-lib's analyze said about each row (a failed control or an unrestored window refuses it); a refused rung carries
 * its reason and no numbers. Pure: the slow-frame threshold is `refreshMs` (read on a blank page before the world loaded) times SLOW_FRAME_FACTOR.
 */
export function analyzeLadder(
  records: readonly SliceRecord[], rows: readonly Ablation[], refused: Readonly<Record<string, { reason?: string }>>, opts: { cycles: number; refreshMs: number; seed: number },
): LadderAnalysis {
  const slowMs = opts.refreshMs * SLOW_FRAME_FACTOR;
  const allBase = records.filter((r) => r.step.kind === 'base');
  const base = statsOf(allBase, slowMs);
  const floors = new Map<StatKey, NoiseFloor | null>();
  for (const [i, k] of STAT_KEYS.entries()) {
    const s = seriesOf(allBase, k, slowMs);
    let f: NoiseFloor | null = null;
    if (s) { try { f = floorOf(s, opts.cycles, opts.seed + i * 1009); } catch { f = null; } }
    floors.set(k, f);
  }
  const prevOf = new Map<SliceRecord, SliceRecord>();
  for (let i = 1; i < records.length; i++) prevOf.set(records[i], records[i - 1]);
  const delta = (baseRecs: readonly SliceRecord[], candRecs: readonly SliceRecord[], salt: number): DeltaSet => {
    const out = {} as DeltaSet;
    for (const [i, k] of STAT_KEYS.entries()) {
      const b = seriesOf(baseRecs, k, slowMs), c = seriesOf(candRecs, k, slowMs), fl = floors.get(k) ?? null;
      if (!b || !c || !fl) { out[k] = null; continue; }
      const r = compareArms(b, c, fl, { seed: opts.seed + 70_000 + salt * 100 + i });
      out[k] = { delta: r.deltaMs, ci95: r.ci95, floor: r.noiseFloorMs, verdict: r.verdict, lowPower: r.lowPower };
    }
    return out;
  };
  const rungs: RungResult[] = [];
  let previous: { name: string; recs: readonly SliceRecord[] } = { name: 'base', recs: allBase };
  for (const [idx, row] of rows.entries()) {
    const steps = row.name.split('+') as StepId[];
    const mine = records.filter((r) => r.step.ablation === row.name);
    const refusal = refused[row.name];
    if (refusal) { rungs.push({ name: row.name, steps, refused: true, reason: refusal.reason ?? 'refused' }); continue; }
    const paired = mine.map((r) => prevOf.get(r) as SliceRecord);
    rungs.push({
      name: row.name, steps, refused: false, stats: statsOf(mine, slowMs),
      vsBase: delta(paired, mine, idx + 1),
      vsPrevious: delta(previous.name === 'base' ? paired : previous.recs, mine, idx + 11),
      previous: previous.name,
      evidence: mine[0]?.nodeInfo ?? null,
    });
    previous = { name: row.name, recs: mine };
  }
  return { refreshMs: opts.refreshMs, slowThresholdMs: slowMs, base, rungs };
}

// ---------------------------------------------------------------------------------------------------------------------
// Refresh measurement

/** The page task that measures requestAnimationFrame intervals on a blank page for `ms` and answers them (ms, first interval dropped). */
export const refreshProbeJs = (ms: number): string => `new Promise((resolve) => {
  const ts = []; const t0 = performance.now();
  const tick = (t) => { ts.push(t); if (performance.now() - t0 < ${ms}) requestAnimationFrame(tick); else resolve({ intervals: ts.slice(1).map((x, i) => x - ts[i]), visibility: document.visibilityState }); };
  requestAnimationFrame(tick);
})`;

/**
 * The display's refresh interval from blank-page rAF intervals: the median (a blank page has no slow frames of its own to pull it up). Null when fewer than 20 usable intervals came back
 * (a throttled or hidden page), so the caller refuses the launch instead of inventing a refresh.
 */
export function refreshFromIntervals(intervals: readonly number[]): number | null {
  const v = intervals.filter((x) => Number.isFinite(x) && x > 0);
  return v.length >= 20 ? median(v) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Cross-launch comparison

export interface LaunchResult {
  index: number;
  arm: ArmId;
  seq: number;
  status: 'ok' | 'refused' | 'failed';
  reason?: string;
  /** What the manager answered for the restart (absent without browser control). */
  restart?: { pid: number; renderer: string; flags: string[] } | null;
  observed?: ObservedLaunch;
  analysis?: LadderAnalysis;
  /** Exit code of the measurement for a failed launch. */
  exitCode?: number;
}

export interface ArmSummary {
  arm: ArmId;
  launches: number;
  /** Per stat, the base value of each ok launch (one value per launch: its base slices' median) and the median over launches. */
  base: Record<StatKey, { values: number[]; median: number | null }>;
  /** Per rung name: the per-launch stats of the launches where that rung ran, and the median over launches. */
  rungs: Record<string, Record<StatKey, { values: number[]; median: number | null }>>;
  /** The within-arm spread of launch base values (pooled over arms is in `crossArm`): null with fewer than 2 launches. */
  spread: Record<StatKey, number | null>;
}

const pick = (s: RungStats, k: StatKey): number | null => s[k];

function emptyStatMap(): Record<StatKey, { values: number[]; median: number | null }> {
  return Object.fromEntries(STAT_KEYS.map((k) => [k, { values: [] as number[], median: null as number | null }])) as Record<StatKey, { values: number[]; median: number | null }>;
}

export function summarizeArm(arm: ArmId, launches: readonly LaunchResult[]): ArmSummary {
  const ok = launches.filter((l) => l.arm === arm && l.status === 'ok' && l.analysis);
  const base = emptyStatMap();
  const rungs: ArmSummary['rungs'] = {};
  for (const l of ok) {
    for (const k of STAT_KEYS) { const v = pick((l.analysis as LadderAnalysis).base, k); if (v !== null) base[k].values.push(v); }
    for (const r of (l.analysis as LadderAnalysis).rungs) {
      if (r.refused || !r.stats) continue;
      const m = (rungs[r.name] ??= emptyStatMap());
      for (const k of STAT_KEYS) { const v = pick(r.stats, k); if (v !== null) m[k].values.push(v); }
    }
  }
  const fin = (m: Record<StatKey, { values: number[]; median: number | null }>): void => { for (const k of STAT_KEYS) m[k].median = m[k].values.length ? median(m[k].values) : null; };
  fin(base); for (const m of Object.values(rungs)) fin(m);
  const spread = {} as Record<StatKey, number | null>;
  for (const k of STAT_KEYS) spread[k] = base[k].values.length >= 2 ? pooledArmSpread([base[k].values.map((v) => [v])]) : null;
  return { arm, launches: ok.length, base, rungs, spread };
}

export interface ArmComparison {
  a: ArmId; b: ArmId; stat: StatKey; /** 'base' or a rung name. */ at: string;
  aValues: number[]; bValues: number[];
  /** b minus a, of the medians over launches. */
  delta: number;
  /** Bootstrap CI over launches; null with fewer than 3 launches in an arm (perf-stats refuses below MIN_SESSIONS_PER_ARM). */
  ci95: [number, number] | null;
  /** Pooled within-arm spread of the launch values (the noise scale of this run); null with a single launch in an arm. */
  spread: number | null;
  /** 'differs' = the CI excludes 0 and |delta| exceeds the spread; 'not-distinguishable' otherwise; 'no-ci' when there are too few launches for a CI (medians only). */
  verdict: 'differs' | 'not-distinguishable' | 'no-ci';
  lowPower: boolean;
}

/**
 * Compare two arms on one stat across launches: each launch is one session (its base slices' median), so the unit of replication is the launch (perf-stats' rule). The floor is the pooled
 * within-arm spread of those launch values, not an A/A floor: there are no A/A launch pairs inside one arm at 3 launches, so the run's own spread says how much launches differ by themselves.
 * Fewer than 3 launches in an arm gives the medians and the spread only (`no-ci`), and the report says so.
 */
export function compareLaunchArms(a: ArmId, b: ArmId, stat: StatKey, at: string, aValues: readonly number[], bValues: readonly number[], seed: number): ArmComparison {
  const A = aValues.map((v) => [v]), B = bValues.map((v) => [v]);
  const delta = median(bValues) - median(aValues);
  const spread = aValues.length >= 2 && bValues.length >= 2 ? pooledArmSpread([A, B]) : null;
  if (aValues.length < 3 || bValues.length < 3) {
    return { a, b, stat, at, aValues: [...aValues], bValues: [...bValues], delta, ci95: null, spread, verdict: 'no-ci', lowPower: true };
  }
  const d = diffOfMedians(A, B, { seed });
  const v = verdict({ deltaMs: d.deltaMs, ci95: d.ci95, noiseFloorMs: spread ?? 0 });
  return { a, b, stat, at, aValues: [...aValues], bValues: [...bValues], delta: d.deltaMs, ci95: d.ci95, spread, verdict: v === 'neutral' ? 'not-distinguishable' : 'differs', lowPower: d.lowPower };
}

/** Every arm pair on every stat at the base, and at each rung present in both. */
export function compareAllArms(summaries: readonly ArmSummary[], seed: number): ArmComparison[] {
  const out: ArmComparison[] = [];
  for (let i = 0; i < summaries.length; i++) {
    for (let j = i + 1; j < summaries.length; j++) {
      const A = summaries[i], B = summaries[j];
      for (const k of STAT_KEYS) {
        if (A.base[k].values.length && B.base[k].values.length) out.push(compareLaunchArms(A.arm, B.arm, k, 'base', A.base[k].values, B.base[k].values, seed + out.length));
        for (const name of Object.keys(A.rungs)) {
          const x = A.rungs[name]?.[k], y = B.rungs[name]?.[k];
          if (x?.values.length && y?.values.length) out.push(compareLaunchArms(A.arm, B.arm, k, name, x.values, y.values, seed + out.length));
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The result and its report

export interface Refusal { scope: 'arm' | 'launch' | 'rung' | 'step'; arm: ArmId; launch?: number; rung?: string; reason: string }

export interface LadderResult {
  schema: typeof LADDER_SCHEMA;
  kind: 'ladder';
  label: string;
  scenario: string;
  at: string;
  target: Target;
  panels: string[];
  options: { arms: ArmId[]; perArm: number; slices: number; sliceMs: number; settleMs: number; seed: number };
  /** True when fewer than 3 launches ran per arm: arm comparisons carry no CI. Stated in the report. */
  spreadsOnly: boolean;
  browserControl: { available: boolean; caps: string[] };
  launches: LaunchResult[];
  arms: ArmSummary[];
  comparisons: ArmComparison[];
  refusals: Refusal[];
  notes: string[];
}

const fx = (x: number | null, d = 1): string => (x === null ? 'n/a' : x.toFixed(d));
const sgn = (x: number, d = 1): string => `${x >= 0 ? '+' : ''}${x.toFixed(d)}`;

function deltaCell(d: StatDelta | null | undefined, digits = 1): string {
  if (!d) return 'n/a';
  const sig = (d.verdict === 'improved' || d.verdict === 'regressed') ? '*' : '';
  return `${sgn(d.delta, digits)} [${d.ci95[0].toFixed(digits)}, ${d.ci95[1].toFixed(digits)}]${sig}`;
}

/** The markdown report: one ladder table per ok launch, the arm summaries, the arm comparisons, and every refusal with its reason. */
export function formatLadderMd(r: LadderResult): string {
  const L: string[] = [];
  L.push(`# Reality ladder: ${r.scenario} (${r.label})`, '');
  L.push(`Target ${targetText(r.target)}${r.panels.length ? `, panels ${r.panels.join(' ')}` : ', no panels'}. Arms ${r.options.arms.join(', ')}, ${r.options.perArm} launch(es) per arm, ${r.options.slices} slices of ${r.options.sliceMs} ms per arm of each launch.`);
  if (r.spreadsOnly) L.push('', `**Fewer than 3 launches per arm: arm comparisons are medians and spreads only, with no confidence interval.** (--per-arm ${r.options.perArm}; 3 is the perf-stats minimum for a CI.)`);
  L.push('', `Browser control: ${r.browserControl.available ? `yes (caps ${r.browserControl.caps.join(', ') || 'none'})` : 'no (SIM_BROWSER_CTL unset): only the browser this job was given could run'}.`, '');
  for (const l of r.launches) {
    const head = `## Launch ${l.index + 1}: arm ${l.arm}${l.seq > 0 || r.options.perArm > 1 ? ` #${l.seq + 1}` : ''}`;
    if (l.status !== 'ok' || !l.analysis) { L.push(head, '', `${l.status.toUpperCase()}: ${l.reason ?? 'no reason recorded'}`, ''); continue; }
    const a = l.analysis;
    L.push(head, '', `Observed ${l.observed?.mode ?? '?'} at DPR ${l.observed?.dpr ?? '?'}${l.restart ? `, renderer ${l.restart.renderer}` : ''}. Refresh ${a.refreshMs.toFixed(2)} ms (blank page), slow frame > ${a.slowThresholdMs.toFixed(2)} ms.`, '');
    L.push('| rung | fps | slow % | work ms | gpu ms | frame p50 ms | frame p95 ms | step delta fps [CI] | step delta work ms [CI] | step delta gpu ms [CI] |', '|---|---|---|---|---|---|---|---|---|---|');
    L.push(`| base | ${fx(a.base.fps)} | ${fx(a.base.slowPct)} | ${fx(a.base.workMs, 2)} | ${fx(a.base.gpuMs, 2)} | ${fx(a.base.frameP50Ms)} | ${fx(a.base.frameP95Ms)} | | | |`);
    for (const g of a.rungs) {
      if (g.refused || !g.stats) { L.push(`| ${g.name} | REFUSED: ${g.reason} | | | | | | | | |`); continue; }
      const s = g.stats;
      L.push(`| ${g.name} | ${fx(s.fps)} | ${fx(s.slowPct)} | ${fx(s.workMs, 2)} | ${fx(s.gpuMs, 2)} | ${fx(s.frameP50Ms)} | ${fx(s.frameP95Ms)} | ${deltaCell(g.vsPrevious?.fps)} | ${deltaCell(g.vsPrevious?.workMs, 2)} | ${deltaCell(g.vsPrevious?.gpuMs, 2)} |`);
    }
    L.push('', '`*` = the CI excludes 0 and the delta exceeds the base/base noise floor of this launch. Each step delta is against the previous measured rung (the first against the base slices before each of its slices).', '');
  }
  L.push('## Arms', '');
  L.push('| arm | launches | base fps | base slow % | base work ms | base gpu ms | base frame p50 ms | base frame p95 ms |', '|---|---|---|---|---|---|---|---|');
  for (const s of r.arms) L.push(`| ${s.arm} | ${s.launches} | ${fx(s.base.fps.median)} | ${fx(s.base.slowPct.median)} | ${fx(s.base.workMs.median, 2)} | ${fx(s.base.gpuMs.median, 2)} | ${fx(s.base.frameP50Ms.median)} | ${fx(s.base.frameP95Ms.median)} |`);
  L.push('');
  for (const s of r.arms) {
    const names = Object.keys(s.rungs);
    if (!names.length) continue;
    L.push(`### Arm ${s.arm}: median over launches`, '', '| rung | fps | slow % | work ms | gpu ms | frame p50 ms | frame p95 ms |', '|---|---|---|---|---|---|---|');
    L.push(`| base | ${fx(s.base.fps.median)} | ${fx(s.base.slowPct.median)} | ${fx(s.base.workMs.median, 2)} | ${fx(s.base.gpuMs.median, 2)} | ${fx(s.base.frameP50Ms.median)} | ${fx(s.base.frameP95Ms.median)} |`);
    for (const n of names) { const m = s.rungs[n]; L.push(`| ${n} | ${fx(m.fps.median)} | ${fx(m.slowPct.median)} | ${fx(m.workMs.median, 2)} | ${fx(m.gpuMs.median, 2)} | ${fx(m.frameP50Ms.median)} | ${fx(m.frameP95Ms.median)} |`); }
    L.push('');
  }
  if (r.comparisons.length) {
    L.push('## Arm comparisons (across launches; ms stats compare across refresh rates, fps does not)', '', '| at | stat | arm a -> arm b | a median | b median | delta (b - a) | CI | spread | verdict |', '|---|---|---|---|---|---|---|---|---|');
    for (const c of r.comparisons) L.push(`| ${c.at} | ${c.stat} | ${c.a} -> ${c.b} | ${fx(median(c.aValues), 2)} | ${fx(median(c.bValues), 2)} | ${sgn(c.delta, 2)} | ${c.ci95 ? `[${c.ci95[0].toFixed(2)}, ${c.ci95[1].toFixed(2)}]` : 'none (fewer than 3 launches)'} | ${fx(c.spread, 2)} | ${c.verdict}${c.lowPower ? ' (low power)' : ''} |`);
    L.push('');
  }
  L.push('## Refusals', '');
  if (!r.refusals.length) L.push('None.');
  for (const f of r.refusals) L.push(`- ${f.scope} ${f.arm}${f.launch !== undefined ? ` launch ${f.launch + 1}` : ''}${f.rung ? ` rung ${f.rung}` : ''}: ${f.reason}`);
  L.push('', '## Notes', '');
  for (const n of r.notes) L.push(`- ${n}`);
  return L.join('\n') + '\n';
}

export const LADDER_NOTES = [
  'A rung is cumulative: canvas, then canvas and DPR, then canvas, DPR and panels, each against the base slices of the same launch; the cost of one condition is the delta against the previous rung.',
  'fps = 1000 / mean rAF interval and slow % = frames above 1.5 x the refresh interval read on a blank page before the world loaded (not derived from the run, so a mostly-slow rung cannot move its own threshold). fps does not compare across refresh rates: compare the frame interval percentiles in ms.',
  'work is main-thread CPU time per frame (frameStep); gpu ms is the whole-frame GPU timer query (null when the extension or its results are unavailable, never 0).',
  'A rung is refused when its control did not see the condition (the drawing buffer did not reach the target size times the pixel ratio, or the panels window is not up) or when reverting did not restore the base window and pixel ratio. A refused rung has no numbers.',
  'Arm comparisons treat each launch as one session. The floor is the pooled within-arm spread of launch values, not an A/A floor. Below 3 launches per arm there is no CI.',
  `A headed launch whose window is not visible (document.visibilityState) is refused: a hidden window's frames are throttled and say nothing about a player's.`,
  'The tool never patches or substitutes a condition it cannot set: an arm or rung the machine cannot do is refused with its reason.',
];
