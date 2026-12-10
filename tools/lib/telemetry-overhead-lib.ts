/**
 * telemetry-overhead-lib - the pure half of the telemetry overhead gate (tools/telemetry-overhead.ts, spec
 * 2026-12-09-web-client-telemetry-design.md "Overhead proof").
 *
 * The question: does the light world reporter (`telemetry: true` in the runtime config, `?diag=0`) cost frame time? The lab loads the same
 * page twice per pair, once with the reporter ON and once OFF, records requestAnimationFrame stamps in both with the SAME recorder, and compares
 * the frame-interval median and p95 between the arms.
 *
 * It is a release gate (a fail removes the stage flag), so it is built to be hard to fool:
 * - every session carries a POSITIVE CONTROL: an ON session must have sent exactly one light `first_minute`, an OFF session none. An ON arm that never
 *   sent (config not applied, wrong build) would otherwise measure OFF against OFF and pass.
 * - the NOISE BAND comes from OFF/OFF control pairs run through the same schedule: the ON-minus-OFF difference must sit inside what two identical
 *   arms differ by, as well as under the absolute limits.
 * - a noise floor of 0 (both control bands 0: everything locked to vsync) is INCONCLUSIVE, never a pass: it cannot show the gate could see a difference.
 *   The same goes for an OFF cadence sitting on a refresh multiple with a tight band (vsync-bound: sub-ms cost is invisible).
 * - the absolute limits need no noise floor: a breach is a FAIL even where the bands are 0 (a breach must never hide behind inconclusive).
 * - fewer than MIN_PAIRS pairs or MIN_CONTROLS controls is never a gate run (main turns a pass into inconclusive).
 * - `--sensitivity <ms>` runs the same procedure with a known cost added to the ON arm: the gate must FAIL it, which shows it can see that much.
 * - the measured window ends at WINDOW.endMs, inside the reporter's first minute (WorldReporter stops watching frames at FIRST_MINUTE_MS).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Exit codes: the perf lab's convention (10 = preflight skip lives in perf-preflight.ts, 64 = bad usage). */
export const EXIT_PASS = 0;
export const EXIT_FAIL = 3;
export const EXIT_INCONCLUSIVE = 4;
export const EXIT_USAGE = 64;

/** ON minus OFF may not exceed these (ms, mean over pairs), whatever the noise band. */
export const OVERHEAD_LIMITS = { medianMs: 0.2, p95Ms: 0.5 } as const;

/**
 * The measured window, in ms after the world entry. It starts after the settle (streaming and the pins have run) and ends 3 s before the reporter's
 * first minute is over: the page-side entry time is read from the "has entered the world" console line, a few ms after the reporter's own, and the
 * reporter stops watching frames at FIRST_MINUTE_MS. The test pins endMs <= FIRST_MINUTE_MS - 2000.
 */
export const WINDOW = { settleMs: 15_000, endMs: 57_000 } as const;

/** A rAF interval this long or longer is a stall (tab throttled, GC, a modal), not a frame time: dropped. */
export const GAP_MS = 5000;
/** A session needs at least this many in-window intervals (about 12 s of a 40 fps scene) or it is invalid. */
export const MIN_INTERVALS = 500;
/** A control band under this (ms) is 0: two identical vsync-locked arms differ by float noise, not by a measurement. */
export const ZERO_BAND_MS = 1e-6;
/** Slack for the `<=` comparisons so a difference equal to its limit in decimal is not failed by float noise. */
const CMP_EPS = 1e-9;
/** How long after the world entry the tool waits before it reads the stamps and the captured POSTs (the first_minute is sent at 60 s). */
export const READ_AT_MS = 65_000;

