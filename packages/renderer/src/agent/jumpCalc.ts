/**
 * AUTO-PLAY.jump-calc - what a jump does, and which jump a gap needs: the pure arithmetic under the walker's jumps.
 *
 * Phase 1 of the jump work: this module changes no walker behaviour. main.ts's `jumpLaunch` host callback reads
 * its numbers from here (same values as before), and the later phases plan against `solveJump`.
 *
 * Nothing here touches the DOM, the scene, the clock or a random number. It imports the formulas the client
 * already has (@ac/shared's MovementSystem) and the landing coast's one-line integral (player/LandingCoast.ts);
 * nothing is redeclared. Fall damage stays a callback (`damageAt`), because the server family decides the model
 * (jumpPlan.ts `fallDamage` / `fallModelFor`).
 *
 * The retail source of each number, so a reader can check it against the client:
 *   - Vertical launch: CACQualities::InqJumpVelocity @ 00592980 = sqrt(GetJumpHeight(load, Jump skill, extent) * 19.6),
 *     MovementSystem::GetJumpHeight @ 006b09b0 (shared getJumpHeight / getJumpVelocity). The Jump skill reads as 0
 *     with no stamina (jumpSkillWithStamina).
 *   - Extent: CMotionInterp::get_jump_v_z @ 00527aa0 yields 0 below 0.0002 and clamps to 1 above; ClientCombatSystem::
 *     DoJump @ 0056b110 floors the extent at 0.001 so a tap still jumps, so the client never sends the 0 case.
 *     CACQualities::CanJump @ 00591b50 refuses a jump at load 2.0 or more.
 *   - Extent from the hold: ClientCombatSystem::GetJumpPowerLevel @ 0056b050 = held seconds / ATTACK_POWERUP_TIME
 *     (1.0 s; DUAL_WIELD_POWERUP_TIME 0.8 s in the dual-wield stance 0x80000046).
 *   - Horizontal launch: CMotionInterp::get_leave_ground_velocity @ 005280c0 = get_state_velocity @ 00527d50 of the
 *     held keys, with adjust_motion @ 00528010 / apply_run_to_command @ 00527be0 turning a backward key into
 *     WalkForward at -0.65 and scaling a run's sidestep by the run rate (capped at 3.0). The vector's length is
 *     capped at run_anim_speed (4.0) x run rate. scene/CameraController.ts `stateVelocity()` is the live
 *     implementation of the same function; tests/verify-jump-calc-parity.ts holds the two together.
 *   - Flight: gravity -9.8 integrated exactly, constant horizontal velocity (no air steering), landing on the
 *     descending branch; the coast after landing is v / ln 20 (player/LandingCoast.ts).
 *
 * Coordinates: a mode's velocity is in the jumper's local frame, x = right, y = forward (the JumpPack's frame).
 * Heights are metres above the take-off feet, distances metres along the horizontal travel direction.
 */
import {
  getJumpHeight, getJumpVelocity, jumpSkillWithStamina,
  RUN_ANIM_SPEED, WALK_ANIM_SPEED, SIDESTEP_ANIM_SPEED, SIDESTEP_FACTOR, BACKWARDS_FACTOR, MAX_SIDESTEP_ANIM_RATE,
} from '@ac/shared';
import { coastDistance } from '../player/LandingCoast.js';

/** ACE PhysicsGlobals.Gravity, m/s^2 (the launch formula's 19.6 is 2g). */
const G = 9.8;
/** get_jump_v_z's lower cut: an extent below this launches with no vertical velocity. */
export const JUMP_EXTENT_FLOOR = 0.0002;
/** DoJump's floor: the smallest extent the client ever sends. The solver's default minimum. */
export const JUMP_EXTENT_TAP = 0.001;
/** CanJump: a load of this or more cannot jump. */
export const JUMP_MAX_LOAD = 2.0;
/** The dual-wield combat stance (MotionStance.DualWieldCombat): the charge takes 0.8 s there. */
const DUAL_WIELD_STANCE = 0x80000046;
/** ATTACK_POWERUP_TIME / DUAL_WIELD_POWERUP_TIME, s. */
const CHARGE_SECONDS = 1.0;
const CHARGE_SECONDS_DUAL_WIELD = 0.8;
/** The floor GetJumpHeight applies, m. */
const MIN_JUMP_HEIGHT = 0.35;

