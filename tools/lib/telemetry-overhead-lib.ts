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

export interface FrameStats { n: number; medianMs: number; p95Ms: number; meanMs: number }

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
  if (!dts.length) return { n: 0, medianMs: NaN, p95Ms: NaN, meanMs: NaN };
  const sorted = [...dts].sort((x, y) => x - y);
  return { n: sorted.length, medianMs: nearestRank(sorted, 0.5), p95Ms: nearestRank(sorted, 0.95), meanMs: sorted.reduce((s, x) => s + x, 0) / sorted.length };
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
  perPair: PairRow[]; perControl: ControlRow[];
  reasons: string[];
}

const label = (s: Pick<OverheadSession, 'kind' | 'index' | 'arm'>): string => `${s.kind} ${s.index} ${s.arm}`;
const f = (n: number): string => (Number.isFinite(n) ? n.toFixed(3) : String(n));
const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const maxOf = (xs: number[]): number => (xs.length ? Math.max(...xs) : NaN);

/**
 * The verdict. dX is the mean over pairs of (ON - OFF); bandX the largest |a - b| over the OFF/OFF control pairs.
 * PASS iff dMedian <= bandMedian and dP95 <= bandP95 and dMedian <= 0.2 and dP95 <= 0.5 (ms).
 * INCONCLUSIVE (checked first; a gate that cannot see is not a pass or a fail) when any positive control failed, any session is invalid or has
 * fewer than MIN_INTERVALS intervals or non-finite stats, a pair or control is incomplete, there is no pair or no control, or BOTH bands are 0
 * (every frame locked to vsync: the noise floor of 0 case). One band alone at 0 is not inconclusive: that statistic then has to show no increase.
 * Otherwise FAIL, with each broken condition in `reasons`.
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
  const base = { dMedian, dP95, bandMedian, bandP95, perPair, perControl };

  const reasons = [...problems];
  if (perControl.length && bandMedian < ZERO_BAND_MS && bandP95 < ZERO_BAND_MS) {
    reasons.push(`noise floor is 0 (both control bands are 0): the arms are locked to vsync and the gate cannot see a difference`);
  }
  // A band within float noise of 0 is exactly 0 for the verdict too.
  const bm = bandMedian < ZERO_BAND_MS ? 0 : bandMedian, bp = bandP95 < ZERO_BAND_MS ? 0 : bandP95;
  if (reasons.length) return { verdict: 'inconclusive', ...base, bandMedian: bm, bandP95: bp, reasons };

  if (!(dMedian <= bm + CMP_EPS)) reasons.push(`median: ON - OFF = ${f(dMedian)} ms is above the noise band ${f(bm)} ms`);
  if (!(dP95 <= bp + CMP_EPS)) reasons.push(`p95: ON - OFF = ${f(dP95)} ms is above the noise band ${f(bp)} ms`);
  if (!(dMedian <= OVERHEAD_LIMITS.medianMs + CMP_EPS)) reasons.push(`median: ON - OFF = ${f(dMedian)} ms is above the limit ${OVERHEAD_LIMITS.medianMs} ms`);
  if (!(dP95 <= OVERHEAD_LIMITS.p95Ms + CMP_EPS)) reasons.push(`p95: ON - OFF = ${f(dP95)} ms is above the limit ${OVERHEAD_LIMITS.p95Ms} ms`);
  return { verdict: reasons.length ? 'fail' : 'pass', ...base, bandMedian: bm, bandP95: bp, reasons };
}

export interface OverheadOptions {
  pairs: number; controls: number; label: string; scenario: string; runsDir: string;
}
export type ParsedArgs = { ok: true; opts: OverheadOptions } | { ok: false; error: string };

export const USAGE = 'usage: telemetry-overhead [--pairs 5] [--controls 3] [--scenario town-40fps] [--label <name>] [--runs-dir <dir>] [--gpu] [--attach [endpoint]] [--preflight-ports <a,b|none>]  (env: AC_BRIDGE, AC_BASE, AC_ACCOUNT, TELEMETRY_OVERHEAD_RUNS_DIR)';

const VALUE_FLAGS = new Set(['pairs', 'controls', 'scenario', 'label', 'runs-dir', 'preflight-ports']);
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
  const name = vals.get('label') ?? `telemetry-overhead-${now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return { ok: false, error: `--label must be letters, digits, '.', '_' and '-' only (got '${name}')` };
  const scenario = vals.get('scenario') ?? 'town-40fps';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scenario)) return { ok: false, error: `--scenario must be a scenario name (got '${scenario}')` };
  const runsDir = vals.get('runs-dir') ?? env.TELEMETRY_OVERHEAD_RUNS_DIR ?? join(homedir(), 'perf-lab', 'runs');
  return { ok: true, opts: { pairs, controls, label: name, scenario, runsDir } };
}

/** The page ring's capacity: 65 s at 240 Hz is 15600 stamps; a session that wraps the ring is invalid. */
export const RING_CAPACITY = 32_768;

/**
 * The init script both arms get (identical text, so any recorder cost is in both). It keeps ONE ring of requestAnimationFrame `performance.now()`
 * stamps in `window.__telemOverhead` and notes the page-clock time of the "[AC] <name> has entered the world." console line, which main.ts logs in
 * the same synchronous block as the reporter's own enteredWorld (the reporter's entry time is not exposed to the page). `enterAt` stays at the FIRST
 * such line. Never throws into the page.
 */
export function recorderInitScript(capacity = RING_CAPACITY): string {
  return `(() => {
  const cap = ${capacity};
  const ring = new Float64Array(cap);
  const st = { ring, n: 0, cap, enterAt: null, enterLines: 0 };
  window.__telemOverhead = st;
  const frame = (t) => { ring[st.n % cap] = performance.now(); st.n++; window.requestAnimationFrame(frame); };
  window.requestAnimationFrame(frame);
  const log = console.log;
  console.log = function (...args) {
    try {
      const a = args[0];
      if (typeof a === 'string' && a.indexOf('[AC] ') === 0 && a.slice(-' has entered the world.'.length) === ' has entered the world.') {
        st.enterLines++;
        if (st.enterAt === null) st.enterAt = performance.now();
      }
    } catch (e) { /* never into the page */ }
    return log.apply(this, args);
  };
})();`;
}
