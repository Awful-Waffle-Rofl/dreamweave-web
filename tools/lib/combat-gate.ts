/**
 * The combat variant of a crowd scenario (`population.combat: true`, scenario `ml-fight-replay-combat`): the crowd FIGHTS the character for the whole measurement.
 *
 * Why it needs its own gate. perf-ablate refuses a run whose crowd moved (crowd-spawn's judgeStationarity), which is right for a standing crowd and wrong for a fighting pack: a
 * pack that attacks moves by design. A combat scenario therefore opts out of THAT refusal (and only that one: the pins, the restore check, the control and the vacuous rules stay)
 * and is held to this gate instead, which asks the opposite question: did a fight really happen throughout the run, or did the pack fail to aggro and the run measure a standing crowd under a
 * combat label? A slice with too few creatures in melee range, or a pack whose base slices say (almost) nothing, refuses the run (exit 3), so a combat number is never a standing number.
 * It also keeps the SIZE half of the stationarity gate, which a moving pack must not lose: an empty crowd at the start, a start count that is not the scenario's expected count, a member gone
 * by the end, or a slice that read fewer members than the run started with, refuses the run too (a 9-creature fight must not be reported as the 49-creature one).
 *
 * The commands (all admin commands of the LOCAL server; ACE handler paths are cited in perf-lab/ml-fight-replay-notes.md):
 *   COMBAT_PREP     sent before the teleport and the spawn: `@attackable off` (the pack is created standing and ignores the character while the spawn step walks the character from
 *                   stand to stand, exactly as for the standing replay) and `@god` (survival: level 999, vitals about 94k, defence skills far above any monster's attack skill).
 *   COMBAT_START    sent after the spawn step, before the pins: `@attackable on`, the moment the fight starts.
 *   COMBAT_RESTORE  sent by perf-crowd-restore (--restore) before its own `@attackable on` and realm 0: `@ungod`.
 */
import type { SliceRecord } from './perf-ablate-lib.ts';

// Structural types, not crowd-spawn's own: this file stays free of crowd-spawn (the wiring scan in tests/verify-perf-crowd-spawn.ts lists exactly the tools that import it and need the local-target guard).
/** The part of crowd-spawn's CrowdSnapshot the gate reads: the members' world x / z. */
export interface CombatSnapshot { members: ReadonlyArray<{ x: number; z: number }> }
/** The part of crowd-spawn's StationarityVerdict the gate records. */
export interface CombatStanding { maxMoveM: number; startCount: number; endCount: number; missing: readonly number[] }

/**
 * The same tolerance as crowd-spawn's maxMissingPlanned (kept here so this file stays free of crowd-spawn): max(1, floor(3 percent)) expected creatures may be missing.
 * Owner ruling 2026-12-09: about 2 percent missing does NOT invalidate a run. The ruling is GENERAL, not density-only, so it applies to every combat scenario with an expected count, spawn crowds included
 * (tests/verify-perf-ablate.ts pins that on purpose: 6 of 7 passes, 5 of 7 refuses).
 */
export const combatMaxMissing = (planned: number): number => Math.max(1, Math.floor((planned * 3) / 100));

export const COMBAT_PREP: readonly string[] = ['@attackable off', '@god'];
export const COMBAT_START: readonly string[] = ['@attackable on'];
export const COMBAT_RESTORE: readonly string[] = ['@ungod'];

/**
 * A creature counts as engaged when its origin is within this many metres (horizontal) of the character's. Melee reach is the two bodies' radii plus the weapon's reach: the largest
 * creature of the ml pack (body radius 1.73 m, crowd scenario notes) attacks from about 2.5 m, so 4 m catches every attacker with margin and nothing that is merely standing near.
 * [?] a first live run tunes it: ablate.json records every slice's engaged count and the nearest member's distance.
 */
export const COMBAT_ENGAGE_M = 4;

/**
 * The fewest creatures that must stand within COMBAT_ENGAGE_M at the end of EVERY slice for the pack to count as fighting. The standing x1 layout holds 2 spots within 4 m of the character
 * (3.59 and 3.90 m of the 49 planned stands; a test pins it) and the x2 layout holds 1 (98 stands), so a pack that never aggroed can reach 2 and never 5; a fight surrounds the character (the live run on ab41b228 read at
 * least 9 in every slice [obs combat gate log line, ml-fight-replay-combat-ab41b228-r1.log]). Beside it the chat check stays, judged over the run (COMBAT_CHAT_RULE_TEXT).
 */
