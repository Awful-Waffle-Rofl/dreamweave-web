/**
 * AUTO-PLAY.jump-bench - the jump bench's pure core (design stage 2, "flat bench"): which jumps a matrix is, how one jump is
 * judged against its plan, which term of the formulas a failure points at, and the loop that runs the matrix against a host.
 * Nothing here reads a clock, the DOM, the page or the shard: the clock, the sleeps and every command are INJECTED (`BenchHost`),
 * so the whole matrix runs in a test on a simulated clock. tools/playtest/jump-bench.ts is the live host.
 *
 * The verdict (owner rules, 2026-12-20). A body slides after it touches down on flat ground, so the touchdown is judged where the feet
 * FIRST met the ground, against the planned touchdown, never against the rest after the slide:
 *   - the touchdown is within `touchdownM` (0.3 m) horizontally of the plan,
 *   - the peak height is within `peakM` (0.2 m) of the plan, and
 *   - the charge was standing, as planned.
 * The slide (`slideM`) is a measurement per mode and speed: it is recorded and never graded.
 *
 * The plan is the formulas' own (jumpCalc: modeVelocity, launchUp, G), taken at the stats the launch itself read (the skill with the stamina
 * applied, the burden, the run rate) and the power the jump was ASKED for, from the spot the body left the ground along the heading the
 * bench faced. The power the controller really released at is then a measured input, not part of the plan, so a release that came a
 * frame late shows as a power error and a peak error together, and the failure points at "timing".
 *
 * The flat bench plans a flight over level ground (touchdown z = launch z); it is not a planner for slopes.
 */
import { JUMP_MODES, launchUp, modeVelocity, type JumpMode, type JumpStats } from './jumpCalc.js';
import { coastDistance } from '../player/LandingCoast.js';
import type { JumpPoint, JumpRecord } from './jumpDrive.js';

/** ACE PhysicsGlobals.Gravity, m/s^2. */
const G = 9.8;
/** The body's height, m (jumpPlan.BODY_HEIGHT_M: a jump's head needs this much more room than its feet). */
export const BODY_HEIGHT_M = 1.8;

// ---------------------------------------------------------------------------------------------------------------------------------
// Modes and the matrix

/** `F-run`, `BL-walk`, ... and `up` for the standing jump straight up. */
export const modeKey = (m: JumpMode): string => (m.dir === 'none' ? 'up' : `${m.dir}-${m.pace}`);

export function modeFromKey(key: string): JumpMode | null {
  return JUMP_MODES.find((m) => modeKey(m) === key) ?? null;
}

/** The 17 mode keys, in the matrix order (eight directions running, eight walking, then straight up). */
export const ALL_MODE_KEYS: readonly string[] = JUMP_MODES.map(modeKey);

/** The jump's horizontal launch speed in a mode at a run rate, m/s. */
export function modeSpeed(mode: JumpMode, runRate: number): number {
  const v = modeVelocity(mode, runRate);
  return Math.hypot(v.side, v.forward);
}

export const POWERS_FULL: readonly number[] = Object.freeze([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0]);
export const SKILLS_FULL: readonly number[] = Object.freeze([50, 150, 300, 600, 1500]);

/** A first watched round: one skill, five modes that cover the four kinds of launch (run, walk, backward, sidestep, straight up), three powers: 15 jumps. */
export const QUICK = Object.freeze({
  skills: [150] as readonly number[],
  modes: ['F-run', 'F-walk', 'B-run', 'L-run', 'up'] as readonly string[],
  powers: [0.3, 0.6, 1.0] as readonly number[],
});

export interface MatrixSpec { skills: readonly number[]; modes: readonly string[]; powers: readonly number[] }
export interface MatrixCell { key: string; skill: number; mode: JumpMode; modeKey: string; power: number }

/** `150|F-run|0.3`: the row's identity (a resume skips the keys already in rows.jsonl). */
export const cellKey = (skill: number, mk: string, power: number): string => `${skill}|${mk}|${power.toFixed(2)}`;