export type JumpDir = 'none' | 'F' | 'B' | 'L' | 'R' | 'FL' | 'FR' | 'BL' | 'BR';
export interface JumpMode { dir: JumpDir; pace: 'run' | 'walk' }

const DIRS8: readonly JumpDir[] = ['F', 'B', 'L', 'R', 'FL', 'FR', 'BL', 'BR'];
/** The 16 jump modes (8 directions x run and walk), then the standing jump straight up (no horizontal speed). */
export const JUMP_MODES: readonly JumpMode[] = Object.freeze([
  ...DIRS8.map((dir): JumpMode => Object.freeze({ dir, pace: 'run' })),
  ...DIRS8.map((dir): JumpMode => Object.freeze({ dir, pace: 'walk' })),
  Object.freeze<JumpMode>({ dir: 'none', pace: 'run' }),
]);

/** What a jump reads of the character. */
export interface JumpStats {
  /** The Jump skill the launch uses (0 with no stamina left). */
  jumpSkill: number;
  /** The character's run rate (getClientRunRate / getPlayerRunRate). */
  runRate: number;
  /** Load: encumbrance / capacity. */
  burden: number;
  /** Seconds of holding the jump key for extent 1. */
  chargeSeconds: number;
}

/** The character state a JumpStats is read from. */
export function jumpStatsFrom(s: { jumpSkillCurrent: number; staminaCurrent: number; burden: number; runRate: number; stanceId: number }): JumpStats {
  return {
    jumpSkill: jumpSkillWithStamina(s.jumpSkillCurrent, s.staminaCurrent),
    runRate: s.runRate,
    burden: s.burden,
    chargeSeconds: s.stanceId === DUAL_WIELD_STANCE ? CHARGE_SECONDS_DUAL_WIELD : CHARGE_SECONDS,
  };
}

/**
 * The horizontal launch velocity of a mode (m/s, x = right, y = forward): get_state_velocity for the keys the mode
 * holds. Walk is the Shift pace. Sidestep speed is SIDESTEP_ANIM_SPEED x the sidestep rate, where the rate is
 * SIDESTEP_FACTOR x (walk / sidestep anim speed) = 1.248 and, running, scales by the run rate and clamps to 3.0 BEFORE
 * the 1.25 factor. Forward and side add; the vector is capped at 4 x run rate.
 */
export function modeVelocity(mode: JumpMode, runRate: number): { side: number; forward: number } {
  if (mode.dir === 'none') return { side: 0, forward: 0 };
  const running = mode.pace === 'run';
  const d = mode.dir;
  const fwd = d === 'F' || d === 'FL' || d === 'FR';
  const back = d === 'B' || d === 'BL' || d === 'BR';
  const left = d === 'L' || d === 'FL' || d === 'BL';
  const right = d === 'R' || d === 'FR' || d === 'BR';
  let forward = 0;
  if (fwd) forward = running ? RUN_ANIM_SPEED * runRate : WALK_ANIM_SPEED;
  else if (back) forward = -WALK_ANIM_SPEED * BACKWARDS_FACTOR * (running ? runRate : 1.0);
  let side = 0;
  if (left || right) {
    let strafeRate = SIDESTEP_FACTOR * (WALK_ANIM_SPEED / SIDESTEP_ANIM_SPEED);
    if (running) strafeRate = Math.min(strafeRate * runRate, MAX_SIDESTEP_ANIM_RATE);
    side = SIDESTEP_ANIM_SPEED * strafeRate * (left ? -1 : 1);
  }
  const max = RUN_ANIM_SPEED * runRate;
  const len = Math.hypot(side, forward);
  if (len > max) {
    side *= max / len;
    forward *= max / len;
  }
  return { side, forward };
}

/**
 * The upward launch speed at `extent` (m/s): sqrt(19.6 x GetJumpHeight(load, skill, extent)), the extent clamped to
 * [0.0002, 1] (so the 0.35 m floor applies to any weak or exhausted jump). Identical to shared getJumpVelocity; it
 * does not test CanJump (see `canJump`), so a caller that was launching with it before sees the same numbers.
 */
export function launchUp(stats: JumpStats, extent: number): number {
  return getJumpVelocity(stats.burden, stats.jumpSkill, clampExtent(extent));
}

