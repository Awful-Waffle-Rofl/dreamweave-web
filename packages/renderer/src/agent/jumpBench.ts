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
  /** The touchdown and peak errors against the plan made at the power actually USED (the formulas judged on their own, apart from the release timing). */
  touchErrUsedM: number | null;
  peakErrUsedM: number | null;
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
  status: 'error', reasons: [], terms: [], standing: null, touchErrM: null, touchDz: null, peakM: null, plannedPeakM: null, peakErrM: null, powerUsed: null, touchErrUsedM: null, peakErrUsedM: null,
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
  if (!l || !origin) {
    const why = rec.retries.length ? `; ${rec.attempts} charge(s), retried: ${rec.retries.map((x) => `${x.why}${x.detail ? ` (${x.detail})` : ''}`).join(', ')}` : '';
    j.reasons.push(`no launch record (outcome ${rec.outcome ?? 'running'}${why})`); return j;
  }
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
  // The same flight planned at the power actually released: what the formulas say about THIS jump. A late release moves the touchdown and the peak by
  // exactly what the power moved them, and that is the release timing, not the height or speed formula.
  const planUsed = j.powerUsed === null ? plan : planFlight(ask.mode, j.powerUsed, stats, origin, ask.headingDeg);
  j.touchErrUsedM = horiz(td, planUsed.touch);
  j.peakErrUsedM = j.peakM - planUsed.peakM;

  const touchOk = j.touchErrM <= tol.touchdownM;
  const peakOk = Math.abs(j.peakErrM) <= tol.peakM;
  if (touchOk && peakOk && standing === true) { j.status = 'pass'; return j; }

  j.status = 'fail';
  if (standing !== true) {
    j.terms.push(TERM.keyOrder);
    j.reasons.push(standing === null ? 'no charge was seen' : 'the charge was not standing');
  }
  const usedOk = j.touchErrUsedM <= tol.touchdownM && Math.abs(j.peakErrUsedM) <= tol.peakM;
  // The release timing: the power left the asked one by more than the tolerance, or by any amount that by itself accounts for the miss (the jump is
  // right at the power it really had, and wrong at the one asked for).
  const timing = j.powerErr !== null && (Math.abs(j.powerErr) > tol.powerTol || (j.powerErr !== 0 && usedOk && (!touchOk || !peakOk)));
  if (timing) {
    j.terms.push(TERM.timing);
    j.reasons.push(`power released ${j.powerUsed!.toFixed(3)} against ${ask.power.toFixed(3)} asked (${j.powerErr! >= 0 ? '+' : ''}${j.powerErr!.toFixed(3)}); at the power used the peak is ${j.peakErrUsedM >= 0 ? '+' : ''}${j.peakErrUsedM.toFixed(2)} m and the touchdown ${j.touchErrUsedM.toFixed(2)} m off the plan, at the power asked ${j.peakErrM >= 0 ? "+" : ""}${j.peakErrM.toFixed(2)} m and ${j.touchErrM.toFixed(2)} m`);
  }
  if (j.speedErrMps > tol.speedTolMps) {
    j.terms.push(TERM.speed);
    j.reasons.push(`launch speed ${j.speedMps.toFixed(2)} m/s against ${plan.speedMps.toFixed(2)} m/s from the formula (velocity off by ${j.speedErrMps.toFixed(2)} m/s)`);
  }
  if (Math.abs(j.upErrMps) > tol.upTolMps || Math.abs(j.peakErrUsedM) > tol.peakM) {
    j.terms.push(TERM.height);
    j.reasons.push(`peak ${j.peakM.toFixed(2)} m against ${planUsed.peakM.toFixed(2)} m planned at the power used (${j.peakErrUsedM >= 0 ? '+' : ''}${j.peakErrUsedM.toFixed(2)}); upward launch speed off the formula by ${j.upErrMps.toFixed(2)} m/s`);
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
  /** The errors against the plan at the power used (apart from the release timing). */
  touchErrUsedM: number | null;
  peakErrUsedM: number | null;
  speedMps: number | null;
  slideM: number | null;
  /** Observations that do not change the verdict: `anim-stuck` (the animation still in the air at rest). */
  flags: string[];
  /** The compass heading the body was measured facing at the release: the plan flew along it (not the nominal pad heading). */
  headingDeg: number | null;
  /** The bench clock when the row ended, ms. */
  at: number;
  /** The drive's record, when there was one. */
  record: JumpRecord | null;
}