/** The cells in run order: skill outer, then mode, then power ascending. Unknown mode keys throw (a typo must not silently run less). */
export function matrixCells(spec: MatrixSpec): MatrixCell[] {
  const out: MatrixCell[] = [];
  for (const mk of spec.modes) if (!modeFromKey(mk)) throw new Error(`unknown jump mode "${mk}" (known: ${ALL_MODE_KEYS.join(', ')})`);
  for (const power of spec.powers) if (!(power > 0 && power <= 1)) throw new Error(`power ${power} is not in (0, 1]`);
  for (const skill of spec.skills) {
    for (const mk of spec.modes) {
      for (const power of spec.powers) out.push({ key: cellKey(skill, mk, power), skill, mode: modeFromKey(mk)!, modeKey: mk, power });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The plan

export interface BenchTolerances {
  /** The touchdown against the plan, m horizontally. */
  touchdownM: number;
  /** The peak height against the plan, m. */
  peakM: number;
  /** The power released against the power asked for; over this the failure points at the release timing. */
  powerTol: number;
  /** The horizontal launch velocity against the formula, m/s; over this the failure points at the speed term. */
  speedTolMps: number;
  /** The upward launch velocity against the formula at the power used, m/s; over this the failure points at the height formula. */
  upTolMps: number;
  /** How far the body may move between the press and the release for the charge to count as standing, m. */
  chargeDriftM: number;
}

export const DEFAULT_TOLERANCES: BenchTolerances = Object.freeze({ touchdownM: 0.3, peakM: 0.2, powerTol: 0.02, speedTolMps: 0.05, upTolMps: 0.05, chargeDriftM: 0.2 });

/** What the plan needs of the character: the stats the launch read. */
export type PlanStats = Pick<JumpStats, 'jumpSkill' | 'burden' | 'runRate'>;

export interface FlightPlan {
  power: number;
  /** The launch velocity the formulas give, player-local m/s. */
  local: { side: number; forward: number; up: number };
  /** Seconds from the launch to the touchdown on level ground. */
  flightS: number;
  /** The highest point above the launch feet, m. */
  peakM: number;
  /** The horizontal launch speed, m/s. */
  speedMps: number;
  /** The first contact, agent global metres (z = the launch z: level ground). */
  touch: JumpPoint;
  /** How far the landing's coast carries the body on, m (the slide the formulas expect: informational, never graded). */
  coastM: number;
}

/** A compass heading, degrees (0 = north = +y, 90 = east = +x), as the unit vectors of ahead and to the right. */
function frameOf(headingDeg: number): { fx: number; fy: number; rx: number; ry: number } {
  const h = (headingDeg * Math.PI) / 180;
  return { fx: Math.sin(h), fy: Math.cos(h), rx: Math.cos(h), ry: -Math.sin(h) };
}

/** The flat-ground flight of `mode` released at `power`, from `origin` facing `headingDeg`. */
export function planFlight(mode: JumpMode, power: number, stats: PlanStats, origin: JumpPoint, headingDeg: number): FlightPlan {
  const full: JumpStats = { ...stats, chargeSeconds: 1 };
  const v = modeVelocity(mode, stats.runRate);
  const up = launchUp(full, power);
  const flightS = (2 * up) / G;
  const f = frameOf(headingDeg);
  const dist = { fwd: v.forward * flightS, side: v.side * flightS };
  const speed = Math.hypot(v.side, v.forward);
  return {
    power, local: { side: v.side, forward: v.forward, up }, flightS, peakM: (up * up) / (2 * G), speedMps: speed,
    touch: { x: origin.x + f.fx * dist.fwd + f.rx * dist.side, y: origin.y + f.fy * dist.fwd + f.ry * dist.side, z: origin.z },
    coastM: coastDistance(speed),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The verdict

export type RowStatus = 'pass' | 'fail' | 'error' | 'skipped';

/** The terms a failure can point at (the order they are tried in is the order of this list). */
export const TERM = Object.freeze({
  keyOrder: 'key order',
  timing: 'timing',
  speed: 'speed term',
  height: 'height formula',
  flight: 'flight / contact',
});

/** What each term means, for the report. */
export const TERM_HELP: Readonly<Record<string, string>> = Object.freeze({
  [TERM.keyOrder]: 'the charge was not a standing one (a direction key was down before the charge was seen, or the body moved during it)',
  [TERM.timing]: 'the power released differs from the power asked for (the release frame, the power bar, the frame rate)',
  [TERM.speed]: 'the launch velocity differs from get_state_velocity / modeVelocity for the keys and the run rate',
  [TERM.height]: 'the upward launch speed or the peak differs from the height formula at the power used',
  [TERM.flight]: 'the launch inputs were right and the touchdown was still off: flight time, the contact frame or the collision world',
});

export interface Judgement {
  status: 'pass' | 'fail' | 'error';
  /** Why a row is an error (no usable record), or the readings behind a failure. */
  reasons: string[];
  terms: string[];
  standing: boolean | null;
  /** The touchdown against the planned touchdown, m horizontally and in z (z is a measurement, not graded). */
  touchErrM: number | null;
  touchDz: number | null;
  /** The measured peak above the launch feet and the plan's, m; and their difference (actual minus planned). */
  peakM: number | null;
  plannedPeakM: number | null;
  peakErrM: number | null;
  powerUsed: number | null;
  powerErr: number | null;
  speedMps: number | null;
  speedErrMps: number | null;
  upErrMps: number | null;
  /** The slide from the touchdown to the rest, m: a measurement, never graded. */
  slideM: number | null;
  plan: FlightPlan | null;
}

const horiz = (a: JumpPoint, b: JumpPoint): number => Math.hypot(a.x - b.x, a.y - b.y);

const EMPTY: Judgement = Object.freeze({
  status: 'error', reasons: [], terms: [], standing: null, touchErrM: null, touchDz: null, peakM: null, plannedPeakM: null, peakErrM: null, powerUsed: null,
  powerErr: null, speedMps: null, speedErrMps: null, upErrMps: null, slideM: null, plan: null,
});

/**
 * One recorded jump against its plan. Pure. `mode`, `power` and `headingDeg` are what the bench asked for and faced; everything else is the
 * record's own numbers.
 */
export function judgeJump(rec: JumpRecord, ask: { mode: JumpMode; power: number; headingDeg: number }, tol: BenchTolerances = DEFAULT_TOLERANCES): Judgement {
  const j: Judgement = { ...EMPTY, reasons: [], terms: [] };
  const l = rec.launch;
  const origin = l?.at ?? rec.posAtRelease;
  const standing = rec.standingAtPress === null ? null
    : rec.standingAtPress === true && l?.standing !== false && (!rec.posAtPress || !rec.posAtRelease || horiz(rec.posAtPress, rec.posAtRelease) <= tol.chargeDriftM);
  j.standing = standing;
  j.powerUsed = rec.powerUsed ?? rec.powerAtRelease;
  j.slideM = rec.slideM;

  // A charge that was never standing launched nothing the plan can be held to: a failure that says why, not an error.
  if (rec.standingAtPress === false && !l) {
    j.status = 'fail'; j.terms = [TERM.keyOrder]; j.reasons = [`the charge was not standing (${rec.attempts} attempt(s), outcome ${rec.outcome ?? 'running'})`];
    return j;
  }
  const td = rec.touchdown?.at ?? null;
  if (!l || !origin) { j.reasons.push(`no launch record (outcome ${rec.outcome ?? 'running'})`); return j; }
  if (!td) { j.reasons.push(`no touchdown seen (outcome ${rec.outcome ?? 'running'})`); return j; }
  if (rec.peakZ === null) { j.reasons.push('no peak height in the record (the drive saw no frame in the air)'); return j; }
  if (l.jumpSkill === undefined || l.burden === undefined || l.runRate === undefined) { j.reasons.push('the launch record lacks the skill, burden or run rate the plan needs'); return j; }

  const stats: PlanStats = { jumpSkill: l.jumpSkill, burden: l.burden, runRate: l.runRate };
  const plan = planFlight(ask.mode, ask.power, stats, origin, ask.headingDeg);
  j.plan = plan;
  j.touchErrM = horiz(td, plan.touch);
  j.touchDz = td.z - plan.touch.z;
  j.peakM = rec.peakZ - origin.z;
  j.plannedPeakM = plan.peakM;
  j.peakErrM = j.peakM - plan.peakM;
  j.powerErr = j.powerUsed === null ? null : j.powerUsed - ask.power;
  j.speedMps = Math.hypot(l.local.x, l.local.y);
  j.speedErrMps = Math.hypot(l.local.x - plan.local.side, l.local.y - plan.local.forward);
  const usedUp = launchUp({ ...stats, chargeSeconds: 1 }, j.powerUsed ?? ask.power);
  j.upErrMps = l.local.z - usedUp;

  const touchOk = j.touchErrM <= tol.touchdownM;
  const peakOk = Math.abs(j.peakErrM) <= tol.peakM;
  if (touchOk && peakOk && standing === true) { j.status = 'pass'; return j; }

  j.status = 'fail';
  if (standing !== true) {
    j.terms.push(TERM.keyOrder);
    j.reasons.push(standing === null ? 'no charge was seen' : 'the charge was not standing');
  }
  if (j.powerErr !== null && Math.abs(j.powerErr) > tol.powerTol) {
    j.terms.push(TERM.timing);
    j.reasons.push(`power released ${j.powerUsed!.toFixed(3)} against ${ask.power.toFixed(3)} asked (${j.powerErr >= 0 ? '+' : ''}${j.powerErr.toFixed(3)})`);
  }
  if (j.speedErrMps > tol.speedTolMps) {
    j.terms.push(TERM.speed);
    j.reasons.push(`launch speed ${j.speedMps.toFixed(2)} m/s against ${plan.speedMps.toFixed(2)} m/s from the formula (velocity off by ${j.speedErrMps.toFixed(2)} m/s)`);
  }
  if (Math.abs(j.upErrMps) > tol.upTolMps || (!peakOk && !j.terms.includes(TERM.timing))) {
    j.terms.push(TERM.height);
    j.reasons.push(`peak ${j.peakM.toFixed(2)} m against ${plan.peakM.toFixed(2)} m planned (${j.peakErrM >= 0 ? '+' : ''}${j.peakErrM.toFixed(2)}); upward launch speed off the formula by ${j.upErrMps.toFixed(2)} m/s`);
  }
  if (j.terms.length === 0 || (!touchOk && j.terms.every((t) => t === TERM.keyOrder))) {
    j.terms.push(TERM.flight);
    j.reasons.push(`touchdown ${j.touchErrM.toFixed(2)} m off the plan with the launch inputs right`);
  } else if (!touchOk) {
    j.reasons.push(`touchdown ${j.touchErrM.toFixed(2)} m off the plan`);
  }
  return j;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The rows

export interface BenchRow {
  key: string;
  skill: number;
  /** The Jump skill read back after it was set (null: unreadable). */
  skillRead: number | null;
  mode: string;
  power: number;
  status: RowStatus;
  reasons: string[];
  terms: string[];
  standing: boolean | null;
  touchErrM: number | null;
  touchDz: number | null;
  peakM: number | null;
  plannedPeakM: number | null;
  peakErrM: number | null;
  powerUsed: number | null;
  speedMps: number | null;
  slideM: number | null;
  /** The bench clock when the row ended, ms. */
  at: number;
  /** The drive's record, when there was one. */
  record: JumpRecord | null;
}

function rowOf(cell: MatrixCell, skillRead: number | null, at: number, status: RowStatus, reasons: string[], j: Judgement | null, record: JumpRecord | null): BenchRow {
  return {
    key: cell.key, skill: cell.skill, skillRead, mode: cell.modeKey, power: cell.power, status, reasons, terms: j?.terms ?? [], standing: j?.standing ?? null,
    touchErrM: j?.touchErrM ?? null, touchDz: j?.touchDz ?? null, peakM: j?.peakM ?? null, plannedPeakM: j?.plannedPeakM ?? null, peakErrM: j?.peakErrM ?? null,
    powerUsed: j?.powerUsed ?? null, speedMps: j?.speedMps ?? null, slideM: j?.slideM ?? null, at, record,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The loop

/** The body as the bench sees it between jumps. */
export interface BenchBody {
  x: number; y: number; z: number;
  /** Compass degrees, 0 = north, 90 = east. */
  headingDeg: number;
  onGround: boolean;
  dead: boolean;
}

/** What the loop needs of the world; the live tool implements it over the page, a test over a fake. */
export interface BenchHost {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The Jump skill now (the buffed / current value the launch reads), or null when it cannot be read. */
  jumpSkill(): Promise<number | null>;
  /** Appraise yourself, then `@modifyskill Jump <delta>` (the server's command acts on the LAST APPRAISED creature). */
  modifySkill(delta: number): Promise<void>;
  /** `@heal` and a full stamina. */
  restore(): Promise<void>;
  /** Send the pad's `@teleloc` (it may not set the heading). */
  teleportToPad(): Promise<void>;
  /** Face a compass heading in the client. */
  face(headingDeg: number): Promise<void>;
  body(): Promise<BenchBody | null>;
  /** One driven jump; resolves with the record when the body is at rest. Rejects when the page refused. */
  jump(mode: JumpMode, power: number): Promise<JumpRecord>;
  /** Let go of everything a hung jump holds (optional). */
  abortJump?(): Promise<void>;
}

export interface BenchPad {
  headingDeg: number;
  /** How far from the start the body may fly and slide on level ground, m (every side: the start is the middle of the pad). */
  halfExtentM: number;
  /** The lowest ceiling over the pad, m above the floor; null = open sky. */
  ceilingM: number | null;
}

export interface BenchTiming {
  pollMs: number;
  /** After each `@teleloc`, before the first body read, ms. */
  teleportWaitMs: number;
  /** How long the body may take to be back on the start, on the ground and still, ms. */
  settleTimeoutMs: number;
  /** The body counts as still when it moved less than this over `settleHoldMs`, m/s. */
  settleSpeedMps: number;
  settleHoldMs: number;
  /** How close to the start the body must be, m; and how close to the heading, degrees. */
  startTolM: number;
  headingTolDeg: number;
  /** `@teleloc` tries per jump before the row is an error. */
  teleportAttempts: number;
  /** One jump may take this long (a hung drive ends the row, never the run), ms. */
  jumpTimeoutMs: number;
  /** A pause between jumps for a watched round, ms. */
  pauseMs: number;
  /** After the Jump skill is set, before it is read back, ms. */
  skillSettleMs: number;
}

export const DEFAULT_TIMING: BenchTiming = Object.freeze({
  pollMs: 100, teleportWaitMs: 1500, settleTimeoutMs: 12_000, settleSpeedMps: 0.1, settleHoldMs: 400, startTolM: 0.5, headingTolDeg: 1.5, teleportAttempts: 2,
  jumpTimeoutMs: 30_000, pauseMs: 0, skillSettleMs: 600,
});

export interface BenchOptions {
  matrix: MatrixSpec;
  pad: BenchPad;
  tol?: BenchTolerances;
  timing?: Partial<BenchTiming>;
  /** Keys already measured (a resume): a cell in this set is not run again. */
  done?: ReadonlySet<string>;
  /** Refill health and stamina before every jump (default) or once per skill. */
  refill?: 'jump' | 'skill';
  /** Stop after this many errors in a row (default 6): a dead page or a wrong pad is not worth an hour of timeouts. */
  maxConsecutiveErrors?: number;
  /** Each row as it ends (the tool appends it to rows.jsonl). */
  onRow?: (row: BenchRow) => void;
  onProgress?: (p: BenchProgress) => void;
}

export interface BenchProgress {
  index: number;
  total: number;
  cell: MatrixCell;
  /** `running` before the jump, then the row's status. */
  phase: 'running' | RowStatus;
}

export interface BenchResult {
  rows: BenchRow[];
  /** Why the run ended early, or null when the matrix was finished. */
  aborted: string | null;
  /** The Jump skill before the bench, and what it was put back to (null: not read, or not changed). */
  skillBefore: number | null;
  skillRestoredTo: number | null;
  /** The pad's start as the first settle found it (agent global metres). */
  start: JumpPoint | null;
}

/** A promise raced against a sleep on the injected clock: a hung call ends the row, not the run. */
async function withTimeout<T>(p: Promise<T>, ms: number, sleep: (ms: number) => Promise<void>): Promise<{ ok: true; value: T } | { ok: false; timedOut: true } | { ok: false; error: string }> {
  let timer: Promise<'timeout'> | null = sleep(ms).then(() => 'timeout' as const);
  try {
    const r = await Promise.race([p.then((value) => ({ value })), timer]);
    if (r === 'timeout') return { ok: false, timedOut: true };
    return { ok: true, value: r.value };
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  } finally {
    timer = null;
  }
}

export async function runBench(host: BenchHost, o: BenchOptions): Promise<BenchResult> {
  const tol = o.tol ?? DEFAULT_TOLERANCES;
  const tm: BenchTiming = { ...DEFAULT_TIMING, ...(o.timing ?? {}) };
  const done = o.done ?? new Set<string>();
  const refill = o.refill ?? 'jump';
  const maxErrors = o.maxConsecutiveErrors ?? 6;
  const cells = matrixCells(o.matrix);
  const rows: BenchRow[] = [];
  const result: BenchResult = { rows, aborted: null, skillBefore: null, skillRestoredTo: null, start: null };
  let start: JumpPoint | null = null;
  let stats: PlanStats | null = null;
  let consecutiveErrors = 0;
  let skillBlock: { skill: number; read: number | null; error: string | null } | null = null;

  const push = (row: BenchRow, index: number, cell: MatrixCell): void => {
    rows.push(row);
    consecutiveErrors = row.status === 'error' ? consecutiveErrors + 1 : 0;
    o.onRow?.(row);
    o.onProgress?.({ index, total: cells.length, cell, phase: row.status });
  };

  /** Teleport to the pad, face the heading, and wait until the body is on the start, on the ground and still. */
  const settleOnPad = async (): Promise<{ ok: true; body: BenchBody } | { ok: false; why: string; dead?: boolean }> => {
    let why = 'the body never settled';
    for (let attempt = 1; attempt <= tm.teleportAttempts; attempt++) {
      await host.teleportToPad();
      await host.sleep(tm.teleportWaitMs);
      await host.face(o.pad.headingDeg);
      const t0 = host.now();
      let still: { since: number; at: BenchBody } | null = null;
      let last: BenchBody | null = null;
      while (host.now() - t0 <= tm.settleTimeoutMs) {
        const b = await host.body();
        if (b?.dead) return { ok: false, why: 'the character died', dead: true };
        if (b) {
          last = b;
          const onStart = start === null || horiz(b, start) <= tm.startTolM;
          const headingErr = Math.abs(((b.headingDeg - o.pad.headingDeg + 540) % 360) - 180);
          const steady = still !== null && horiz(still.at, b) < tm.settleSpeedMps * (tm.pollMs / 1000);
          if (b.onGround && onStart && headingErr <= tm.headingTolDeg) {
            if (!steady) still = { since: host.now(), at: b };
            else if (host.now() - still!.since >= tm.settleHoldMs) {
              if (start === null) { start = { x: b.x, y: b.y, z: b.z }; result.start = start; }
              return { ok: true, body: b };
            }
          } else {
            still = null;
          }
        }
        await host.sleep(tm.pollMs);
      }
      why = last === null ? `attempt ${attempt}: no body reading` : `attempt ${attempt}: after ${tm.settleTimeoutMs} ms the body was ${last.onGround ? 'on the ground' : 'in the air'} ${start ? `${horiz(last, start).toFixed(2)} m from the start` : 'with no start fixed'}, heading ${last.headingDeg.toFixed(1)} (wanted ${o.pad.headingDeg})`;
    }
    return { ok: false, why: `could not get back on the pad: ${why}` };
  };

  /** Put the Jump skill at `level`; the read-back is the truth. */
  const setSkill = async (level: number): Promise<{ read: number | null; error: string | null }> => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const cur = await host.jumpSkill();
      if (cur === null) return { read: null, error: 'the Jump skill cannot be read' };
      if (result.skillBefore === null) result.skillBefore = cur;
      if (cur === level) return { read: cur, error: null };
      await host.modifySkill(level - cur);
      await host.sleep(tm.skillSettleMs);
    }
    const read = await host.jumpSkill();
    return read === level ? { read, error: null } : { read, error: `the Jump skill reads ${read} after @modifyskill, not ${level}` };
  };

  let index = 0;
  try {
    for (const cell of cells) {
      index++;
      if (done.has(cell.key)) continue;
      if (consecutiveErrors >= maxErrors) { result.aborted = `${consecutiveErrors} rows in a row ended in an error`; break; }

      if (skillBlock === null || skillBlock.skill !== cell.skill) {
        const s = await setSkill(cell.skill);
        skillBlock = { skill: cell.skill, read: s.read, error: s.error };
        if (refill === 'skill') await host.restore();
      }
      const at = (): number => host.now();
      if (skillBlock.error) { push(rowOf(cell, skillBlock.read, at(), 'error', [skillBlock.error], null, null), index, cell); continue; }

      // Level ground only: a flight that would leave the pad or touch the ceiling is not run (the stats come from the last launch).
      if (stats) {
        const plan = planFlight(cell.mode, cell.power, { ...stats, jumpSkill: cell.skill }, { x: 0, y: 0, z: 0 }, o.pad.headingDeg);
        const reach = Math.hypot(plan.touch.x, plan.touch.y) + plan.coastM;
        const headroom = plan.peakM + BODY_HEIGHT_M;
        if (reach > o.pad.halfExtentM) { push(rowOf(cell, skillBlock.read, at(), 'skipped', [`the flight and the slide reach ${reach.toFixed(1)} m, the pad has ${o.pad.halfExtentM} m`], null, null), index, cell); continue; }
        if (o.pad.ceilingM !== null && headroom > o.pad.ceilingM) { push(rowOf(cell, skillBlock.read, at(), 'skipped', [`the peak plus the body is ${headroom.toFixed(1)} m, the pad has ${o.pad.ceilingM} m of headroom`], null, null), index, cell); continue; }
      }

      o.onProgress?.({ index, total: cells.length, cell, phase: 'running' });
      if (refill === 'jump') await host.restore();
      const placed = await settleOnPad();
      if (!placed.ok) {
        push(rowOf(cell, skillBlock.read, at(), 'error', [placed.why], null, null), index, cell);
        if (placed.dead) { result.aborted = 'the character died'; break; }
        continue;
      }
      const ran = await withTimeout(host.jump(cell.mode, cell.power), tm.jumpTimeoutMs, (ms) => host.sleep(ms));
      if (!ran.ok) {
        if ('timedOut' in ran) { try { await host.abortJump?.(); } catch { /* the row is already an error */ } }
        push(rowOf(cell, skillBlock.read, at(), 'error', ['timedOut' in ran ? `the jump did not finish within ${tm.jumpTimeoutMs} ms` : `the jump was refused: ${ran.error}`], null, null), index, cell);
        continue;
      }
      const rec = ran.value;
      if (rec.launch && rec.launch.jumpSkill !== undefined && rec.launch.burden !== undefined && rec.launch.runRate !== undefined) {
        stats = { jumpSkill: rec.launch.jumpSkill, burden: rec.launch.burden, runRate: rec.launch.runRate };
      }
      const j = judgeJump(rec, { mode: cell.mode, power: cell.power, headingDeg: o.pad.headingDeg }, tol);
      // The skill the launch read must be the skill the cell asked for (stamina out reads as 0: a refill that failed).
      let reasons = j.reasons;
      let status: RowStatus = j.status;
      if (rec.launch?.jumpSkill !== undefined && rec.launch.jumpSkill !== cell.skill) {
        status = 'error';
        reasons = [`the launch read Jump ${rec.launch.jumpSkill}, the cell asked for ${cell.skill}`, ...reasons];
      }
      push(rowOf(cell, skillBlock.read, at(), status, reasons, j, rec), index, cell);
      if (tm.pauseMs > 0) await host.sleep(tm.pauseMs);
    }
  } finally {
    // The skill was changed on the character for good (@modifyskill saves it): put it back whatever happened.
    if (result.skillBefore !== null) {
      try {
        const cur = await host.jumpSkill();
        if (cur !== null && cur !== result.skillBefore) { await host.modifySkill(result.skillBefore - cur); result.skillRestoredTo = result.skillBefore; }
      } catch { /* reported by skillRestoredTo staying null */ }
    }
  }
  return result;
}