export const COMBAT_MIN_ENGAGED = 5;

/**
 * The chat check is a statement about the RUN, not about every 4 s slice. A real fight appends its lines in bursts: across the 705 slices of 19 recorded density combat runs (every slice with at
 * least 6 creatures within 4 m and 194-241 frames, so the page was running) 23 slices (3.3 percent; 11 of 441 base slices, 2.5 percent) appended no line at all, in base and ablation slices
 * alike, scattered rather than a fight that ended. With 24 base slices a "no base slice may read 0" rule therefore refuses about 46 percent of healthy runs (1 - 0.975^24); 8 of those 19 runs
 * failed on exactly that reason alone (observed 42 percent). [obs ablate.json + records.json of the 19 runs under the perf-lab runs directory, meter chat-append, frames per slice]
 * The run-level form: the median base slice must carry at least COMBAT_MIN_MEDIAN_LINES lines (the lowest median of those runs was 9; an idle pack reads 0 everywhere), and at most
 * COMBAT_MAX_SILENT_FRACTION of the base slices may read 0 (worst recorded run: 3 of 24, 12.5 percent; a pack that stopped fighting reads 0 for the rest of the run and exceeds it).
 * [?] the thresholds below come from those 19 runs; a retuning reads baseLinesMedian, baseSilentSlices, baseSilentRunMax, baseTailMedian and armLinesMedian in ablate.json (tests/fixtures/combat-gate-runs.json pins the runs).
 */
export const COMBAT_MIN_MEDIAN_LINES = 3;
export const COMBAT_MAX_SILENT_FRACTION = 0.25;
/**
 * A silent FRACTION cannot see WHERE the silence is: 6 silent base slices at the end of a 24-slice run (a pack that stopped swinging while still standing within 4 m, which the engagement
 * check cannot see) would pass 25 percent, and the ablation arms in that stretch would be compared with a fighting base. Two run-end rules close that: no more than COMBAT_MAX_SILENT_RUN base
 * slices in a row may read 0 (worst recorded: 3, dmc3's start-up lull), and the median of the last third of the base slices must still reach COMBAT_MIN_MEDIAN_LINES (lowest recorded last-third
 * median: 6.5). The tail rule applies from COMBAT_TAIL_MIN_BASE (10) base slices up: at 6-9 base slices the last third is only 2-3 slices and a resampling of the recorded base slices falsely refused about 0.5 percent of healthy runs there (review of the fixture, iid resampling); the median and the silent allowance still cover short runs.
 */
export const COMBAT_MAX_SILENT_RUN = 4;
export const COMBAT_TAIL_MIN_BASE = 10;
/**
 * Ablation arms are judged too: an arm that silences or stalls the fight (positions stale, engaged still read) would otherwise be compared with a fighting base and look like a win. Per arm the
 * MEDIAN of its slices must reach COMBAT_MIN_MEDIAN_LINES; the silent fraction is NOT applied per arm (an arm has 8-12 slices, too few for it; recorded arms were silent 12 of 264 slices, 4.5 percent,
 * scattered). `chat.append.off` is exempt: it reads 0 by design (tools/lib/ablations.ts CHAT_APPEND_NAME, pinned by a test).
 */
export const COMBAT_CHAT_EXEMPT_ARM = 'chat.append.off';
/** Pure: how many base slices may read 0 lines (floor, so 1 to 3 base slices tolerate none). */
export const combatMaxSilent = (baseSlices: number): number => Math.floor(baseSlices * COMBAT_MAX_SILENT_FRACTION);
/** The chat rule in words, for the scenario notes, the CLI notes and the doc comments (one string, so they cannot drift from the constants). */
export const COMBAT_CHAT_RULE_TEXT = `a fight that keeps talking: base-slice chat median at least ${COMBAT_MIN_MEDIAN_LINES} lines, at most ${COMBAT_MAX_SILENT_FRACTION * 100} percent of base slices silent and no more than ${COMBAT_MAX_SILENT_RUN} in a row, the last third of the base slices still at that median, and every ablation arm's median at least ${COMBAT_MIN_MEDIAN_LINES} (chat.append.off exempt)`;

/** Pure: the median of a list (null for an empty one). */
function medianOf(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b); const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** What one slice's end read saw. */
export interface CombatProbe { members: number; engaged: number; nearestM: number | null }