/** A gate run has at least this many pairs and control pairs; a smaller run can fail but never pass. */
export const MIN_PAIRS = 5;
export const MIN_CONTROLS = 3;
/** Common display refresh periods (ms): 240, 165, 144, 120, 100, 90, 75, 60, 50, 30 and 20 Hz. An OFF cadence within VSYNC_NEAR_MS of one is vsync-bound. */
export const REFRESH_PERIODS_MS = [4.17, 6.06, 6.94, 8.33, 10, 11.11, 13.33, 16.67, 20, 33.33, 50] as const;
/** The derived period (the OFF arm's fastest intervals) counts a median as on a multiple within this share of the period, at most VSYNC_NEAR_MS. */
export const DERIVED_NEAR_SHARE = 0.1;
/** The most multiples of the derived period tried (a median above 12 x the fastest interval is not a locked cadence). */
export const DERIVED_MAX_MULTIPLE = 12;
export const VSYNC_NEAR_MS = 1;
/** A control median band under this (ms) cannot resolve a sub-ms cost on a vsync-bound cadence. */
export const VSYNC_BAND_MS = 0.05;
/** The largest cost `--sensitivity` accepts (ms): it exists to be seen, not to wreck the machine. */
export const MAX_SENSITIVITY_MS = 20;
/** The largest `--throttle` rate accepted (a 20x slowdown); 1 means no throttling. */
export const MAX_THROTTLE = 20;

export type Arm = 'on' | 'off';
export interface ScheduleEntry { kind: 'pair' | 'control'; index: number; arm: Arm }

/**
 * The session order. Pair i is two sessions, ON then OFF for even i and OFF then ON for odd i (ABBA across pairs, so a drift in the machine
 * does not always favour one arm). A control pair is two OFF sessions. Controls are spread over the run: control c comes after
 * round(c * pairs / (controls - 1)) pairs, so with 5 pairs and 3 controls they sit at the start, after 3 pairs, and at the end.
 */
export function schedule(pairs = 5, controls = 3): ScheduleEntry[] {
  if (!Number.isInteger(pairs) || pairs < 1) throw new Error(`pairs must be a whole number >= 1 (got ${pairs})`);
  if (!Number.isInteger(controls) || controls < 0) throw new Error(`controls must be a whole number >= 0 (got ${controls})`);
  const after = (c: number): number => (controls === 1 ? 0 : Math.round((c * pairs) / (controls - 1)));
  const out: ScheduleEntry[] = [];
  const control = (c: number): void => { out.push({ kind: 'control', index: c, arm: 'off' }, { kind: 'control', index: c, arm: 'off' }); };
  let c = 0;
  for (let i = 0; i <= pairs; i++) {
    while (c < controls && after(c) === i) control(c++);
    if (i === pairs) break;
    const order: Arm[] = i % 2 === 0 ? ['on', 'off'] : ['off', 'on'];
    for (const arm of order) out.push({ kind: 'pair', index: i, arm });
  }
  return out;
}

export interface FrameStats {
  n: number; medianMs: number; p95Ms: number; meanMs: number;
  /** The 5th percentile (nearest-rank): the fastest frames, which a display-locked cadence pins to one refresh period. Absent in older data. */
  p5Ms?: number;
}

