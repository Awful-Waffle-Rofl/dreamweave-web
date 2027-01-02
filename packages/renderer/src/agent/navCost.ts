/**
 * Auto Play P3 NS1: the walker planner's route cost model. Pure functions, nothing calls them yet.
 *
 * Every leg of a route (walk, door, jump, drop, leap) is ranked by one number: SECONDS. A leg's cost is the time it takes
 * plus the time a failure would cost, weighted by how likely it is (`missRisk * MISS_COST_S`), plus a price for the damage
 * it risks (`damageCost`). A short, reliable hop can therefore beat a long walk, and a thin-margin jump loses to a walk.
 *
 * All the constants below are first guesses and are exported so a later calibration pass can read and move them.
 */
import { GRAVITY } from './jumpPlan.js';

/** Seconds a closed door adds to a walk through it (walk up, Use, wait for the swing). */
export const DOOR_OPEN_S = 1.3;
/** Seconds a missed jump costs: the fall, the walk back to the take-off and the re-plan. */
export const MISS_COST_S = 25;
/** Seconds charged for losing ALL of the character's health. Scaled by the fraction a jump risks, so it is health-relative. */
export const DAMAGE_S_PER_HEALTH_FRACTION = 120;
/** A leg that risks this fraction of max health or more is forbidden (cost Infinity). The owner's default: 25%. */
export const MAX_DAMAGE_FRACTION = 0.25;
/** Seconds to stop at a ledge and step off it, before a drop. */
export const DROP_STEP_OFF_S = 0.4;
/** Take-off position error, metres (1 sigma). From jumpPlan's TAKEOFF_SLOP_M (0.15), which is not exported. */
export const SIGMA_POS_M = 0.15;
/**
 * The charge error the route planner prices, as a share of a full charge. The walk's jumps have none (the drive releases at
 * the planned power itself, jumpDrive.ts `releaseAt`, and jumpPlan allows for none); nothing live reads this yet.
 */
export const POWER_SLOP = 0.05;
/** Seconds of a full charge, the default scale of the hold error. */
export const FULL_CHARGE_S = 1.0;
/**
 * The hold-time error, ms: POWER_SLOP of the charge time (`chargeSeconds`, default 1.0).
 * TODO(calibration): a made-up spread, kept until the route planner goes live; a driven jump's is 0.
 */
export const holdSigmaMs = (chargeSeconds: number = FULL_CHARGE_S): number =>
  POWER_SLOP * (Number.isFinite(chargeSeconds) && chargeSeconds > 0 ? chargeSeconds : FULL_CHARGE_S) * 1000;
/** The hold sigma at a full charge, ms (50). */
export const SIGMA_HOLD_MS = holdSigmaMs();

/** Seconds to walk `lengthM` at `speedMps`. Infinity when it cannot move (speed <= 0) and there is distance to cover. */
export const walkCost = (lengthM: number, speedMps: number): number => (speedMps > 0 ? lengthM / speedMps : lengthM > 0 ? Infinity : 0);

/** A walk through a closed door: the walk plus the door's own time. */
export const doorCost = (lengthM: number, speedMps: number): number => walkCost(lengthM, speedMps) + DOOR_OPEN_S;

/** The price in seconds of risking `damage` hit points of `maxHealth`. Infinity at or above `maxFraction` of max health. */
export function damageCost(damage: number, maxHealth: number, maxFraction = MAX_DAMAGE_FRACTION): number {
  if (Number.isNaN(damage)) return Infinity; // an unknown hit is not a free one
  if (!(damage > 0)) return 0;
  if (!(maxHealth > 0)) return Infinity;
  const f = damage / maxHealth;
  if (f >= maxFraction) return Infinity;
  return DAMAGE_S_PER_HEALTH_FRACTION * f;
}

/** Clamp to [0, 1]; NaN (an unknown risk) counts as certain failure, never as free. */
const clamp01 = (p: number): number => (Number.isNaN(p) ? 1 : p > 0 ? (p < 1 ? p : 1) : 0);
export interface JumpCostIn {
  faceS: number; holdMs: number; flightS: number;
  /** The coast after touchdown (`spec.settle - spec.flight`), NOT the full settle time of the jump spec. */
  settleS: number;
  /** Clamped to [0, 1]. */
  pMiss: number; damage: number; maxHealth: number;
}
export function jumpCost(j: JumpCostIn): number {
  return j.faceS + j.holdMs / 1000 + j.flightS + j.settleS + clamp01(j.pMiss) * MISS_COST_S + damageCost(j.damage, j.maxHealth);
}

export interface DropCostIn { stepOffS: number; heightM: number; pMiss: number; damage: number; maxHealth: number }
export function dropCost(d: DropCostIn): number {
  const fallS = Math.sqrt((2 * Math.max(0, d.heightM)) / GRAVITY);
  return d.stepOffS + fallS + clamp01(d.pMiss) * MISS_COST_S + damageCost(d.damage, d.maxHealth);
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26 erf, error under 1.5e-7). */
function phi(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
/** P(|N(0, sigma)| <= half). */
const within = (half: number, sigma: number): number => (sigma > 0 ? 2 * phi(half / sigma) - 1 : half > 0 ? 1 : 0);

export interface MissWindowIn {
  /** Width of the hold times that still land on the floor, ms (the window is centred on the planned hold). */
  holdWindowMs: number;
  sigmaHoldMs?: number;
  /** Charge time in seconds that scales the default hold sigma (default 1.0). */
  chargeSeconds?: number;
  /** Depth of the landing along the jump, metres (centred on the planned take-off error of zero). */
  landingDepthM: number;
  sigmaPosM?: number;
}
/**
 * The probability a jump misses: the hold error or the take-off error falls outside its window (independent normals).
 * Falls as a window widens and rises as a sigma grows.
 */
export function missRiskFromWindow(w: MissWindowIn): number {
  const pHold = within(Math.max(0, w.holdWindowMs) / 2, w.sigmaHoldMs ?? holdSigmaMs(w.chargeSeconds));
  const pPos = within(Math.max(0, w.landingDepthM) / 2, w.sigmaPosM ?? SIGMA_POS_M);
  return Math.min(1, Math.max(0, 1 - pHold * pPos));
}

/**
 * The A* heuristic: the time to cover `horizDistM` flat out; 0 when `maxHorizSpeedMps <= 0` (no information, still admissible).
 * Admissible only under these preconditions:
 *  - `maxHorizSpeedMps >= RUN_ANIM_SPEED * runRate`, the fastest any leg moves horizontally;
 *  - a drop's step-off is at least 1/ln 20 s (about 0.334 s), the time the coast after a stop (distance v/ln 20) takes at that
 *    speed, so a leg whose distance includes the coast still costs at least distance / vmax.
 */
export const heuristicS = (horizDistM: number, maxHorizSpeedMps: number): number =>
  maxHorizSpeedMps > 0 ? Math.max(0, horizDistM) / maxHorizSpeedMps : 0;