/**
 * What the agent's `jumpLaunch` host callback returns for a standing long jump: the horizontal launch velocity of the
 * keys the jump holds (`forward` ahead, `side` to the right, both m/s), the upward speed at `power` and the charge time,
 * from the character's state. `walkOrMode` is a pace (forward at the walking or running pace: the walker's usual jump) or
 * a JumpMode (any of the 17: eight directions at either pace, or straight up). main.ts returns this and
 * tests/verify-jump-calc-parity.ts calls it, so the wiring that runs live is the one pinned.
 */
export function jumpLaunchFor(
  state: { jumpSkillCurrent: number; staminaCurrent: number; burden: number; runRate: number; stanceId: number },
  power: number,
  walkOrMode: boolean | JumpMode,
): { forward: number; side: number; up: number; chargeSeconds: number } {
  const stats = jumpStatsFrom(state);
  const mode: JumpMode = typeof walkOrMode === 'boolean' ? { dir: 'F', pace: walkOrMode ? 'walk' : 'run' } : walkOrMode;
  // The walking forward speed is capped at 4 x run rate like every state velocity; a run rate under 0.78 would bite, and the
  // run rate formula never gives under 1.0 (the old inline body, which never capped it, is identical for every reachable rate).
  const v = modeVelocity(mode, stats.runRate);
  return { forward: v.forward, side: v.side, up: launchUp(stats, power), chargeSeconds: stats.chargeSeconds };
}

/** CanJump: a load of 2.0 or more refuses the jump. */
export function canJump(stats: JumpStats): boolean {
  return stats.burden < JUMP_MAX_LOAD;
}

function clampExtent(extent: number): number {
  return Math.min(1, Math.max(JUMP_EXTENT_FLOOR, extent));
}

export interface Trajectory {
  mode: JumpMode;
  /** The extent flown (clamped to [0.0002, 1]). */
  extent: number;
  /** How long to hold the jump key for it, ms. */
  holdMs: number;
  /** Launch velocity, m/s: x right, y forward (local), z up. */
  v: { side: number; forward: number; up: number };
  /** Horizontal speed, m/s. */
  speed: number;
  /** Highest point above the take-off feet, m. */
  apex: number;
  /** Seconds from the launch to the apex. */
  tApex: number;
  /** The touch-down on the descending branch at height `rise` (null when the jump never reaches it). */
  landing: { t: number; distance: number; impactVz: number } | null;
  /** How far the landing's coast carries the body on, m (speed / ln 20). */
  coast: number;
  /** Fall damage at the landing's vertical speed (`damageAt`), 0 when it never lands. */
  damage: number;
}

/**
 * The flight of `mode` at `extent`, landing on a floor `rise` metres above the take-off feet (negative: a drop).
 * `damageAt` is the server's fall-damage model for a landing at vertical speed vz (negative = down).
 */
export function jumpTrajectory(stats: JumpStats, mode: JumpMode, extent: number, rise: number, damageAt: (vz: number) => number): Trajectory {
  const e = clampExtent(extent);
  const h = modeVelocity(mode, stats.runRate);
  const up = launchUp(stats, e);
  const speed = Math.hypot(h.side, h.forward);
  const tApex = up / G;
  const apex = (up * up) / (2 * G);
  let landing: Trajectory['landing'] = null;
  const disc = up * up - 2 * G * rise;
  // A jump whose apex is exactly the landing height (the solver's answer for a rise it must just reach) lands at its apex; the
  // tolerance keeps rounding from reading that as "never reaches".
  if (disc >= -1e-9) {
    const t = (up + Math.sqrt(Math.max(0, disc))) / G;
    landing = { t, distance: speed * t, impactVz: up - G * t };
  }
  return {
    mode, extent: e, holdMs: e * stats.chargeSeconds * 1000,
    v: { side: h.side, forward: h.forward, up }, speed, apex, tApex, landing,
    coast: coastDistance(speed),
    damage: landing ? damageAt(landing.impactVz) : 0,
  };
}

/**
 * The height above the take-off feet at horizontal distance `along` (m, along the travel direction) in flight.
 * A jump with no horizontal speed is only ever at distance 0 (height 0 there; -Infinity anywhere past it).
 */
export function heightAt(t: Trajectory, along: number): number {
  if (!(t.speed > 0)) return along <= 0 ? 0 : -Infinity;
  const tt = along / t.speed;
  return t.v.up * tt - 0.5 * G * tt * tt;
}

