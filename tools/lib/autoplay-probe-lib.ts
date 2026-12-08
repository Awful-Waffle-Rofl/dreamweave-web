/**
 * The report math of `tools/hitch-probe.ts --autoplay patrol|fight` (auto-play Phase 0), as pure functions so a test can pin it with fixed inputs:
 * the "turn-on" set (long tasks and Long Animation Frames that START within 2 s after auto-play is turned on), per-span percentiles over the
 * `ap:*` measures, per-frame percentiles of the routine parts, and the share of frames in which `ap:ribbon-step` + `ap:graph` exceeds 4 ms
 * (the scope doc's Phase 1 threshold, "more than 1% of frames").
 *
 * Percentile convention: the hitch probe's own (tools/hitch-probe.ts `pct`): sorted ascending, index min(n - 1, floor(p * n)).
 */
import { ROUTINE_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import { AP_SPAN_NAMES } from '../../packages/renderer/src/dreamweave/autoplay/apSpans.ts';

/** How long after turn-on a long task or frame may start and still be the turn-on set. */
export const TURN_ON_WINDOW_MS = 2000;
/** The ribbon share's per-frame threshold, ms. */
export const RIBBON_GRAPH_THRESHOLD_MS = 4;

export interface DistStats { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null }

/** The hitch probe's percentile: null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

export function distStats(values: readonly number[]): DistStats {
  return { count: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), p99: percentile(values, 0.99), max: values.length ? values.reduce((m, v) => (v > m ? v : m), -Infinity) : null };
}

/**
 * The entries (long tasks, Long Animation Frames: a page-clock `start` and a `dur`) that overlap [turnOnAt, turnOnAt + windowMs]: they end at or after the
 * turn-on and start within the window, in start order. The overlap matters: the turn-on call's own task (graph build, first tour slice) STARTS before the
 * timestamp the page read inside the call, and it is the entry this set exists to show. `beginsBefore` marks those.
 */
export function turnOnSet<T extends { start: number; dur: number }>(items: readonly T[], turnOnAt: number, windowMs: number = TURN_ON_WINDOW_MS): Array<T & { beginsBefore: boolean }> {
  return items.filter((e) => e.start + e.dur >= turnOnAt && e.start <= turnOnAt + windowMs).sort((a, b) => a.start - b.start).map((e) => ({ ...e, beginsBefore: e.start < turnOnAt }));
}

/** One `performance.measure` entry read back from the page. */
export interface ApMeasure { name: string; start: number; dur: number }

/** Per-span stats of the `ap:*` measures that START inside [from, to] (the autoplay phase's window), for every span name (count 0 when a span never ran). */
export function spanStats(measures: readonly ApMeasure[], from: number, to: number): Record<string, DistStats> {
  const out: Record<string, DistStats> = {};
  for (const name of AP_SPAN_NAMES) out[name] = distStats(measures.filter((m) => m.name === name && m.start >= from && m.start <= to).map((m) => m.dur));
  return out;
}

/** What a frame row of the probe carries for this report: the routine tick's ms by ROUTINE_PHASES part, and the ap span sums by AP_SPAN_NAMES. */
export interface ApFrameRow { routine: readonly number[]; ap: readonly number[] }

/** Per-frame p95 / p99 (and the rest of DistStats) of each routine part over the frames. */
export function routinePartStats(rows: readonly ApFrameRow[]): Record<string, DistStats> {
  const out: Record<string, DistStats> = {};
  ROUTINE_PHASES.forEach((name, i) => { out[name] = distStats(rows.map((r) => r.routine[i] ?? 0)); });
  return out;
}

/**
 * The share of frames in which ap:ribbon-step + ap:graph exceeds `thresholdMs` (strictly). `share` is null with no frames. An UPPER BOUND on the ribbon's
 * cost: ap:graph also holds the graph builds the tour's first slice and the walk's route calls trigger, and it is not nested inside ap:ribbon-step.
 */
export function ribbonGraphShare(rows: readonly ApFrameRow[], thresholdMs: number = RIBBON_GRAPH_THRESHOLD_MS): { frames: number; over: number; share: number | null } {
  const ri = AP_SPAN_NAMES.indexOf('ap:ribbon-step'), gi = AP_SPAN_NAMES.indexOf('ap:graph');
  const over = rows.filter((r) => (r.ap[ri] ?? 0) + (r.ap[gi] ?? 0) > thresholdMs).length;
  return { frames: rows.length, over, share: rows.length ? over / rows.length : null };
}

/** The share of frames in which ap:ribbon-step ALONE exceeds `thresholdMs` (strictly). */
export function ribbonStepShare(rows: readonly ApFrameRow[], thresholdMs: number = RIBBON_GRAPH_THRESHOLD_MS): { frames: number; over: number; share: number | null } {
  const ri = AP_SPAN_NAMES.indexOf('ap:ribbon-step');
  const over = rows.filter((r) => (r.ap[ri] ?? 0) > thresholdMs).length;
  return { frames: rows.length, over, share: rows.length ? over / rows.length : null };
}

/** The hitch report's top-level object: `base` as is without `--autoplay`, with the two auto-play keys added only when a mode was requested. */
export function withAutoplayKeys<B extends object, R>(base: B, mode: 'patrol' | 'fight' | null, reports: R): B | (B & { autoplayMode: 'patrol' | 'fight'; autoplay: R }) {
  return mode ? { ...base, autoplayMode: mode, autoplay: reports } : base;
}

/** Exit codes of the zone preflight: the refused-hook code the probe already used, and a new one for a server that never answers. */
export const ZONE_REFUSED_EXIT = 3;
export const ZONE_UNANSWERED_EXIT = 5;
/** `--zone-wait` default, seconds. */
export const ZONE_WAIT_DEFAULT_S = 10;

/** What the page's `__ac.autoPlayZone()` gave: a zone state, or `no-hook` when the getter does not exist (no ?diag=1, or auto-play not allowed). */
export type ZoneObservation = 'unknown' | 'outside' | 'inside' | 'no-hook';

export type ZoneDecision =
  | { action: 'proceed' }
  | { action: 'wait' }
  | { action: 'fail'; exit: number; message: string };

/**
 * The zone preflight's decision from the states seen so far (oldest first) and the ms waited since the first poll. Only the latest state counts:
 * outside proceeds; inside and no-hook fail at once (exit 3, as a refused hook); unknown waits until `limitMs` has elapsed (elapsed >= limit fails, so
 * exactly the limit fails) and then fails with exit 5. Nothing observed yet waits (or fails at the limit as unknown).
 */
export function zoneWaitDecision(observed: readonly ZoneObservation[], elapsedMs: number, limitMs: number): ZoneDecision {
  const last = observed.length ? observed[observed.length - 1] : 'unknown';
  if (last === 'outside') return { action: 'proceed' };
  if (last === 'inside') return { action: 'fail', exit: ZONE_REFUSED_EXIT, message: 'the character is inside a Thread: auto-play does not run there. Nothing was measured.' };
  if (last === 'no-hook') return { action: 'fail', exit: ZONE_REFUSED_EXIT, message: 'the page has no __ac.autoPlayZone hook: it is not a ?diag=1 page of the DreamWeave edition, or auto-play is not allowed in it. Nothing was measured.' };
  if (elapsedMs >= limitMs) {
    return { action: 'fail', exit: ZONE_UNANSWERED_EXIT, message: `the server never answered the auto-play zone request within ${Math.round(limitMs / 1000)} s. This usually means a server build without ACE #2454 (the AutoPlayZone message). Nothing was measured.` };
  }
  return { action: 'wait' };
}

/** Parses `--zone-wait` (seconds, default 10): the limit in ms, or an error line for the usage exit. */
export function parseZoneWait(value: string | undefined): { ms: number; error?: string } {
  if (value === undefined) return { ms: ZONE_WAIT_DEFAULT_S * 1000 };
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n < 0) return { ms: ZONE_WAIT_DEFAULT_S * 1000, error: `--zone-wait takes seconds >= 0 (got ${value}). Usage: --zone-wait 10` };
  return { ms: n * 1000 };
}

/** Parses `--autoplay`: the mode, null when the flag is absent, or an error line for the usage exit. */
export function parseAutoplayMode(value: string | undefined, present: boolean, runSecs: number): { mode: 'patrol' | 'fight' | null; error?: string } {
  if (!present) return { mode: null };
  if (value !== 'patrol' && value !== 'fight') return { mode: null, error: `--autoplay takes patrol or fight (got ${value ?? 'nothing'}). Usage: --autoplay patrol|fight --run SECS` };
  if (!(runSecs > 0)) return { mode: null, error: '--autoplay needs --run SECS (the seconds auto-play stays on). Usage: --autoplay patrol|fight --run SECS' };
  return { mode: value };
}

/** The (attack, nav) pair the HUD's master button sends for each mode: Fight is Attack only, Patrol (nav only) is Nav only (controller.setRun). */
export function runFlags(mode: 'patrol' | 'fight'): { attack: boolean; nav: boolean } {
  return mode === 'fight' ? { attack: true, nav: false } : { attack: false, nav: true };
}
