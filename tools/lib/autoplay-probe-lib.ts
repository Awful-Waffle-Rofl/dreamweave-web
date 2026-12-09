/**
 * The report math of `tools/hitch-probe.ts --autoplay patrol|patrol-nocombat|fight` (auto-play Phase 0), as pure functions so a test can pin it with fixed inputs:
 * the "turn-on" set (long tasks and Long Animation Frames that START within 2 s after auto-play is turned on), per-span percentiles over the
 * `ap:*` measures, per-frame percentiles of the routine parts, and the share of frames in which `ap:ribbon-step` + `ap:graph` exceeds 4 ms
 * (the scope doc's Phase 1 threshold, "more than 1% of frames").
 *
 * Percentile convention: the hitch probe's own (tools/hitch-probe.ts `pct`): sorted ascending, index min(n - 1, floor(p * n)).
 */
import { ROUTINE_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import { pageTimeOf } from './perf-measure-lib.ts';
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

/** A span's stats plus `totalMs`, the sum of the entries' durations (0.01 ms resolution). Spans nest, so totals of different spans must not be added up (ap:graph sits inside ap:route). */
export type SpanStats = DistStats & { totalMs: number };

/** Per-span stats of the `ap:*` measures that START inside [from, to] (the autoplay phase's window), for every span name (count 0 when a span never ran). */
export function spanStats(measures: readonly ApMeasure[], from: number, to: number): Record<string, SpanStats> {
  const out: Record<string, SpanStats> = {};
  for (const name of AP_SPAN_NAMES) {
    const durs = measures.filter((m) => m.name === name && m.start >= from && m.start <= to).map((m) => m.dur);
    out[name] = { ...distStats(durs), totalMs: Math.round(durs.reduce((a, b) => a + b, 0) * 100) / 100 };
  }
  return out;
}

/** One `ap:*` span entry that overlaps a long task or frame, with times relative to the turn-on. */
export interface SpanOverlap { name: string; afterTurnOnMs: number; dur: number; overlapMs: number }

/** Times and durations are written to 0.1 ms. */
const r1 = (v: number): number => Math.round(v * 10) / 10;

/**
 * The `ap:*` measures that overlap [start, start + dur] by more than 0.05 ms (rounds to at least 0.1; an entry that only touches the edge, ending exactly at `start` or starting
 * exactly at the end, does not overlap), largest overlap first (ties: earlier start first). `afterTurnOnMs` is the entry's start minus `turnOnAt`.
 * This is what matches a span (one ap:graph build) to the long task that contains it.
 */
export function spansOverlapping(measures: readonly ApMeasure[], start: number, dur: number, turnOnAt: number): SpanOverlap[] {
  const end = start + dur;
  const out: Array<SpanOverlap & { s: number }> = [];
  for (const m of measures) {
    const overlap = Math.min(m.start + m.dur, end) - Math.max(m.start, start);
    // An entry whose overlap rounds to 0.0 ms is timer noise (long-task times are coarser than measure times), not a row.
    if (overlap > 0 && r1(overlap) > 0) out.push({ name: m.name, afterTurnOnMs: r1(m.start - turnOnAt), dur: r1(m.dur), overlapMs: r1(overlap), s: m.start });
  }
  out.sort((a, b) => b.overlapMs - a.overlapMs || a.s - b.s);
  return out.map(({ s: _s, ...rest }) => rest);
}

/**
 * The span names whose entries the page stopped storing (`dropped[name] > 0`, the per-name cap) and whose LAST stored entry starts before `end`: a span of that name
 * running inside a task ending at `end` may exist only in the frame sums, so "no overlap" for it cannot be told from "dropped". Sorted by name.
 */
export function spansMayBeMissing(measures: readonly ApMeasure[], dropped: Readonly<Record<string, number>>, end: number): string[] {
  const out: string[] = [];
  for (const [name, n] of Object.entries(dropped)) {
    if (!(n > 0)) continue;
    let last = -Infinity;
    for (const m of measures) if (m.name === name && m.start > last) last = m.start;
    if (last < end) out.push(name);
  }
  return out.sort();
}

/** Long tasks of at least this long, ms: the whole-run span-overlap list takes every one of them (the browser's own long-task floor is the same 50 ms). */
export const LONG_TASK_MIN_MS = 50;

/** The entries (page-clock `start`, `dur`) that are `minMs` or longer and START inside [from, to], in start order. */
export function longEntriesIn<T extends { start: number; dur: number }>(items: readonly T[], from: number, to: number, minMs: number = LONG_TASK_MIN_MS): T[] {
  return items.filter((e) => e.dur >= minMs && e.start >= from && e.start <= to).sort((a, b) => a.start - b.start);
}

/**
 * The animation-frame gaps (ms) of the rAF records `{ t, d }` (t = the frame's timestamp, d = the gap since the previous frame, so the gap STARTED at
 * t - d) whose gap starts at or after `from` and ends at or before `to`. These are the intervals between animation frames: what the player sees as
 * frame time, not the cost of the page's own work in the frame.
 */
export function selectFrameGaps(frames: ReadonlyArray<{ t: number; d: number }>, from: number, to: number): number[] {
  return frames.filter((f) => f.t - f.d >= from && f.t <= to).map((f) => f.d);
}

/** Frame-gap thresholds, ms (strictly over). */
export const FRAME_OVER_A_MS = 50;
export const FRAME_OVER_B_MS = 100;

/**
 * Frame statistics from rAF gaps: `rafGapMs` = DistStats (p50 / p95 / p99 by the probe's percentile), and the counts of gaps STRICTLY over 50 ms and
 * over 100 ms (a gap of exactly 50 or 100 ms is not over). The field is named for its source: a rAF gap is a true frame interval, but it is
 * quantised to the display's refresh and says nothing about which part of the frame cost it.
 */
export function frameStats(gaps: readonly number[]): { rafGapMs: DistStats; over50ms: number; over100ms: number } {
  return { rafGapMs: distStats(gaps), over50ms: gaps.filter((g) => g > FRAME_OVER_A_MS).length, over100ms: gaps.filter((g) => g > FRAME_OVER_B_MS).length };
}

// --- a teleport during the run (a portal on the route, a server-side move): the statistics stop at it ---

/** The fastest the character legitimately moves, world units (metres) per second. The saved patrol runs top out at 6.5 m/s; this is more than double. */
export const MAX_RUN_SPEED_MPS = 15;
/** Slack added to the distance a run can cover between two position samples, metres. */
export const TELEPORT_JUMP_BASE_M = 50;
/** Exit code: a teleport inside the turn-on window (the run measured nothing usable). A teleport after the window exits 0 with `invalid` set in the JSON. */
export const TELEPORT_IN_WINDOW_EXIT = 6;

/** The farthest the character may move between two samples `dtMs` apart without it counting as a jump: slack plus top speed times the gap. A move of exactly this is not a jump. */
export function teleportJumpLimitM(dtMs: number): number {
  return TELEPORT_JUMP_BASE_M + (MAX_RUN_SPEED_MPS * Math.max(0, dtMs)) / 1000;
}

export interface TeleportFinding {
  kind: 'login-complete' | 'position-jump';
  /** Where `at` was read: the page clock (a position jump: the sample times), or the tool's own wall clock minus the page's time origin (a LoginComplete: approximate, it includes the console event's delivery latency). */
  clock: 'page' | 'tool-wall-approximate';
  /** The page time the statistics stop at: the LoginComplete event's time, or the LAST position sample before the jump. */
  at: number;
  /** ms after the turn-on (0 when `at` is before it). */
  afterTurnOnMs: number;
  /** `afterTurnOnMs` is within the turn-on window (inclusive). */
  inTurnOnWindow: boolean;
  /** The jump (position-jump only): metres moved, the limit it passed, and the samples' gap. */
  jump?: { metres: number; limitM: number; dtMs: number; lastGood: { t: number; x: number; z: number }; firstBad: { t: number; x: number; z: number } };
}

/**
 * The first teleport of an auto-play phase, or null. Two signals, the earlier wins: a LoginComplete event after the turn-on (a second one means the
 * client went through another teleport tunnel), and a position jump between consecutive samples beyond teleportJumpLimitM (the character moved
 * farther than a run can); the jump wins when both exist (see below). `loginCompleteTimes` are page times (null ones are ignored); `positions` are the samples of the auto-play phase.
 * A pair counts when its later sample is after the turn-on and its earlier (last good) sample is within the phase: the jump can fall in the gap that
 * straddles the phase end, and the statistics then stop at the last good sample.
 */
export function detectTeleport(input: { turnOnAt: number; phaseEnd: number; loginCompleteTimes: ReadonlyArray<number | null>; positions: ReadonlyArray<{ t: number; x: number; z: number }> }): TeleportFinding | null {
  const { turnOnAt, phaseEnd } = input;
  const found: TeleportFinding[] = [];
  const mk = (kind: TeleportFinding['kind'], at: number, jump?: TeleportFinding['jump']): TeleportFinding => {
    const afterTurnOnMs = Math.max(0, at - turnOnAt);
    return { kind, clock: kind === 'login-complete' ? 'tool-wall-approximate' : 'page', at, afterTurnOnMs, inTurnOnWindow: afterTurnOnMs <= TURN_ON_WINDOW_MS, ...(jump ? { jump } : {}) };
  };
  for (const t of input.loginCompleteTimes) if (t !== null && t > turnOnAt && t <= phaseEnd) found.push(mk('login-complete', t));
  const ps = [...input.positions].sort((a, b) => a.t - b.t);
  for (let i = 1; i < ps.length; i++) {
    const a = ps[i - 1], b = ps[i];
    if (b.t <= turnOnAt || a.t > phaseEnd) continue; // the jump may sit in the last gap, so a pair counts while its LAST GOOD sample is still inside the phase
    const metres = Math.hypot(b.x - a.x, b.z - a.z), dtMs = b.t - a.t, limitM = teleportJumpLimitM(dtMs);
    if (metres > limitM) { found.push(mk('position-jump', a.t, { metres: r1(metres), limitM: r1(limitM), dtMs: Math.round(dtMs), lastGood: { t: Math.round(a.t), x: r1(a.x), z: r1(a.z) }, firstBad: { t: Math.round(b.t), x: r1(b.x), z: r1(b.z) } })); break; }
  }
  // The position jump's time is a page-clock reading; a LoginComplete time is approximate and comes after the teleport: the jump wins when both exist.
  return found.find((f) => f.kind === 'position-jump') ?? found.sort((x, y) => x.at - y.at)[0] ?? null;
}

/** A death the console reported during the auto-play phase (`[AC] Player died (ACE mode)`); `at` is the tool's wall clock mapped to the page clock, so approximate. */
export interface DeathFinding { at: number; afterTurnOnMs: number; inTurnOnWindow: boolean; clock: 'tool-wall-approximate' }

/** The console line main.ts logs when the player dies in ACE mode (checkPlayerDeath). The `[Death] NumDeaths now N` line is not used: it is skipped for a first death (oldDeaths 0). */
export const DEATH_LINE_RE = /Player died \(ACE mode\)/;
/** True for the console line that says the character died. */
export function isDeathLine(text: string): boolean { return DEATH_LINE_RE.test(text); }

/**
 * The death watcher: listens to the page's console (anything with Playwright's `on('console', fn)`), keeps the wall-clock time of each death line, and
 * maps them to page times with the page's `performance.timeOrigin` (pageTimeOf: null for one that would be negative or an unknown origin).
 */
export function watchDeaths(page: { on(event: 'console', listener: (m: { text(): string }) => void): unknown }, now: () => number = Date.now): { walls: number[]; pageTimes(timeOrigin: number | null): Array<number | null> } {
  const walls: number[] = [];
  page.on('console', (m) => { if (isDeathLine(m.text())) walls.push(now()); });
  return { walls, pageTimes: (origin) => walls.map((w) => pageTimeOf(w, origin)) };
}

// --- combat the page's console shows: swings and shots started ---

/** What a console line says about the character's own attacks, or null. */
export type CombatLineKind = 'attack' | 'attack-request';

/**
 * The console lines main.ts logs for the character's own melee and missile attacks, which reach the probe in every edition (plain console.log, no gate):
 *  - `[CommenceAttack]` (main.ts onCombatCommenceAttack): the SERVER says a swing or shot has started. One per swing, so auto-repeat counts each. = 'attack'.
 *  - `[AC] Sent TargetedMeleeAttack: target=0x.. height=N power=P` / `[AC] Sent TargetedMissileAttack: target=0x.. height=N accuracy=A` (main.ts sendAttack): the client's
 *    REQUEST. One request starts a repeat chain, so requests are fewer than attacks. = 'attack-request'.
 * Not seen by the probe: spell casts (no console line when a cast starts), hits and damage dealt, kills, damage taken: those exist only as chat lines, which a
 * DreamWeave auto-play run does not echo to the console (main.ts agentChatConsoleLine is false without the page API), and the chat window's DOM is filtered by
 * the player's tab settings and carries no times, so the probe does not count them.
 */
export function combatLineKind(text: string): CombatLineKind | null {
  if (/^\[CommenceAttack\]\s*$/.test(text)) return 'attack';
  if (/^\[AC\] Sent Targeted(?:Melee|Missile)Attack: target=0x[0-9a-f]+ /.test(text)) return 'attack-request';
  return null;
}

/** The combat watcher: like watchDeaths, the wall time of each counted console line, mapped to page times after the run. */
export function watchCombat(page: { on(event: 'console', listener: (m: { text(): string }) => void): unknown }, now: () => number = Date.now): { events: Array<{ kind: CombatLineKind; wall: number }>; pageEvents(timeOrigin: number | null): Array<{ kind: CombatLineKind; t: number | null }> } {
  const events: Array<{ kind: CombatLineKind; wall: number }> = [];
  page.on('console', (m) => { const kind = combatLineKind(m.text()); if (kind) events.push({ kind, wall: now() }); });
  return { events, pageEvents: (origin) => events.map((e) => ({ kind: e.kind, t: pageTimeOf(e.wall, origin) })) };
}

/** What the probe could count of one stop's fighting inside [turnOnAt, end]; `notMeasured` names what it cannot (see combatLineKind). */
export interface CombatSummary { attacks: number; attackRequests: number; firstAttackAfterTurnOnMs: number | null; lastAttackAfterTurnOnMs: number | null; notMeasured: readonly string[] }
export const COMBAT_NOT_MEASURED: readonly string[] = ['hits', 'damageDealt', 'kills', 'damageTaken', 'casts'];

/** Counts the events (null times ignored) that fall inside [turnOnAt, end]: the statistics window, so a death or teleport cut applies. The times are the tool's clock, so approximate. */
export function combatSummary(events: ReadonlyArray<{ kind: CombatLineKind; t: number | null }>, turnOnAt: number, end: number): CombatSummary {
  const inside = events.filter((e): e is { kind: CombatLineKind; t: number } => e.t !== null && e.t >= turnOnAt && e.t <= end);
  const attacks = inside.filter((e) => e.kind === 'attack').map((e) => e.t).sort((a, b) => a - b);
  return {
    attacks: attacks.length, attackRequests: inside.filter((e) => e.kind === 'attack-request').length,
    firstAttackAfterTurnOnMs: attacks.length ? Math.round(attacks[0] - turnOnAt) : null, lastAttackAfterTurnOnMs: attacks.length ? Math.round(attacks[attacks.length - 1] - turnOnAt) : null,
    notMeasured: COMBAT_NOT_MEASURED,
  };
}

/**
 * The warning for a combat-on stop in which no swing or shot was seen over a full window (at least NOT_RUNNING_MIN_WINDOW_MS, not a run that never ran: that is
 * already invalid). Not an invalidity: an empty corridor is a legitimate run. Null otherwise.
 */
export function combatWarning(i: { attack: boolean; attacks: number; windowMs: number; neverRan: boolean }): string | null {
  if (!i.attack || i.attacks > 0 || i.neverRan || i.windowMs < NOT_RUNNING_MIN_WINDOW_MS) return null;
  return `combat is on but no swing or shot was seen over ${Math.round(i.windowMs)} ms (no [CommenceAttack] console line): no fighting was observed (an empty route is a legitimate run, but then this run measured no combat)`;
}

/** A death line's time is the tool's clock (delivery latency, wall-to-page mapping): a death this much AFTER the teleport was first seen still counts as before it, and the statistics stop this much BEFORE the death time. */
export const DEATH_CLOCK_SLACK_MS = 500;
/** A death explains a teleport only when the teleport is seen within this long after it (the saved 0x0280 run: the respawn came about 2.1 s after the death). */
export const DEATH_TELEPORT_MAX_GAP_MS = 15000;

/** The first death of one stop's auto-play window [turnOnAt, phaseEnd] (null times ignored), or null. */
export function detectDeath(input: { turnOnAt: number; phaseEnd: number; deathTimes: ReadonlyArray<number | null> }): DeathFinding | null {
  const ts = input.deathTimes.filter((t): t is number => t !== null && t >= input.turnOnAt && t <= input.phaseEnd).sort((a, b) => a - b);
  if (!ts.length) return null;
  const afterTurnOnMs = Math.max(0, ts[0] - input.turnOnAt);
  return { at: ts[0], afterTurnOnMs, inTurnOnWindow: afterTurnOnMs <= TURN_ON_WINDOW_MS, clock: 'tool-wall-approximate' };
}

/** Where the statistics stop for a death: its time minus the clock allowance, never before the turn-on. */
export function deathCutAt(death: DeathFinding, turnOnAt: number): number {
  return Math.max(turnOnAt, death.at - DEATH_CLOCK_SLACK_MS);
}

/**
 * Whether a death explains a teleport: the teleport is seen (a position jump at its first bad sample, a LoginComplete at its event time) no more than
 * DEATH_CLOCK_SLACK_MS before the death and no more than DEATH_TELEPORT_MAX_GAP_MS after it (the respawn moves the character). A later teleport, or a
 * death that came after it, is a separate event. 'teleport' for one a death does not explain; null when there is no teleport.
 */
export function teleportCause(t: TeleportFinding | null, death: DeathFinding | null): 'death' | 'teleport' | null {
  if (!t) return null;
  const seenAt = t.jump?.firstBad.t ?? t.at;
  return death && seenAt - death.at >= -DEATH_CLOCK_SLACK_MS && seenAt - death.at <= DEATH_TELEPORT_MAX_GAP_MS ? 'death' : 'teleport';
}

/** How a teleport was seen, for a reason line. */
function teleportHow(t: TeleportFinding): string {
  return t.kind === 'login-complete' ? 'a second LoginComplete' : `a position jump (the character was teleported; in a dungeon this is usually a portal) of ${t.jump?.metres} m in ${t.jump?.dtMs} ms (limit ${t.jump?.limitM} m)`;
}

/**
 * What a teleport does to the run: the `invalid` reason to write (the report is still written) and the exit code, 6 inside the turn-on window and 0
 * after it. Null for no teleport. `windowMs` is the length of the window the statistics were cut to.
 */
export function teleportVerdict(t: TeleportFinding | null, windowMs: number): { reason: string; exit: number } | null {
  if (!t) return null;
  return {
    reason: `teleport during auto-play: ${teleportHow(t)}, +${Math.round(t.afterTurnOnMs)} ms after turn-on; auto-play statistics cover only the ${Math.round(windowMs)} ms before it`,
    exit: t.inTurnOnWindow ? TELEPORT_IN_WINDOW_EXIT : 0,
  };
}

/** Exit code: a patrol run that never ran (no spans, no movement). */
export const NOT_RUNNING_EXIT = 7;
/** A patrol run shorter than this is not judged for not-running (too little to tell), ms. */
export const NOT_RUNNING_MIN_WINDOW_MS = 5000;
/** A patrol run whose character moved less than this over the window, with no walking span after the grace period, did not run, metres. */
export const NOT_RUNNING_MAX_TRAVEL_M = 3;
/** The spans of a patrol that is WALKING. `ap:graph` and `ap:tour` are planning: they run at turn-on, before the run's weapon check can stop it, so they do not count as running. */
export const WALKING_SPAN_NAMES: readonly string[] = ['ap:route', 'ap:ribbon-step', 'ap:probe'];
/** Walking spans are only looked for this long after the turn-on, ms. */
export const NOT_RUNNING_GRACE_MS = 1000;

/** The walking-span calls that START in [turnOnAt + NOT_RUNNING_GRACE_MS, to]. */
export function walkingSpanCalls(measures: readonly ApMeasure[], turnOnAt: number, to: number): number {
  return measures.filter((m) => WALKING_SPAN_NAMES.includes(m.name) && m.start >= turnOnAt + NOT_RUNNING_GRACE_MS && m.start <= to).length;
}

/**
 * Whether a patrol stop never ran although the debug hook answered ok (with combat on `patrol` needs a weapon: controller.ts stops the run with
 * `no-weapon` or a fault after the plan is built, so the planning spans ran, and the hook still returns { ok: true }). Judged by movement: the character
 * moved under NOT_RUNNING_MAX_TRAVEL_M over at least two position samples AND no walking span (WALKING_SPAN_NAMES) started after the first second.
 * Fight is never judged (it may idle with nothing to fight); a window under NOT_RUNNING_MIN_WINDOW_MS or fewer than two samples is not judged either.
 */
export function notRunning(i: { mode: 'patrol' | 'fight'; walkingSpanCalls: number; travelM: number | null; samples: number; windowMs: number }): boolean {
  if (i.mode !== 'patrol' || i.samples < 2 || i.travelM === null || i.windowMs < NOT_RUNNING_MIN_WINDOW_MS) return false;
  return i.walkingSpanCalls === 0 && i.travelM < NOT_RUNNING_MAX_TRAVEL_M;
}

/** The largest distance of any position sample from the first one, metres (null for no samples). */
export function maxTravelM(positions: ReadonlyArray<{ t: number; x: number; z: number }>): number | null {
  if (!positions.length) return null;
  const ps = [...positions].sort((a, b) => a.t - b.t);
  return ps.reduce((m, q) => Math.max(m, Math.hypot(q.x - ps[0].x, q.z - ps[0].z)), 0);
}

/** Why one stop's run is not a clean measurement: the cause, the reason line, and whether it happened inside the 2 s turn-on window (exit 6). */
export interface Invalidity { cause: 'death' | 'teleport' | 'not-running'; reason: string; inTurnOnWindow: boolean }

/**
 * The stop's invalidity. ANY death inside the window wins (the auto-play run ends at a death: statistics stop at its time minus the clock allowance, or
 * at a teleport before that); a teleport the death explains is named in the same reason, one it does not is named separately. Then a teleport alone, then
 * a run that never ran. Null for a clean run. `windowMs` is the length the statistics were cut to.
 */
export function invalidityOf(i: { teleport: TeleportFinding | null; death: DeathFinding | null; windowMs: number; notRunning: boolean; mode?: string; combat?: boolean }): Invalidity | null {
  const { teleport: t, death: d } = i;
  const cover = `auto-play statistics cover only the ${Math.round(i.windowMs)} ms before it`;
  if (d) {
    const base = `death during auto-play: the character died +${Math.round(d.afterTurnOnMs)} ms after turn-on (the page's Player died line; its time is approximate; the statistics stop ${DEATH_CLOCK_SLACK_MS} ms before it)`;
    const tail = !t ? '' : teleportCause(t, d) === 'death'
      ? ` and was then respawned elsewhere (${teleportHow(t)}), +${Math.round(t.afterTurnOnMs)} ms after turn-on`
      : `; a separate teleport was also seen (${teleportHow(t)}), +${Math.round(t.afterTurnOnMs)} ms after turn-on, not explained by the death`;
    return { reason: `${base}${tail}; ${cover}`, cause: 'death', inTurnOnWindow: d.inTurnOnWindow || !!t?.inTurnOnWindow };
  }
  if (t) return { reason: teleportVerdict(t, i.windowMs)!.reason, cause: 'teleport', inTurnOnWindow: t.inTurnOnWindow };
  if (i.notRunning) {
    return { cause: 'not-running', inTurnOnWindow: false, reason: `auto-play ${i.mode ?? 'patrol'}${i.combat ? ' with combat' : ''} did not run: the character did not move and no walking span (ap:route, ap:ribbon-step, ap:probe) ran after the first second (the debug hook answered ok anyway); likely cause: no weapon equipped (with combat on, Patrol stops with no-weapon or a fault; compare with --autoplay patrol-nocombat)` };
  }
  return null;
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
/** The top-level `autoplayMode` label: `patrol-nocombat` for the combat-free walk, so it differs from `patrol` there. */
export type AutoplayLabel = 'patrol' | 'patrol-nocombat' | 'fight';
export function autoplayLabel(mode: 'patrol' | 'fight', combat: boolean): AutoplayLabel { return mode === 'patrol' && !combat ? 'patrol-nocombat' : mode; }

export function withAutoplayKeys<B extends object, R>(base: B, mode: AutoplayLabel | null, reports: R): B | (B & { autoplayMode: AutoplayLabel; autoplay: R }) {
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

/** The `--autoplay` modes: `patrol` runs the route WITH combat (the way a player gets Patrol), `patrol-nocombat` the route without it, `fight` Auto Fight. */
export const AUTOPLAY_MODE_NAMES = 'patrol|patrol-nocombat|fight';

/** Parses `--autoplay`: the mode (patrol or fight) and whether combat is on, null mode when the flag is absent, or an error line for the usage exit. */
export function parseAutoplayMode(value: string | undefined, present: boolean, runSecs: number): { mode: 'patrol' | 'fight' | null; combat: boolean; error?: string } {
  if (!present) return { mode: null, combat: false };
  const usage = `Usage: --autoplay ${AUTOPLAY_MODE_NAMES} --run SECS`;
  if (value !== 'patrol' && value !== 'patrol-nocombat' && value !== 'fight') return { mode: null, combat: false, error: `--autoplay takes patrol, patrol-nocombat or fight (got ${value ?? 'nothing'}). ${usage}` };
  if (!(runSecs > 0)) return { mode: null, combat: false, error: `--autoplay needs --run SECS (the seconds auto-play stays on). ${usage}` };
  return value === 'patrol-nocombat' ? { mode: 'patrol', combat: false } : { mode: value, combat: true };
}

/**
 * The (attack, nav) pair the HUD's master button sends (controller.setRun): Fight is Attack only; Patrol is Attack and Nav (the route walked WITH combat);
 * Patrol without combat is Nav only (the route walked, nothing fought).
 */
export function runFlags(mode: 'patrol' | 'fight', combat: boolean): { attack: boolean; nav: boolean } {
  return mode === 'fight' ? { attack: true, nav: false } : { attack: combat, nav: true };
}

/**
 * What the invalid stops do to the run: one `invalid` naming every invalid stop with its reason, and the exit code: 6 when ANY stop's death or teleport
 * is inside its turn-on window, else 7 when a stop never ran, else 0. The kind is the stops' cause when they all share one ('death', 'teleport',
 * 'not-running'), else 'mixed' (the per-stop reasons stay in `reason`). Null when no stop is invalid.
 */
export function teleportRunVerdict(reports: ReadonlyArray<{ stop: string; invalidity: Invalidity | null }>): { reason: string; kind: 'teleport' | 'death' | 'not-running' | 'mixed'; stops: string[]; exit: number } | null {
  const hit = reports.filter((r) => r.invalidity);
  if (!hit.length) return null;
  const causes = new Set(hit.map((r) => r.invalidity!.cause));
  const anyIn = hit.some((r) => r.invalidity!.inTurnOnWindow);
  const reason = hit.map((r) => `${r.stop}: ${r.invalidity!.reason}`).join(' | ');
  return { reason, kind: causes.size === 1 ? [...causes][0] : 'mixed', stops: hit.map((r) => r.stop), exit: anyIn ? TELEPORT_IN_WINDOW_EXIT : causes.has('not-running') ? NOT_RUNNING_EXIT : 0 };
}

/** The stderr line for an invalid run: a session fault keeps the rerun advice; a death or teleport says what happened and what still stands; a run that never ran says so. */
export function invalidMessage(inv: { reason: string; kind?: string }, file: string): string {
  if (inv.kind === 'not-running') return `NOT RUNNING: ${inv.reason}. Nothing of a running routine was measured, and perf-compare refuses this file (${file}).`;
  const label = inv.kind === 'death' ? 'DEATH' : inv.kind === 'teleport' ? 'TELEPORT' : inv.kind === 'mixed' ? 'DEATH/TELEPORT' : null;
  if (label) return `${label}: ${inv.reason}. The whole-phase sections (summaries, report, longTasks) include the part after it, and perf-compare refuses this file (${file}).`;
  return `INVALID RUN: ${inv.reason} (${file}; not a measurement, rerun it on an account nothing else uses)`;
}

/** The LoginComplete times that fall inside ONE stop's auto-play window: at or after its turn-on and up to its phase end (null times are unknown and not counted). A later stop's arrival is outside it. */
export function loginCompletesIn(times: ReadonlyArray<number | null>, turnOnAt: number, phaseEnd: number): number[] {
  return times.filter((t): t is number => t !== null && t >= turnOnAt && t <= phaseEnd);
}

/** The warning for `--start` with more than one stop (the one value is applied to every stop), or null. */
export function startWarning(stops: readonly string[], start: string | undefined): string | null {
  if (start === undefined || stops.length < 2) return null;
  return `--start is one value applied to EVERY stop (${stops.join(', ')}): every stop starts at the same location (${start}), so the stop labels do not say where the character was. Each report records the start used (startUsed).`;
}

/** The position-sample facts of a phase: how many rows there are and the largest gap between neighbours (null with fewer than two). */
export function positionCheck(positions: ReadonlyArray<{ t: number }>): { samples: number; maxGapMs: number | null } {
  const ts = positions.map((p) => p.t).sort((a, b) => a - b);
  let maxGapMs: number | null = null;
  for (let i = 1; i < ts.length; i++) { const g = ts[i] - ts[i - 1]; if (maxGapMs === null || g > maxGapMs) maxGapMs = g; }
  return { samples: ts.length, maxGapMs: maxGapMs === null ? null : Math.round(maxGapMs) };
}

/** Everything one stop's report is built from (page-clock times throughout). */
export interface AutoplayReportInput {
  run: { stop: string; mode: 'patrol' | 'fight'; combat: boolean; attack: boolean; nav: boolean; turnOnAt: number; turnOnCallMs: number; phase: string };
  throttle: number;
  /** The autoplay phase's page-clock window. */
  window: { t0: number; t1: number };
  longTasks: ReadonlyArray<{ start: number; dur: number }>;
  /** `forcedMs`: the frame's summed script forcedStyleAndLayoutDuration (layout forced from script); absent when the browser does not report it. */
  loafs: ReadonlyArray<{ start: number; dur: number; block: number; forcedMs?: number }>;
  /** rAF records of the whole run; the report keeps the autoplay phase's. */
  frames: ReadonlyArray<{ phase: string; t: number; d: number }>;
  /** frameStep rows of the whole run (`t` = the rAF time of the row); the report keeps the autoplay phase's. */
  fps: ReadonlyArray<{ phase: string; t: number; routine?: readonly number[]; ap?: readonly number[] }>;
  /** THIS stop's `ap:*` measures and dropped counts, read before the next stop's turn-on cleared them. */
  measures: readonly ApMeasure[];
  dropped: Readonly<Record<string, number>>;
  loginCompleteTimes: ReadonlyArray<number | null>;
  /** Page times of the console's Player died lines (isDeathLine); null ones are ignored. */
  deathTimes: ReadonlyArray<number | null>;
  /** The console's attack lines (watchCombat page times); null times are ignored. */
  combatEvents: ReadonlyArray<{ kind: CombatLineKind; t: number | null }>;
  /** The teleport command this stop was started with (`--start` or `@telepoi <stop>`). */
  startUsed?: string;
  /** Position samples of the whole run; the report keeps the autoplay phase's. */
  positions: ReadonlyArray<{ phase: string; t: number; x: number; z: number }>;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
const perSec = (v: number, ms: number): number | null => (ms > 0 ? Math.round((v / ms) * 1000 * 1000) / 1000 : null);

/**
 * One stop's auto-play report. A teleport (detectTeleport) cuts EVERY statistic to the window before it: the turn-on set, the long-task lists, the span stats,
 * the frame rows and the rAF gaps. `statsWindow` says how long that window is; `perSecond` gives the counts and totals as rates over it, so runs with
 * different windows compare.
 */
export function buildAutoplayReport(inp: AutoplayReportInput) {
  const { run, window: w } = inp;
  const positions = inp.positions.filter((q) => q.phase === run.phase);
  const check = positionCheck(positions);
  // Both the LoginComplete signal and its count are scoped to THIS stop's window, so a later stop's arrival never counts against an earlier one.
  const lcInWindow = loginCompletesIn(inp.loginCompleteTimes, run.turnOnAt, w.t1);
  const teleport = detectTeleport({ turnOnAt: run.turnOnAt, phaseEnd: w.t1, loginCompleteTimes: lcInWindow, positions });
  const death = detectDeath({ turnOnAt: run.turnOnAt, phaseEnd: w.t1, deathTimes: inp.deathTimes });
  // The statistics stop at the earlier of a teleport and a death (the auto-play run ends at a death; its time is the tool's clock, so a clock allowance is taken off).
  const teleportCut = teleport ? Math.min(w.t1, teleport.at) : w.t1;
  const deathCut = death ? Math.min(w.t1, deathCutAt(death, run.turnOnAt)) : w.t1;
  const end = Math.min(teleportCut, deathCut);
  const statsWindowMs = Math.max(0, end - run.turnOnAt);
  const phaseWindowMs = Math.max(0, end - w.t0);
  const rows: ApFrameRow[] = inp.fps.filter((f) => f.phase === run.phase && f.t <= end).map((f) => ({ routine: f.routine ?? [], ap: f.ap ?? [] }));
  const rel = (t: number): number => Math.round(t - run.turnOnAt);
  const spanInfo = (start: number, dur: number) => ({ spans: spansOverlapping(inp.measures, start, dur, run.turnOnAt), spansMayBeMissing: spansMayBeMissing(inp.measures, inp.dropped, start + dur) });
  const turnOnWindowMs = Math.min(TURN_ON_WINDOW_MS, statsWindowMs);
  const tasks = turnOnSet(inp.longTasks, run.turnOnAt, turnOnWindowMs).map((e) => ({ start: Math.round(e.start), afterTurnOnMs: rel(e.start), beginsBefore: e.beginsBefore, dur: Math.round(e.dur), ...spanInfo(e.start, e.dur) }));
  const loafs = turnOnSet(inp.loafs, run.turnOnAt, turnOnWindowMs).map((e) => ({ start: Math.round(e.start), afterTurnOnMs: rel(e.start), beginsBefore: e.beginsBefore, dur: Math.round(e.dur), blockingMs: Math.round(e.block), forcedMs: e.forcedMs === undefined ? null : round1(e.forcedMs), ...spanInfo(e.start, e.dur) }));
  const bigTasks = longEntriesIn(inp.longTasks, w.t0, end).map((e) => ({ start: Math.round(e.start), afterTurnOnMs: rel(e.start), dur: Math.round(e.dur), ...spanInfo(e.start, e.dur) }));
  const spans = spanStats(inp.measures, w.t0, end);
  const frames = frameStats(selectFrameGaps(inp.frames.filter((f) => f.phase === run.phase), w.t0, end));
  const verdict = teleportVerdict(teleport, statsWindowMs);
  const walked = positions.filter((q) => q.t >= run.turnOnAt && q.t <= end);
  const combat = combatSummary(inp.combatEvents, run.turnOnAt, end);
  const invalidity = invalidityOf({ teleport, death, windowMs: statsWindowMs, mode: run.mode, combat: run.combat, notRunning: notRunning({ mode: run.mode, walkingSpanCalls: walkingSpanCalls(inp.measures, run.turnOnAt, end), travelM: maxTravelM(walked), samples: walked.length, windowMs: statsWindowMs }) });
  const combatWarn = combatWarning({ attack: run.attack, attacks: combat.attacks, windowMs: statsWindowMs, neverRan: invalidity?.cause === 'not-running' });
  // Layout forced from script, summed over the long animation frames that start inside the statistics window.
  // null (not 0) when frames ran but none carries the figure: the browser lacks forcedStyleAndLayoutDuration, so a rate would be a false zero.
  const loafsInWindow = inp.loafs.filter((e) => e.start >= w.t0 && e.start <= end);
  const forcedKnown = loafsInWindow.length === 0 || loafsInWindow.some((e) => e.forcedMs !== undefined);
  const forcedLayoutMs = loafsInWindow.reduce((a, e) => a + (e.forcedMs ?? 0), 0);
  const rate = (ms: number) => ({
    windowMs: Math.round(ms),
    spanCallsPerSec: Object.fromEntries(Object.entries(spans).map(([n, d]) => [n, perSec(d.count, ms)])),
    spanTotalMsPerSec: Object.fromEntries(Object.entries(spans).map(([n, d]) => [n, perSec(d.totalMs, ms)])),
    tourTotalMsPerSec: perSec(spans['ap:tour'].totalMs, ms),
    framesPerSec: perSec(frames.rafGapMs.count, ms),
    over50msPerSec: perSec(frames.over50ms, ms),
    over100msPerSec: perSec(frames.over100ms, ms),
    forcedLayoutMsPerSec: forcedKnown ? perSec(forcedLayoutMs, ms) : null,
  });
  return {
    stop: run.stop, mode: autoplayLabel(run.mode, run.combat), combat: run.combat, attack: run.attack, nav: run.nav, throttle: inp.throttle, turnOnAt: Math.round(run.turnOnAt), turnOnCallMs: Math.round(run.turnOnCallMs),
    window: { start: Math.round(w.t0), end: Math.round(w.t1) },
    startUsed: inp.startUsed ?? null,
    teleportStatus: (teleport ? 'detected' : check.samples === 0 ? 'unknown' : 'none') as 'detected' | 'unknown' | 'none',
    teleport: teleport ? { ...teleport, at: Math.round(teleport.at), afterTurnOnMs: Math.round(teleport.afterTurnOnMs), reason: verdict?.reason ?? null, exit: verdict?.exit ?? 0 } : null,
    death: death ? { ...death, at: Math.round(death.at), afterTurnOnMs: Math.round(death.afterTurnOnMs) } : null,
    invalidity,
    combatStats: combat,
    combatWarning: combatWarn,
    teleportCheck: { positionSamples: check.samples, maxSampleGapMs: check.maxGapMs, loginCompleteEvents: lcInWindow.length },
    statsWindow: { start: Math.round(w.t0), end: Math.round(end), afterTurnOnMs: Math.round(statsWindowMs), lengthMs: Math.round(phaseWindowMs), cutAtTeleport: teleport !== null && teleportCut <= deathCut, cutAtDeath: death !== null && deathCut < teleportCut },
    turnOn: { windowMs: TURN_ON_WINDOW_MS, shownWindowMs: Math.round(turnOnWindowMs), longTasks: tasks, longAnimationFrames: loafs },
    longTasksOver50: { minMs: LONG_TASK_MIN_MS, tasks: bigTasks },
    spans,
    tourTotalMs: spans['ap:tour'].totalMs,
    perSecond: rate(phaseWindowMs),
    frameStats: { source: 'rAF gaps of the autoplay phase (the interval between animation frames, page clock)', ...frames },
    routineParts: routinePartStats(rows),
    ribbonGraph: { thresholdMs: RIBBON_GRAPH_THRESHOLD_MS, ...ribbonGraphShare(rows) },
    ribbonStepAlone: { thresholdMs: RIBBON_GRAPH_THRESHOLD_MS, ...ribbonStepShare(rows) },
    droppedMeasures: inp.dropped,
    spanStatsNote: Object.values(inp.dropped).some((n) => n > 0) ? 'span percentiles are over the FIRST samples of each span that hit the cap (droppedMeasures); the frame sums and the share lines are complete' : null,
    frameRows: rows.length,
    framesWithoutApSums: rows.filter((r) => r.ap.length === 0).length,
  };
}

/** The base fields of the hitch report, in file order: `renderer` is a required one. A run without --autoplay writes exactly these keys. */
export interface HitchReportBase {
  startedAt: string;
  renderer: unknown;
  /** How the browser profile was provided (`persistent` | `temp` | `attached`): a mode only, never a path (the repo is public). Warm and cold profiles measure differently. */
  profile?: { mode: 'persistent' | 'temp' | 'attached' };
  invalid: { reason: string; kind?: string; stops?: string[] } | null;
  measureWindow: unknown; sessionEvents: unknown; loginCompleteTimeouts: unknown; phaseAttribution: unknown; frameAttribution: unknown; profileMapping: unknown;
  profileClockOffsetMs: unknown; endTimeInBracket: unknown; profileSamplesClamped: unknown; profilerStartMs: unknown; settleMs: unknown; startBracket: unknown;
  stopBracket: unknown; profileStartAnchorDeltaMs: unknown; phaseChanges: unknown; stops: unknown; minMs: unknown; run: unknown; steady: unknown; yaw: unknown;
  throttle: unknown; drawDistance: unknown; pinAdapt: unknown; eval: unknown; url: unknown; summaries: unknown; arrive: unknown; arriveCadence: unknown;
  arriveCoveredCadence: unknown; coverSplit: unknown; path: unknown; longTasks: unknown; report: unknown; progs: unknown;
}

/** The hitch report object (what hitch-probe writes), with the auto-play keys added only when a mode was requested. Every base key is written out here, so a dropped one shows in a test. */
export function assembleHitchReport<R>(p: HitchReportBase, mode: AutoplayLabel | null, reports: R, requiredState?: unknown) {
  const base: HitchReportBase = {
    startedAt: p.startedAt, renderer: p.renderer, invalid: p.invalid, measureWindow: p.measureWindow, sessionEvents: p.sessionEvents, loginCompleteTimeouts: p.loginCompleteTimeouts,
    phaseAttribution: p.phaseAttribution, frameAttribution: p.frameAttribution, profileMapping: p.profileMapping, profileClockOffsetMs: p.profileClockOffsetMs,
    endTimeInBracket: p.endTimeInBracket, profileSamplesClamped: p.profileSamplesClamped, profilerStartMs: p.profilerStartMs, settleMs: p.settleMs, startBracket: p.startBracket,
    stopBracket: p.stopBracket, profileStartAnchorDeltaMs: p.profileStartAnchorDeltaMs, phaseChanges: p.phaseChanges, stops: p.stops, minMs: p.minMs, run: p.run,
    steady: p.steady, yaw: p.yaw, throttle: p.throttle, drawDistance: p.drawDistance, pinAdapt: p.pinAdapt, eval: p.eval, url: p.url, summaries: p.summaries,
    arrive: p.arrive, arriveCadence: p.arriveCadence, arriveCoveredCadence: p.arriveCoveredCadence, coverSplit: p.coverSplit, path: p.path, longTasks: p.longTasks,
    report: p.report, progs: p.progs,
  };
  // `requiredState` ({ before, after, applied }, tools/lib/required-state.ts) only when --require was given, so a run without it keeps exactly the old keys.
  const withProfile = p.profile ? { ...base, profile: p.profile } : base;
  return withAutoplayKeys(requiredState === undefined ? withProfile : { ...withProfile, requiredState }, mode, reports);
}