/** The direction a mode travels, radians from the facing (0 = ahead, + = to the right; a pure backward jump is pi). */
export function modeAngle(mode: JumpMode, runRate: number): number {
  const v = modeVelocity(mode, runRate);
  return Math.atan2(v.side, v.forward);
}

export interface Gap {
  /** Horizontal distance from the take-off to the far landing, m (> 0). */
  distance: number;
  /** The landing floor's height above the take-off feet, m (negative: a drop). */
  rise: number;
  /** Horizontal distance to the landing platform's near lip, m: the body must be above the lip's top + `lipClearance` there. */
  lip?: number;
  /** Metres to clear the lip by (default 0; used with `lip`). */
  lipClearance?: number;
  /** The farthest the landing may be, m (a wall or a hazard behind the target). */
  maxDistance?: number;
  /** The highest the head may rise above the take-off feet, m (a ceiling). */
  headroom?: number;
}

export interface SolveOptions {
  /** The most fall damage a landing may cost. */
  maxDamage: number;
  damageAt: (vz: number) => number;
  /**
   * The hold-time error to tolerate, in extent (default 0). The answer's `extent` is the least that reaches PLUS this
   * (`minExtent` + slop), so a hold anywhere in [extent - slop, extent + slop] reaches; the headroom, far-limit and damage
   * checks run at the hard end, min(1, extent + slop). A gap that needs `minExtent + slop > 1` has no hold margin
   * (WHY.noHoldMargin).
   */
  extentSlop?: number;
  /** The smallest extent to use (default 0.001: DoJump's floor). */
  minExtent?: number;
  /** The modes to search (default JUMP_MODES; a mode with no horizontal speed never crosses a gap). */
  modes?: readonly JumpMode[];
  /** 'slowest' (default): lowest horizontal speed, then lowest extent. 'forwardFirst': the least turned from ahead, then slowest. */
  rank?: 'slowest' | 'forwardFirst';
}

/** An answer: the flight at `extent` (the extent to hold: the least that reaches plus the slop) and the least that reaches. */
export type JumpCandidate = Trajectory & { minExtent: number };

export type SolveResult =
  | { ok: true; best: JumpCandidate; candidates: JumpCandidate[] }
  | { ok: false; why: string; nearest?: Trajectory };

/** Why a search failed, from the furthest check any mode got through. */
export const WHY = Object.freeze({
  badGap: 'bad-gap: the distance must be a positive finite number and the rise finite',
  overloaded: 'overloaded: a load of 2.0 or more cannot jump',
  noModes: 'no-modes: none of the modes has horizontal speed',
  outOfReach: 'out-of-reach: every mode needs more than a full-power jump',
  noHoldMargin: 'no-hold-margin: a full-power jump reaches, but not with room for the hold-time slop',
  headroom: 'headroom: the jump rises into the ceiling in every mode that reaches',
  overshoot: 'overshoot: the jump lands beyond the far limit in every mode that reaches',
  damage: 'damage: the landing costs more than the budget in every mode that reaches',
});

/**
 * The closer of two full-power misses: the one that lands farther; when neither lands (the rise is above every mode's apex),
 * the higher apex (the same for every mode at full power), then the faster mode. Ties keep the first, so the answer is the
 * same on every run.
 */
function closer(a: Trajectory, b: Trajectory): boolean {
  const da = a.landing?.distance ?? -Infinity, db = b.landing?.distance ?? -Infinity;
  if (da !== db) return da > db;
  if (a.apex !== b.apex) return a.apex > b.apex;
  return a.speed > b.speed;
}

/**
 * The jump(s) that cross `gap`: for each mode, the least extent `minExtent` that lands at or beyond `gap.distance` (and
 * clears the lip). The returned `extent` is `minExtent + extentSlop`, so a hold that runs short by up to the slop still
 * reaches and one that runs long by up to the slop is still inside the checks. A mode is a candidate when `extent` is within
 * full power and the headroom, far limit and damage budget hold at the hard end, min(1, extent + slop).
 *
 * Closed form per mode, with s the horizontal speed, g = 9.8, k = g * distance / s, R the rise, c the lip clearance and
 * L the lip distance. The launch speed must be at least the largest of
 *   - landing at the distance:  (k^2 + 2 g R) / (2 k)   (only when the crossing at distance/s is on the way down, 2 g R <= k^2;
 *                                                         otherwise the jump lands beyond it as soon as it reaches R),
 *   - clearing the lip:         (R + c + g (L/s)^2 / 2) / (L/s),
 *   - reaching the height:      sqrt(2 g (R + c)),
 * and then the extent is h / GetJumpHeight(load, skill, 1) with h = vz^2 / 19.6 (the minimum extent when h is under the 0.35 m floor).
 */