function rowOf(cell: MatrixCell, skillRead: number | null, at: number, status: RowStatus, reasons: string[], j: Judgement | null, record: JumpRecord | null, headingDeg: number | null = null): BenchRow {
  return {
    key: cell.key, skill: cell.skill, skillRead, mode: cell.modeKey, power: cell.power, status, reasons, terms: j?.terms ?? [], standing: j?.standing ?? null,
    touchErrM: j?.touchErrM ?? null, touchDz: j?.touchDz ?? null, peakM: j?.peakM ?? null, plannedPeakM: j?.plannedPeakM ?? null, peakErrM: j?.peakErrM ?? null,
    powerUsed: j?.powerUsed ?? null, touchErrUsedM: j?.touchErrUsedM ?? null, peakErrUsedM: j?.peakErrUsedM ?? null, speedMps: j?.speedMps ?? null, slideM: j?.slideM ?? null, flags: [], headingDeg, at, record,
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
  /** The cell the body is in (`where().cell`). */
  cell: number;
  /** The character animation still plays the fall (`acDebug.collisionState().animAirborne`) while the body is on the ground: a stuck pose. */
  animAirborne?: boolean;
}

export interface SkillRead { base: number; current: number }

/**
 * The rings the page draws on the ground for each bench jump (agent/walkRoute.ts bench*, drawn by AgentRouteOverlay): the take-off spot, the planned
 * touchdown with a ring of the touchdown tolerance, and a green or red marker where the jump really came down. Cosmetic: a failing call never
 * fails a row.
 */
export interface BenchRings {
  /** A row starts (after the settle): clears the last row's source and target rings, keeps the touchdown markers. `target` is null until a launch has taught the plan its stats. */
  row(source: JumpPoint, target: JumpPoint | null, tolM: number): Promise<void>;
  /** The planned touchdown, once the launch record has the stats the plan needs. */
  plan(target: JumpPoint): Promise<void>;
  /** The first ground contact; `ok` is within the touchdown tolerance of the plan. */
  landed(at: JumpPoint, ok: boolean): Promise<void>;
  /** The bench is over. */
  end(): Promise<void>;
}

/** What the loop needs of the world; the live tool implements it over the page, a test over a fake. */
export interface BenchHost {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The Jump skill now: `current` (buffed, what the launch reads) and `base` (what `@modifyskill` changes), or null when it cannot be read. */
  jumpSkill(): Promise<SkillRead | null>;
  /** The ground rings; absent on a host with no overlay. */
  rings?: BenchRings;
  /** Run `fn` after `ms` of the injected clock; the returned function cancels it (so no timer outlives the call it guarded). */
  after(ms: number, fn: () => void): () => void;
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
  /** Where the first settle must find the body (the pad's cell and feet height): a `@teleloc` that did not land aborts the run instead of making wherever the body stands the pad. */
  expect?: { cell: number; z: number; zTolM: number };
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
  /** Any one page call (a body read, a command, the skill read, the abort) may take this long, ms: a wedged page ends the row, never the run. */
  callTimeoutMs: number;
}

export const DEFAULT_TIMING: BenchTiming = Object.freeze({
  pollMs: 100, teleportWaitMs: 1500, settleTimeoutMs: 12_000, settleSpeedMps: 0.1, settleHoldMs: 400, startTolM: 0.5, headingTolDeg: 1.5, teleportAttempts: 2,
  jumpTimeoutMs: 30_000, pauseMs: 0, skillSettleMs: 600, callTimeoutMs: 15_000,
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
  /** The Jump skill's debt: called with the delta the character still needs (`@modifyskill Jump <delta>`) after every change and at the end (0 = restored), and BEFORE each `@modifyskill` is sent with `pending` = the delta about to be sent (it may or may not land: a kill in between leaves the record). */
  onOwed?: (delta: number, why: string, pending?: number | null) => void;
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
  /** The BASE Jump skill before the bench (what `@modifyskill` changes), and what it was put back to (null: not read, or already right). */
  skillBefore: number | null;
  skillRestoredTo: number | null;
  /** The standing bonus on the Jump skill at the start: `current - base` (gear, augmentations). It must stay the same all run; the launch reads base + bonus. */
  bonus: number | null;
  /** What the character still owes after the run: `@modifyskill Jump <owedDelta>` puts it right. 0 = restored and verified by a read-back. */
  owedDelta: number;
  /** Why the restore is not verified (a null read, a read-back that did not match, a timeout); null when it is. */
  restoreError: string | null;
  /** The pad's start as the first settle found it (agent global metres). */
  start: JumpPoint | null;
}


type Timed<T> = { ok: true; value: T } | { ok: false; timedOut: true } | { ok: false; error: string };

/** `fn` raced against a timer on the injected clock. The timer is cancelled when `fn` settles first, so none outlives its call. */
export function withTimeout<T>(fn: () => Promise<T>, ms: number, after: BenchHost['after']): Promise<Timed<T>> {
  return new Promise<Timed<T>>((resolve) => {
    let done = false;
    const cancel = after(ms, () => { if (!done) { done = true; resolve({ ok: false, timedOut: true }); } });
    Promise.resolve().then(fn).then(
      (value) => { if (!done) { done = true; cancel(); resolve({ ok: true, value }); } },
      (e: unknown) => { if (!done) { done = true; cancel(); resolve({ ok: false, error: (e as Error)?.message ?? String(e) }); } },
    );
  });
}

export async function runBench(host: BenchHost, o: BenchOptions): Promise<BenchResult> {
  const tol = o.tol ?? DEFAULT_TOLERANCES;
  const tm: BenchTiming = { ...DEFAULT_TIMING, ...(o.timing ?? {}) };
  const done = o.done ?? new Set<string>();
  const refill = o.refill ?? 'jump';
  const maxErrors = o.maxConsecutiveErrors ?? 6;
  const cells = matrixCells(o.matrix);
  const rows: BenchRow[] = [];
  const result: BenchResult = { rows, aborted: null, skillBefore: null, skillRestoredTo: null, bonus: null, owedDelta: 0, restoreError: null, start: null };
  let start: JumpPoint | null = null;
  let stats: PlanStats | null = null;
  let consecutiveErrors = 0;
  let padChecked = false;
  let lastSkill: number | null = null;
  /** The sum of the `@modifyskill` deltas that went through: the debt when no read can be trusted. */
  let net = 0;
  /** A `@modifyskill` was sent and the base has not been read since: the owed record still carries it as `pending`. */
  let sentUnread = false;

  /** Every page call is bounded: a wedged page ends the row (or the final restore), never the run. */
  const call = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const r = await withTimeout(fn, tm.callTimeoutMs, (ms, f) => host.after(ms, f));
    if (r.ok) return r.value;
    throw new Error('timedOut' in r ? `${label} did not answer within ${tm.callTimeoutMs} ms` : `${label} failed: ${r.error}`);
  };
  const owe = (why: string): void => { const d = net === 0 ? 0 : -net; result.owedDelta = d; o.onOwed?.(d, why); };
  const modify = async (delta: number): Promise<void> => {
    // Recorded BEFORE it is sent: a kill between the send and the record would otherwise leave a changed skill with no trace at all.
    o.onOwed?.(net === 0 ? 0 : -net, `sending @modifyskill Jump ${delta}`, delta);
    await call('@modifyskill', () => host.modifySkill(delta));
    // The server clamps InitLevel, so the sent delta may move the base by less: until the read-back, the record stays the one made before the send
    // (the confirmed debt plus this change as `pending`), not the full delta as a debt. `syncNet` confirms it from the base as READ. `net` is only
    // the estimate for a run that never gets to read.
    net += delta; sentUnread = true;
  };
  const readSkill = (): Promise<SkillRead | null> => call('the Jump skill read', () => host.jumpSkill());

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
      await call('the teleport', () => host.teleportToPad());
      await host.sleep(tm.teleportWaitMs);
      await call('facing the heading', () => host.face(o.pad.headingDeg));
      const t0 = host.now();
      let still: { since: number; at: BenchBody } | null = null;
      let last: BenchBody | null = null;
      while (host.now() - t0 <= tm.settleTimeoutMs) {
        let b: BenchBody | null = null;
        try { b = await call('the body read', () => host.body()); } catch { b = null; }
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

  /** Skill levels the server cannot reach (InitLevel clamps at 0 and 65535), with why: asked once, not once per row. */
  /** The reachable current Jump levels: a clamped `@modifyskill` shows where the floor (InitLevel 0) or the ceiling (65535) is. */
  const reach: { min: number | null; max: number | null } = { min: null, max: null };
  /** What the character owes follows the base as READ, not the deltas sent: the server clamps InitLevel, so a delta may move the base by less. */
  const syncNet = (r: SkillRead): void => {
    if (result.skillBefore === null) return;
    const n = r.base - result.skillBefore;
    if (n !== net || sentUnread) { const was = net; net = n; sentUnread = false; owe(n !== was ? `the base reads ${r.base}` : `the base reads ${r.base}: the last @modifyskill landed in full`); }
  };

  /**
   * Put the CURRENT Jump skill (base + the standing bonus, what the launch reads) at `level`, every row. The bonus (gear, augmentations) is read at
   * the start and must not change: `@modifyskill` moves the base, so the base is set to `level - bonus`, and a bonus that moved means the launch no
   * longer reads what the cell asked for, so the run stops (the restore still targets the original base). The read-back is the truth; a
   * `@modifyskill` that changed nothing is fatal (a wrong target or a refusal: asking again would only change the wrong creature twice).
   */
  const ensureSkill = async (level: number): Promise<{ read: number | null; error: string | null; fatal?: string; skip?: string }> => {
    const r = await readSkill();
    if (r === null) return { read: null, error: 'the Jump skill cannot be read' };
    if (result.skillBefore === null) { result.skillBefore = r.base; result.bonus = r.current - r.base; }
    const bonus = result.bonus!;
    syncNet(r);
    const changed = (x: SkillRead): string => 'the Jump bonus changed mid-run (was ' + bonus + ', now ' + (x.current - x.base) + ': base ' + x.base + ', current ' + x.current + '); stopping before the launch reads a skill the cell did not ask for. The character owes @modifyskill Jump ' + (net === 0 ? 0 : -net) + ' (the restore below targets the original base ' + result.skillBefore + ')';
    if (r.current - r.base !== bonus) return { read: r.current, error: null, fatal: changed(r) };
    if (level - bonus < 1) return { read: r.current, skip: `Jump ${level} needs a base of ${level - bonus}: the standing bonus is ${bonus}`, error: null };
    if (reach.min !== null && level < reach.min) return { read: r.current, skip: `Jump ${level} is below the lowest this character can be set to (${reach.min}): @modifyskill only moves InitLevel, which stops at 0; the rest of the skill comes from attributes and gear. A lower-level character reaches it`, error: null };
    if (reach.max !== null && level > reach.max) return { read: r.current, skip: `Jump ${level} is above the highest this character can be set to (${reach.max}): @modifyskill stops InitLevel at 65535`, error: null };
    if (r.current === level) return { read: r.current, error: null };
    let prev = r;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const asked = level - prev.current;
      await modify(asked);
      await host.sleep(tm.skillSettleMs);
      const next = await readSkill();
      if (next === null) return { read: null, error: 'the Jump skill cannot be read back after @modifyskill' };
      syncNet(next);
      if (next.current - next.base !== bonus) return { read: next.current, error: null, fatal: changed(next) };
      let probed: SkillRead | null = null;
      if (next.base === prev.base) {
        // A move of nothing is the clamp (InitLevel already at 0 or 65535) or a refusal / the wrong creature / a send that has not landed yet, and one
        // read cannot tell them apart, every time (a command that worked earlier can stop working). Ask the other way by 1: the base must move by
        // exactly that, then the first one was the clamp; any other move (a late first send lands on top) or none at all is fatal.
        const probe = asked > 0 ? -1 : 1;
        await modify(probe);
        await host.sleep(tm.skillSettleMs);
        probed = await readSkill();
        if (probed === null) return { read: null, error: 'the Jump skill cannot be read back after @modifyskill' };
        syncNet(probed);
        if (probed.current - probed.base !== bonus) return { read: probed.current, error: null, fatal: changed(probed) };
        const probeMoved = probed.base - next.base;
        if (Math.abs(probeMoved) !== 1) return { read: probed.current, error: null, fatal: probeMoved === 0
          ? `@modifyskill Jump ${asked} and then ${probe} changed nothing (the base stays ${probed.base}): the command was refused or acted on another creature`
          : `@modifyskill Jump ${asked} changed nothing, then the ${probe} probe moved the base by ${probeMoved} (base ${next.base} to ${probed.base}): an earlier send landed late, or another creature was changed; stopping with the character owing @modifyskill Jump ${net === 0 ? 0 : -net}` };
      }
      if (next.current === level) return { read: next.current, error: null };
      const moved = next.current - prev.current;
      // A move of nothing, with the probe having moved the base by exactly 1, is the clamp too (InitLevel already at 0 or 65535).
      if (moved === 0 || (Math.sign(moved) === Math.sign(asked) && Math.abs(moved) < Math.abs(asked))) {
        // The server clamped InitLevel (0..65535): this current value is the end of the reachable range in that direction, and every level past it is skipped without being asked.
        if (asked < 0) reach.min = next.current; else reach.max = next.current;
        return { read: (probed ?? next).current, error: null, skip: `the server moved the Jump skill by ${moved} of the ${asked} asked (@modifyskill clamps InitLevel to 0..65535), so Jump ${level} is out of reach: the ${asked < 0 ? 'lowest' : 'highest'} this character can be set to is ${next.current}` };
      }
      prev = next;
    }
    return { read: prev.current, error: `the Jump skill reads ${prev.current} after @modifyskill, not ${level}` };
  };

  /** A ring call: bounded like every page call, and never fatal (the rings are for the watcher; a page that cannot draw them must not fail a jump). */
  const ring = async (label: string, fn: (r: BenchRings) => Promise<void>): Promise<void> => {
    const r = host.rings;
    if (!r) return;
    try { await call(label, () => fn(r)); } catch { /* cosmetic */ }
  };

  /** One row. Returns false when the whole run must stop. */
  const runRow = async (cell: MatrixCell, index: number): Promise<boolean> => {
    const at = (): number => host.now();
    // Level ground only: a flight that would leave the pad or touch the ceiling is not run (the stats come from the last launch).
    if (stats) {
      const plan = planFlight(cell.mode, cell.power, { ...stats, jumpSkill: cell.skill }, { x: 0, y: 0, z: 0 }, o.pad.headingDeg);
      const reach = Math.hypot(plan.touch.x, plan.touch.y) + plan.coastM;
      const headroom = plan.peakM + BODY_HEIGHT_M;
      if (reach > o.pad.halfExtentM) { push(rowOf(cell, null, at(), 'skipped', [`the flight and the slide reach ${reach.toFixed(1)} m, the pad has ${o.pad.halfExtentM} m`], null, null), index, cell); return true; }
      if (o.pad.ceilingM !== null && headroom > o.pad.ceilingM) { push(rowOf(cell, null, at(), 'skipped', [`the peak plus the body is ${headroom.toFixed(1)} m, the pad has ${o.pad.ceilingM} m of headroom`], null, null), index, cell); return true; }
    }
    const sk = await ensureSkill(cell.skill);
    if (sk.fatal) { result.aborted = sk.fatal; return false; }
    if (sk.skip) { push(rowOf(cell, sk.read, at(), 'skipped', [sk.skip], null, null), index, cell); return true; }
    if (sk.error) { push(rowOf(cell, sk.read, at(), 'error', [sk.error], null, null), index, cell); return true; }
    if (refill === 'skill' && lastSkill !== cell.skill) await call('the restore of vitals', () => host.restore());
    lastSkill = cell.skill;

    o.onProgress?.({ index, total: cells.length, cell, phase: 'running' });
    if (refill === 'jump') await call('the restore of vitals', () => host.restore());
    const placed = await settleOnPad();
    if (!placed.ok) {
      push(rowOf(cell, sk.read, at(), 'error', [placed.why], null, null), index, cell);
      if (placed.dead) { result.aborted = 'the character died'; return false; }
      return true;
    }
    // The first settle fixes the pad's start: if a failed `@teleloc` left the body somewhere else, the whole matrix would run THERE.
    if (!padChecked && o.pad.expect) {
      const e = o.pad.expect;
      if (placed.body.cell !== e.cell || Math.abs(placed.body.z - e.z) > e.zTolM) {
        result.aborted = `the body is in cell 0x${(placed.body.cell >>> 0).toString(16)} at z ${placed.body.z.toFixed(2)}, not the pad's cell 0x${(e.cell >>> 0).toString(16)} at z ${e.z} (+-${e.zTolM}): the teleport did not land`;
        return false;
      }
    }
    padChecked = true;
    const heading = placed.body.headingDeg;
    // The rings on the ground: the take-off spot now, and the planned touchdown when a launch has already taught the plan its stats (the first jump
    // draws it once it has landed). The last row's source and target rings are cleared here; the touchdown markers stay.
    const source: JumpPoint = { x: placed.body.x, y: placed.body.y, z: placed.body.z };
    const planned = stats ? planFlight(cell.mode, cell.power, { ...stats, jumpSkill: cell.skill }, source, heading).touch : null;
    await ring('the row rings', (r) => r.row(source, planned, tol.touchdownM));
    const ran = await withTimeout(() => host.jump(cell.mode, cell.power), tm.jumpTimeoutMs, (ms, f) => host.after(ms, f));
    if (!ran.ok) {
      if ('timedOut' in ran) { try { await call('the jump abort', async () => { await host.abortJump?.(); }); } catch { /* the row is already an error */ } }
      push(rowOf(cell, sk.read, at(), 'error', ['timedOut' in ran ? `the jump did not finish within ${tm.jumpTimeoutMs} ms` : `the jump was refused: ${ran.error}`], null, null, heading), index, cell);
      return true;
    }
    const rec = ran.value;
    if (rec.launch && rec.launch.jumpSkill !== undefined && rec.launch.burden !== undefined && rec.launch.runRate !== undefined) {
      stats = { jumpSkill: rec.launch.jumpSkill, burden: rec.launch.burden, runRate: rec.launch.runRate };
    }
    // The plan flies along the heading the body was MEASURED facing: the settle accepts a degree or so, and a degree is 0.2 m per 12 m of flight.
    const j = judgeJump(rec, { mode: cell.mode, power: cell.power, headingDeg: heading }, tol);
    // The skill the launch read must be the skill the cell asked for (stamina out reads as 0: a refill that failed).
    let reasons = j.reasons;
    let status: RowStatus = j.status;
    if (rec.launch?.jumpSkill !== undefined && rec.launch.jumpSkill !== cell.skill) {
      status = 'error';
      reasons = [`the launch read Jump ${rec.launch.jumpSkill}, the cell asked for ${cell.skill}`, ...reasons];
    }
    // Where it really came down, green inside the tolerance of the plan and red outside it (the judgement's own touchdown test, not the row's verdict: a
    // jump can land on the target and still fail for its peak or its charge).
    if (j.plan && rec.touchdown?.at && j.touchErrM !== null) {
      const td = rec.touchdown.at, target = j.plan.touch, ok = j.touchErrM <= tol.touchdownM;
      await ring('the planned touchdown ring', (r) => r.plan(target));
      await ring('the touchdown marker', (r) => r.landed(td, ok));
    }
    const row = rowOf(cell, sk.read, at(), status, reasons, j, rec, heading);
    // At rest the character's animation must be back on the ground: a body on the ground whose animation still plays the fall is a stuck pose. Flagged, never failed.
    try {
      const rest = await call('the body read at rest', () => host.body());
      if (rest && rest.onGround && rest.animAirborne === true) row.flags.push('anim-stuck');
    } catch { /* the flag is an observation; a failed read adds none */ }
    push(row, index, cell);
    if (tm.pauseMs > 0) await host.sleep(tm.pauseMs);
    return true;
  };

  let index = 0;
  try {
    for (const cell of cells) {
      index++;
      if (done.has(cell.key)) continue;
      if (consecutiveErrors >= maxErrors) { result.aborted = `${consecutiveErrors} rows in a row ended in an error`; break; }
      let go = true;
      try { go = await runRow(cell, index); } catch (e) {
        push(rowOf(cell, null, host.now(), 'error', [(e as Error)?.message ?? String(e)], null, null), index, cell);
      }
      if (!go) break;
    }
  } finally {
    await ring('the ring clean-up', (r) => r.end());
    // The skill was changed on the character for good (@modifyskill saves it): put the BASE back whatever happened (a buff on top is not ours to
    // restore), and verify it by reading it back. Nothing here may throw: the debt is reported instead.
    if (result.skillBefore !== null) {
      try {
        const r = await readSkill();
        if (r === null) throw new Error('the Jump skill cannot be read, so the restore cannot be verified');
        syncNet(r); // the debt as READ, so the record made before the restore's send is the real one, not the estimate from the deltas sent
        if (r.base !== result.skillBefore) {
          await modify(result.skillBefore - r.base);
          await host.sleep(tm.skillSettleMs);
          const back = await readSkill();
          if (back === null) throw new Error('the Jump skill cannot be read back after the restore');
          if (back.base !== result.skillBefore) {
            net = back.base - result.skillBefore; // what the character really owes, not what was sent
            throw new Error(`the base reads ${back.base} after the restore, not ${result.skillBefore}`);
          }
          result.skillRestoredTo = result.skillBefore;
        }
        net = 0;
        owe('restored and verified');
      } catch (e) {
        result.restoreError = (e as Error)?.message ?? String(e);
        owe(`restore failed: ${result.restoreError}`);
      }
    }
  }
  return result;
}