/** Nearest-rank quantile of an ascending array: the value at rank ceil(q * n). */
function nearestRank(sorted: readonly number[], q: number): number {
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

/**
 * Frame-interval statistics from rAF stamps (page `performance.now()` ms, in order). An interval is two CONSECUTIVE stamps that both lie in
 * [enterAt + settleMs, enterAt + endMs]; one that straddles an edge does not count, and one of GAP_MS or more is dropped as a stall. Quantiles are
 * nearest-rank. With no usable interval the stats are NaN, never a plausible-looking 0 (the judge reads NaN as an invalid session).
 */
export function frameStats(stamps: readonly number[], enterAt: number, w: { settleMs: number; endMs: number } = WINDOW): FrameStats {
  const lo = enterAt + w.settleMs, hi = enterAt + w.endMs;
  const dts: number[] = [];
  for (let i = 1; i < stamps.length; i++) {
    const a = stamps[i - 1], b = stamps[i];
    if (!(a >= lo && a <= hi && b >= lo && b <= hi)) continue;
    const dt = b - a;
    if (dt > 0 && dt < GAP_MS) dts.push(dt);
  }
  if (!dts.length) return { n: 0, medianMs: NaN, p95Ms: NaN, meanMs: NaN, p5Ms: NaN };
  const sorted = [...dts].sort((x, y) => x - y);
  return { n: sorted.length, medianMs: nearestRank(sorted, 0.5), p95Ms: nearestRank(sorted, 0.95), p5Ms: nearestRank(sorted, 0.05), meanMs: sorted.reduce((s, x) => s + x, 0) / sorted.length };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The session's positive control: null when the arm behaved, else the reason. `posts` are the parsed bodies the page sent to the (stubbed)
 * client-preworld endpoint.
 * ON: exactly one `first_minute`, with `entryIndex === 1` (the first world entry on the page) and a `zoomPct` KEY (the light builder's own field,
 * so a full-mode event, which lacks it, cannot satisfy this). The key may hold null. OFF: no `first_minute` at all.
 * Bodies that are not first_minute events are ignored: this is about the event the reporter exists to send.
 */
export function positiveControl(arm: Arm, posts: readonly unknown[]): string | null {
  const minutes = posts.filter((p): p is Record<string, unknown> => isObj(p) && p.outcome === 'first_minute');
  if (arm === 'off') return minutes.length === 0 ? null : `OFF: ${minutes.length} first_minute event(s) were sent with telemetry off`;
  if (minutes.length !== 1) return `ON: expected exactly 1 first_minute POST, captured ${minutes.length}`;
  const m = minutes[0];
  if (m.entryIndex !== 1) return `ON: the first_minute has entryIndex ${JSON.stringify(m.entryIndex)}, expected 1`;
  if (!('zoomPct' in m)) return 'ON: the first_minute has no zoomPct key (not a light-mode event)';
  return null;
}

/**
 * Why the pins were not in place when the window opened, or null. `pinsAtMs` is the page time (ms after the world entry) at which the pins were
 * read back as held; after `w.settleMs` part of the measured window ran with the tier still moving, which is not the scene the arms compare.
 */
export function pinsLateReason(pinsAtMs: number, w: { settleMs: number } = WINDOW): string | null {
  if (Number.isFinite(pinsAtMs) && pinsAtMs <= w.settleMs) return null;
  return `the pins were confirmed ${Number.isFinite(pinsAtMs) ? `${Math.round(pinsAtMs)} ms after the world entry` : 'at an unknown time'}, after the window opened at ${w.settleMs} ms`;
}

/** One measured session. `positive` is positiveControl's answer, `invalid` the tool's own reason a session is not a measurement (null = valid). */
export interface OverheadSession { kind: 'pair' | 'control'; index: number; arm: Arm; stats: FrameStats; positive: string | null; invalid: string | null }

export interface PairRow { index: number; onMedianMs: number; offMedianMs: number; onP95Ms: number; offP95Ms: number; dMedian: number; dP95: number }
export interface ControlRow { index: number; aMedianMs: number; bMedianMs: number; aP95Ms: number; bP95Ms: number; dMedian: number; dP95: number }
export type Verdict = 'pass' | 'fail' | 'inconclusive';
export interface OverheadJudgement {
  verdict: Verdict;
  /** Mean over pairs of (ON - OFF), ms. */
  dMedian: number; dP95: number;
  /** Largest |a - b| over the control pairs, ms. */
  bandMedian: number; bandP95: number;
  /** The OFF arm's cadence: mean over every OFF session (pairs and controls) of the median and the p95, ms. Says what the gate was measuring on. */
  offMedianMs: number; offP95Ms: number;
  /** The OFF arm's fastest-5% interval (mean over OFF sessions), when every OFF session carried one: the derived refresh period. */
  offP5Ms?: number;
  perPair: PairRow[]; perControl: ControlRow[];
  reasons: string[];
}

const label = (s: Pick<OverheadSession, 'kind' | 'index' | 'arm'>): string => `${s.kind} ${s.index} ${s.arm}`;
const f = (n: number): string => (Number.isFinite(n) ? n.toFixed(3) : String(n));
const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const maxOf = (xs: number[]): number => (xs.length ? Math.max(...xs) : NaN);

/** k when `median` is a whole multiple k (1..DERIVED_MAX_MULTIPLE) of `period` within DERIVED_NEAR_SHARE of it (at most VSYNC_NEAR_MS), else null. */
function multipleOf(median: number, period: number): number | null {
  if (!(period >= 1) || !Number.isFinite(median)) return null;
  const k = Math.round(median / period);
  if (k < 1 || k > DERIVED_MAX_MULTIPLE) return null;
  return Math.abs(median - k * period) <= Math.min(VSYNC_NEAR_MS, DERIVED_NEAR_SHARE * period) ? k : null;
}

/**
 * The verdict. dX is the mean over pairs of (ON - OFF); bandX the largest |a - b| over the OFF/OFF control pairs. Checked in this order:
 * 1. INCONCLUSIVE when any positive control failed, any session is invalid or has fewer than MIN_INTERVALS intervals or non-finite stats, a pair or
 *    control is incomplete, or there is no pair or no control: the data cannot be read.
 * 2. FAIL when dMedian > 0.2 or dP95 > 0.5 ms (the absolute limits need no noise floor, so a breach is never hidden by step 3).
 * 3. INCONCLUSIVE when the gate is blind: BOTH bands are 0 (everything locked to vsync), or the OFF median is within VSYNC_NEAR_MS of a refresh period on
 *    the list (REFRESH_PERIODS_MS), or on a multiple of the period the OFF arm's own fastest intervals show (p5), while the median band is under VSYNC_BAND_MS. One band alone at 0 is not blind: that statistic then has to show no increase.
 * 4. Otherwise PASS iff dMedian <= bandMedian and dP95 <= bandP95, else FAIL.
 * Whether the run was big enough to be a gate run (MIN_PAIRS / MIN_CONTROLS) is the caller's business: this function judges the sessions it is given.
 */
export function judgeOverhead(sessions: readonly OverheadSession[]): OverheadJudgement {
  const problems: string[] = [];
  for (const s of sessions) {
    if (s.invalid) problems.push(`${label(s)} is invalid: ${s.invalid}`);
    if (s.positive) problems.push(`${label(s)} failed its positive control: ${s.positive}`);
    const st = s.stats;
    if (![st.medianMs, st.p95Ms, st.meanMs].every(Number.isFinite)) problems.push(`${label(s)} has no usable frame statistics (n=${st.n})`);
    else if (st.n < MIN_INTERVALS) problems.push(`${label(s)} has only ${st.n} in-window intervals (need ${MIN_INTERVALS})`);
  }
  const pairs = new Map<number, { on: OverheadSession[]; off: OverheadSession[] }>();
  const controls = new Map<number, OverheadSession[]>();
  for (const s of sessions) {
    if (s.kind === 'pair') {
      const e = pairs.get(s.index) ?? { on: [], off: [] };
      e[s.arm].push(s);
      pairs.set(s.index, e);
    } else {
      if (s.arm !== 'off') problems.push(`${label(s)}: a control session must be an OFF session`);
      controls.set(s.index, [...(controls.get(s.index) ?? []), s]);
    }
  }
  const perPair: PairRow[] = [];
  for (const [index, e] of [...pairs].sort((a, b) => a[0] - b[0])) {
    if (e.on.length !== 1 || e.off.length !== 1) { problems.push(`pair ${index} has ${e.on.length} ON and ${e.off.length} OFF session(s), expected 1 and 1`); continue; }
    const on = e.on[0].stats, off = e.off[0].stats;
    perPair.push({ index, onMedianMs: on.medianMs, offMedianMs: off.medianMs, onP95Ms: on.p95Ms, offP95Ms: off.p95Ms, dMedian: on.medianMs - off.medianMs, dP95: on.p95Ms - off.p95Ms });
  }
  const perControl: ControlRow[] = [];
  for (const [index, e] of [...controls].sort((a, b) => a[0] - b[0])) {
    if (e.length !== 2) { problems.push(`control ${index} has ${e.length} session(s), expected 2`); continue; }
    const [a, b] = [e[0].stats, e[1].stats];
    perControl.push({ index, aMedianMs: a.medianMs, bMedianMs: b.medianMs, aP95Ms: a.p95Ms, bP95Ms: b.p95Ms, dMedian: Math.abs(a.medianMs - b.medianMs), dP95: Math.abs(a.p95Ms - b.p95Ms) });
  }
  if (!perPair.length) problems.push('no complete ON/OFF pair');
  if (!perControl.length) problems.push('no complete control pair: there is no noise band to judge against');

  const dMedian = mean(perPair.map((p) => p.dMedian)), dP95 = mean(perPair.map((p) => p.dP95));
  const bandMedian = maxOf(perControl.map((c) => c.dMedian)), bandP95 = maxOf(perControl.map((c) => c.dP95));
  const offs = sessions.filter((x) => x.arm === 'off' && Number.isFinite(x.stats.medianMs) && Number.isFinite(x.stats.p95Ms));
  const offMedianMs = mean(offs.map((x) => x.stats.medianMs)), offP95Ms = mean(offs.map((x) => x.stats.p95Ms));
  // The OFF arm's own period estimate: the mean of its fastest-5% intervals, only when EVERY OFF session has one.
  const offP5Ms = offs.length && offs.every((x) => Number.isFinite(x.stats.p5Ms)) ? mean(offs.map((x) => x.stats.p5Ms as number)) : NaN;
  // A band within float noise of 0 is exactly 0 for the verdict too.
  const bm = bandMedian < ZERO_BAND_MS ? 0 : bandMedian, bp = bandP95 < ZERO_BAND_MS ? 0 : bandP95;
  const base = { dMedian, dP95, bandMedian: bm, bandP95: bp, offMedianMs, offP95Ms, ...(Number.isFinite(offP5Ms) ? { offP5Ms } : {}), perPair, perControl };

  // 1. A failed control, an invalid or incomplete session: the data cannot be read at all.
  if (problems.length) return { verdict: 'inconclusive', ...base, reasons: problems };

  // 2. The absolute limits need no noise floor: a breach is a fail whatever the bands are.
  const breach: string[] = [];
  if (!(dMedian <= OVERHEAD_LIMITS.medianMs + CMP_EPS)) breach.push(`median: ON - OFF = ${f(dMedian)} ms is above the limit ${OVERHEAD_LIMITS.medianMs} ms`);
  if (!(dP95 <= OVERHEAD_LIMITS.p95Ms + CMP_EPS)) breach.push(`p95: ON - OFF = ${f(dP95)} ms is above the limit ${OVERHEAD_LIMITS.p95Ms} ms`);
  if (breach.length) return { verdict: 'fail', ...base, reasons: breach };

  // 3. Under the limits, the gate must be able to see: no noise floor of 0, and not a cadence locked to the display refresh.
  const blind: string[] = [];
  if (bm === 0 && bp === 0) blind.push('noise floor is 0 (both control bands are 0): the arms are locked to vsync and the gate cannot see a difference');
  const nearest = REFRESH_PERIODS_MS.reduce((a, b) => (Math.abs(b - offMedianMs) < Math.abs(a - offMedianMs) ? b : a));
  // Display-bound, by the list of common refresh rates, or by the period the OFF arm's own fastest intervals show (a refresh rate not on the list).
  const k = Number.isFinite(offP5Ms) ? multipleOf(offMedianMs, offP5Ms) : null;
  if (bm < VSYNC_BAND_MS) {
    if (Math.abs(offMedianMs - nearest) <= VSYNC_NEAR_MS) {
      blind.push(`frame cadence vsync-bound: cannot see sub-ms cost (OFF median ${f(offMedianMs)} ms is within ${VSYNC_NEAR_MS} ms of the ${nearest} ms refresh and the control median band is ${f(bm)} ms, under ${VSYNC_BAND_MS} ms)`);
    } else if (k !== null) {
      blind.push(`frame cadence vsync-bound: cannot see sub-ms cost (OFF median ${f(offMedianMs)} ms is ${k} x ${f(offP5Ms)} ms, the OFF arm's fastest intervals, and the control median band is ${f(bm)} ms, under ${VSYNC_BAND_MS} ms)`);
    }
  }
  if (blind.length) return { verdict: 'inconclusive', ...base, reasons: blind };

  // 4. The band decides.
  const reasons: string[] = [];
  if (!(dMedian <= bm + CMP_EPS)) reasons.push(`median: ON - OFF = ${f(dMedian)} ms is above the noise band ${f(bm)} ms`);
  if (!(dP95 <= bp + CMP_EPS)) reasons.push(`p95: ON - OFF = ${f(dP95)} ms is above the noise band ${f(bp)} ms`);
  return { verdict: reasons.length ? 'fail' : 'pass', ...base, reasons };
}

export interface OverheadOptions {
  pairs: number; controls: number; label: string; scenario: string; runsDir: string;
  /** A sensitivity run: the ON arm busy-waits this many ms inside every rAF callback (null = a normal run). */
  sensitivityMs: number | null;
  /** CPU throttling rate applied (CDP Emulation.setCPUThrottlingRate) to every measured session, 1 to MAX_THROTTLE; 1 = none. */
  throttle: number;
}
export type ParsedArgs = { ok: true; opts: OverheadOptions } | { ok: false; error: string };

export const USAGE = 'usage: telemetry-overhead [--pairs 5] [--controls 3] [--scenario town-40fps] [--label <name>] [--runs-dir <dir>] [--sensitivity <ms>] [--throttle <rate 1-20>] [--gpu] [--attach [endpoint]] [--preflight-ports <a,b|none>]  (env: AC_BRIDGE, AC_BASE, AC_ACCOUNT, TELEMETRY_OVERHEAD_RUNS_DIR)';

const VALUE_FLAGS = new Set(['pairs', 'controls', 'scenario', 'label', 'runs-dir', 'preflight-ports', 'sensitivity', 'throttle']);
/** Flags game-session's sessionArgs and perf-ablate's preflightPorts read from process.argv themselves. */
const PASSTHROUGH = new Set(['gpu', 'attach']);

/** Parse the CLI. A bad flag gives a one-line reason (the tool exits 64); `--help` is a not-ok result with the usage line. */
export function parseOverheadArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): ParsedArgs {
  const vals = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { ok: false, error: USAGE };
    if (!a.startsWith('--')) return { ok: false, error: `unexpected argument '${a}'` };
    const key = a.slice(2);
    if (PASSTHROUGH.has(key)) { if (key === 'attach' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
    if (!VALUE_FLAGS.has(key)) return { ok: false, error: `unknown flag '${a}'` };
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) return { ok: false, error: `${a} needs a value` };
    vals.set(key, v);
    i++;
  }
  const count = (key: string, dflt: number, min: number): number | string => {
    const raw = vals.get(key);
    if (raw === undefined) return dflt;
    if (!/^\d+$/.test(raw) || Number(raw) < min) return `--${key} must be a whole number >= ${min} (got '${raw}')`;
    return Number(raw);
  };
  const pairs = count('pairs', 5, 1), controls = count('controls', 3, 1);
  if (typeof pairs === 'string') return { ok: false, error: pairs };
  if (typeof controls === 'string') return { ok: false, error: controls };
  let sensitivityMs: number | null = null;
  const sens = vals.get('sensitivity');
  if (sens !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(sens) || !(Number(sens) > 0) || Number(sens) > MAX_SENSITIVITY_MS) return { ok: false, error: `--sensitivity must be a number of ms above 0 and at most ${MAX_SENSITIVITY_MS} (got '${sens}')` };
    sensitivityMs = Number(sens);
  }
  let throttle = 1;
  const thr = vals.get('throttle');
  if (thr !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(thr) || Number(thr) < 1 || Number(thr) > MAX_THROTTLE) return { ok: false, error: `--throttle must be a number from 1 to ${MAX_THROTTLE} (got '${thr}')` };
    throttle = Number(thr);
  }
  const name = vals.get('label') ?? `telemetry-${sensitivityMs === null ? 'overhead' : 'sensitivity'}-${now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return { ok: false, error: `--label must be letters, digits, '.', '_' and '-' only (got '${name}')` };
  const scenario = vals.get('scenario') ?? 'town-40fps';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scenario)) return { ok: false, error: `--scenario must be a scenario name (got '${scenario}')` };
  const runsDir = vals.get('runs-dir') ?? env.TELEMETRY_OVERHEAD_RUNS_DIR ?? join(homedir(), 'perf-lab', 'runs');
  return { ok: true, opts: { pairs, controls, label: name, scenario, runsDir, sensitivityMs, throttle } };
}

/** The page ring's capacity: the stamps since the world entry up to the read (READ_AT_MS, 65 s: 15600 at 240 Hz) plus margin; a session that wraps the ring is invalid. */
export const RING_CAPACITY = 32_768;

/**
 * The init script both arms get (identical text, so any recorder cost is in both). It keeps ONE ring of requestAnimationFrame `performance.now()`
 * stamps in `window.__telemOverhead` and notes the page-clock time of the "[AC] <name> has entered the world." console line, which main.ts logs in
 * the same synchronous block as the reporter's own enteredWorld (the reporter's entry time is not exposed to the page). `enterAt` stays at the FIRST
 * such line. Never throws into the page.
 * `burnMs` > 0 (the sensitivity run's ON arm) busy-waits that long in every frame callback after the stamp; the text is otherwise identical, so the
 * OFF arm runs the same loop with a burn of 0.
 */
export function recorderInitScript(capacity = RING_CAPACITY, burnMs = 0): string {
  return `(() => {
  const cap = ${capacity};
  const burn = ${Number.isFinite(burnMs) && burnMs > 0 ? burnMs : 0};
  const ring = new Float64Array(cap);
  const st = { ring, n: 0, cap, enterAt: null, enterLines: 0 };
  window.__telemOverhead = st;
  const frame = (t) => {
    ring[st.n % cap] = performance.now(); st.n++;
    if (burn > 0) { const t0 = performance.now(); while (performance.now() - t0 < burn) { /* a known cost, for the sensitivity run */ } }
    window.requestAnimationFrame(frame);
  };
  window.requestAnimationFrame(frame);
  const log = console.log;
  console.log = function (...args) {
    try {
      const a = args[0];
      if (typeof a === 'string' && a.indexOf('[AC] ') === 0 && a.slice(-' has entered the world.'.length) === ' has entered the world.') {
        st.enterLines++;
        // The ring restarts at the FIRST world entry, so a long login (menus at 144 Hz) cannot wrap it before the measured minute.
        if (st.enterAt === null) { st.enterAt = performance.now(); st.n = 0; }
      }
    } catch (e) { /* never into the page */ }
    return log.apply(this, args);
  };
})();`;
}