export function solveJump(stats: JumpStats, gap: Gap, o: SolveOptions): SolveResult {
  const D = gap.distance, R = gap.rise;
  if (!(D > 0) || !Number.isFinite(D) || !Number.isFinite(R)) return { ok: false, why: WHY.badGap };
  if (!canJump(stats)) return { ok: false, why: WHY.overloaded };
  const modes = (o.modes ?? JUMP_MODES).filter((m) => { const v = modeVelocity(m, stats.runRate); return Math.hypot(v.side, v.forward) > 0; });
  if (modes.length === 0) return { ok: false, why: WHY.noModes };
  const slop = Math.max(0, o.extentSlop ?? 0);
  const minExtent = clampExtent(o.minExtent ?? JUMP_EXTENT_TAP);
  const fullHeight = getJumpHeight(stats.burden, stats.jumpSkill, 1);
  const c = gap.lip !== undefined ? Math.max(0, gap.lipClearance ?? 0) : 0;

  const candidates: JumpCandidate[] = [];
  /** The furthest check a mode failed: 1 reach, 2 hold margin, 3 headroom, 4 overshoot, 5 damage. */
  let furthest = 1;
  let nearest: Trajectory | undefined;
  for (const mode of modes) {
    const v = modeVelocity(mode, stats.runRate);
    const s = Math.hypot(v.side, v.forward);
    const k = (G * D) / s;
    let vz = Math.sqrt(2 * G * Math.max(0, R + c));
    if (2 * G * R <= k * k) vz = Math.max(vz, (k * k + 2 * G * R) / (2 * k));
    if (gap.lip !== undefined && gap.lip > 0) {
      const tl = gap.lip / s;
      vz = Math.max(vz, (R + c + 0.5 * G * tl * tl) / tl);
    }
    const h = (vz * vz) / (2 * G);
    const needed = h <= MIN_JUMP_HEIGHT ? minExtent : Math.max(minExtent, h / fullHeight);
    if (needed > 1 + 1e-12) {
      // Beyond a full-power jump. Keep the closest miss (see `closer`).
      const full = jumpTrajectory(stats, mode, 1, R, o.damageAt);
      if (!nearest || closer(full, nearest)) nearest = full;
      continue;
    }
    if (needed + slop > 1 + 1e-12) { furthest = Math.max(furthest, 2); continue; }
    const extent = needed + slop;
    const hard = jumpTrajectory(stats, mode, Math.min(1, extent + slop), R, o.damageAt);
    if (gap.headroom !== undefined && hard.apex > gap.headroom) { furthest = Math.max(furthest, 3); continue; }
    if (gap.maxDistance !== undefined && (hard.landing?.distance ?? Infinity) > gap.maxDistance) { furthest = Math.max(furthest, 4); continue; }
    if (hard.damage > o.maxDamage) { furthest = Math.max(furthest, 5); continue; }
    candidates.push({ ...jumpTrajectory(stats, mode, extent, R, o.damageAt), minExtent: needed });
  }
  if (candidates.length === 0) {
    const why = [WHY.outOfReach, WHY.outOfReach, WHY.noHoldMargin, WHY.headroom, WHY.overshoot, WHY.damage][furthest];
    return nearest && furthest === 1 ? { ok: false, why, nearest } : { ok: false, why };
  }
  const order = (m: JumpMode) => JUMP_MODES.findIndex((x) => x.dir === m.dir && x.pace === m.pace);
  const rank = o.rank ?? 'slowest';
  candidates.sort((a, b) => {
    if (rank === 'forwardFirst') {
      const d = Math.abs(modeAngle(a.mode, stats.runRate)) - Math.abs(modeAngle(b.mode, stats.runRate));
      if (d !== 0) return d;
    }
    return (a.speed - b.speed) || (a.extent - b.extent) || (order(a.mode) - order(b.mode));
  });
  return { ok: true, best: candidates[0], candidates };
}