/** Pure: how many crowd members stand within `rangeM` of `at` (world metres), and how near the nearest is. */
export function probeCombat(snap: CombatSnapshot | null, at: { wx: number; wz: number }, rangeM: number = COMBAT_ENGAGE_M): CombatProbe {
  const members = snap?.members ?? [];
  let engaged = 0; let nearest: number | null = null;
  for (const m of members) {
    const d = Math.hypot(m.x - at.wx, m.z - at.wz);
    if (nearest === null || d < nearest) nearest = d;
    if (d <= rangeM) engaged++;
  }
  return { members: members.length, engaged, nearestM: nearest };
}

export interface CombatVerdict {
  /** The run is judged as a fight (always true here: the key exists only for a combat scenario, so a standing run's ablate.json is unchanged). */
  mode: 'combat';
  ok: boolean;
  rangeM: number;
  slices: number;
  /** Per slice, in schedule order: creatures engaged at the slice's end, and the chat lines appended in it (null in a slice whose meter did not answer). */
  engaged: number[];
  lines: Array<number | null>;
  engagedMin: number;
  /** The members read at the start and at the end (the stationarity gate's own counts), and the fewest read at the end of any slice. Null without a start reading. */
  startCount: number | null;
  endCount: number | null;
  membersMin: number | null;
  /** Fewest chat lines in any BASE slice (an ablation slice of chat.append.off reads 0 by design). Null when no base slice answered. */
  baseLinesMin: number | null;
  /** Median chat lines over the answering base slices, how many of them read 0, and how many may (combatMaxSilent). Null / 0 when no base slice answered. */
  baseLinesMedian: number | null;
  baseSilentSlices: number;
  baseSilentAllowed: number;
  /** Longest run of consecutive silent base slices, and the median of the last third of the base slices (null below COMBAT_TAIL_MIN_BASE base slices). */
  baseSilentRunMax: number;
  baseTailMedian: number | null;
  /** Median chat lines per ablation arm (chat.append.off excluded). */
  armLinesMedian: Record<string, number>;
  /** The standing-crowd gate's own reading, recorded and NOT enforced: how far the pack moved over the run (a fight moves it). */
  movedM: number | null;
  /** Found at the start / planned (the scenario's expected count), so a tolerated shortfall is on record. */
  found: number | null;
  planned: number | null;
  reasons: string[];
}

/**
 * Pure: judge the recorded slices. A slice without a probe answer is a failure of the run, never a pass. `expected` is the scenario's own crowd size (the sum of population.expect.byWcid),
 * when it has one: the start count must equal it.
 */
export function judgeCombat(records: readonly SliceRecord[], standing: CombatStanding | null, rangeM: number = COMBAT_ENGAGE_M, expected?: number): CombatVerdict {
  const probes = records.map((r) => r.probe as CombatProbe | undefined);
  const engaged = probes.map((p) => (p && Number.isFinite(p.engaged) ? p.engaged : 0));
  const lines = records.map((r) => { const v = r.meters?.['chat-append']?.lines; return typeof v === 'number' && Number.isFinite(v) ? v : null; });
  const reasons: string[] = [];
  if (records.length === 0) reasons.push('no slice was recorded');
  const unprobed = probes.filter((p) => !p).length;
  if (unprobed) reasons.push(`${unprobed} slice(s) have no combat probe reading`);
  // The size half of the stationarity gate (the moving half is the point of a fight and is not enforced).
  const start = standing ? standing.startCount : null;
  if (standing === null) reasons.push('no crowd reading at the start, so the crowd size could not be judged');
  else {
    if (standing.startCount === 0) reasons.push('the crowd was empty at the start (nothing to fight)');
    else if (expected !== undefined && (standing.startCount > expected || expected - standing.startCount > combatMaxMissing(expected))) reasons.push(`the crowd had ${standing.startCount} member(s) at the start, the scenario expects ${expected} (at most ${combatMaxMissing(expected)} missing are tolerated)`);
    if (standing.missing.length > 0) reasons.push(`${standing.missing.length} crowd member(s) gone by the end of the run (${standing.startCount} at the start, ${standing.endCount} at the end)`);
  }
  const memberCounts = probes.flatMap((p) => (p && Number.isFinite(p.members) ? [p.members] : []));
  const membersMin = memberCounts.length ? Math.min(...memberCounts) : null;
  if (start !== null && start > 0 && membersMin !== null && membersMin < start) {
    reasons.push(`${memberCounts.filter((n) => n < start).length} slice(s) read fewer than the ${start} members the run started with (fewest ${membersMin})`);
  }
  const idle = engaged.filter((n) => n < COMBAT_MIN_ENGAGED).length;
  if (idle) reasons.push(`${idle} of ${records.length} slice(s) ended with fewer than ${COMBAT_MIN_ENGAGED} creatures within ${rangeM} m of the character (fewest ${Math.min(...engaged)}; the standing layouts hold at most 2 there, x1 2 and x2 1): the pack is not fighting (did it aggro? is @attackable on?)`);
  const baseLines = records.flatMap((r, i) => (r.step.kind === 'base' ? [lines[i]] : []));
  const baseAnswered = baseLines.filter((n): n is number => n !== null);
  let median: number | null = null; let allowed = 0; let runMax = 0; let tailMedian: number | null = null;
  if (baseAnswered.length === 0) reasons.push('no base slice answered the chat-append meter, so combat chat could not be seen');
  else {
    const silent = baseAnswered.filter((n) => n === 0).length;
    median = medianOf(baseAnswered);
    allowed = combatMaxSilent(baseAnswered.length);
    for (let i = 0, run = 0; i < baseAnswered.length; i++) { run = baseAnswered[i] === 0 ? run + 1 : 0; if (run > runMax) runMax = run; }
    if (baseAnswered.length >= COMBAT_TAIL_MIN_BASE) tailMedian = medianOf(baseAnswered.slice(baseAnswered.length - Math.ceil(baseAnswered.length / 3)));
    if (median! < COMBAT_MIN_MEDIAN_LINES) reasons.push(`the median base slice appended ${median} chat line(s), fewer than ${COMBAT_MIN_MEDIAN_LINES}: a fight that says (almost) nothing is not the fight being measured`);
    if (silent > allowed) reasons.push(`${silent} of ${baseAnswered.length} base slice(s) appended no chat line (at most ${allowed} tolerated: a fight has quiet 4 s gaps between bursts, a pack that stopped fighting does not recover): the fight did not keep going`);
    if (runMax > COMBAT_MAX_SILENT_RUN) reasons.push(`${runMax} base slices in a row appended no chat line (at most ${COMBAT_MAX_SILENT_RUN} tolerated): the fight stopped for a stretch`);
    if (tailMedian !== null && tailMedian < COMBAT_MIN_MEDIAN_LINES) reasons.push(`the last third of the base slices has a median of ${tailMedian} chat line(s), fewer than ${COMBAT_MIN_MEDIAN_LINES}: the fight stopped before the run ended`);
  }
  // Ablation arms: per-arm median (see COMBAT_CHAT_EXEMPT_ARM).
  const armLines = new Map<string, number[]>();
  records.forEach((r, i) => {
    const arm = r.step.ablation;
    if (r.step.kind === 'base' || !arm || arm === COMBAT_CHAT_EXEMPT_ARM || lines[i] === null) return;
    (armLines.get(arm) ?? armLines.set(arm, []).get(arm)!).push(lines[i] as number);
  });
  const armLinesMedian: Record<string, number> = {};
  for (const [arm, xs] of armLines) {
    const m = medianOf(xs)!; armLinesMedian[arm] = m;
    if (m < COMBAT_MIN_MEDIAN_LINES) reasons.push(`ablation arm ${arm}: the median slice appended ${m} chat line(s), fewer than ${COMBAT_MIN_MEDIAN_LINES}: the arm did not measure a fight`);
  }
  return {
    mode: 'combat', ok: reasons.length === 0, rangeM, slices: records.length, engaged, lines,
    engagedMin: engaged.length ? Math.min(...engaged) : 0, startCount: start, endCount: standing ? standing.endCount : null, membersMin,
    baseLinesMin: baseAnswered.length ? Math.min(...baseAnswered) : null, baseLinesMedian: median, baseSilentSlices: baseAnswered.filter((n) => n === 0).length, baseSilentAllowed: allowed, baseSilentRunMax: runMax, baseTailMedian: tailMedian, armLinesMedian,
    movedM: standing ? standing.maxMoveM : null, found: start, planned: expected ?? null, reasons,
  };
}
