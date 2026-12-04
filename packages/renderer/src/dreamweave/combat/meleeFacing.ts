/**
 * DreamWeave: the local player faces its melee target for the whole attack chain, and follows it if it moves.
 *
 * Owner report (2026-12-03): "Melee attacking an enemy allows you to attack despite not facing the enemy. Retail
 * will always face directly at the target, and follow it if it moves."
 *
 * Why the client has to do it. ACE turns the player only when an attack STARTS in range: HandleActionTargetedMelee-
 * Attack_Inner sends a TurnToObject (Rotate) and swings after the turn's estimated time, and a charge is a MoveTo
 * whose nodes face the target where it stood when the charge began. A repeat swing in range (MeleeRepeatDecision.
 * Continue) is sent with no turn at all, so a target that steps around the player, or a player nudged by a body,
 * leaves every later swing aimed at the old heading while it still hits. Outside a server MoveTo / TurnTo nothing
 * on this client turned the local player toward anything: the MoveTo's Sticky flag, which retail turns into a
 * StickyManager that faces the target every frame (adjust_offset), is dropped for our own character (its
 * MoveToHost has no stickTo), and the port's StickyManager lets go after one second anyway.
 *
 * What this does. While the player is in melee and an attack of theirs is engaged (the server owes an answer, a
 * swing is in progress, or Repeat Attacks is running), the player is on the ground, no server MoveTo / TurnTo is
 * steering them and they are not steering themselves, their heading turns toward the target at the player's
 * running turn rate (the same rate keyboard turning and the server's TurnTo use), never past it. Facing only: the
 * position is never touched (dreamweave/world/actionRootMotion.ts keeps attacks from moving the player). The new
 * heading reaches the server through the ordinary position-event rule (network/MovementSync.ts), as retail's
 * sticky turn does.
 */
import { RUN_TURN_FACTOR } from '@ac/shared';
import { headingFromTo } from '../../world/Heading.js';
import type { SeqV3 } from '../../animation/SequenceFrame.js';
import { PLAYER_TURN_OMEGA } from '../../controllers/MoveToManager.js';

/** The tracking turn rate, rad/s: the player's turn cycle omega at the run turn factor. */
export const MELEE_FACING_TURN_RATE = PLAYER_TURN_OMEGA * RUN_TURN_FACTOR;
/** Within this many degrees the player counts as facing the target (no turn). */
export const MELEE_FACING_TOLERANCE_DEG = 1;
/**
 * The widest gap (m, between the two bodies, flat) at which the player still tracks: ACE's ReacquireDistance,
 * past which the server ends a repeat rather than closing back in (Player_Melee.cs).
 */
export const MELEE_FACING_MAX_GAP = 15;

/** The signed turn (degrees, positive = clockwise / TurnRight) from `heading` to `desired`, in (-180, 180]. */
export function signedHeadingDelta(heading: number, desired: number): number {
  let d = (desired - heading) % 360;
  if (d <= -180) d += 360;
  else if (d > 180) d -= 360;
  return d;
}

/**
 * One frame of tracking: the signed turn (degrees) that brings `heading` toward `desired` at `rateRadPerSec`
 * over `dt` seconds, never past it; 0 when already within MELEE_FACING_TOLERANCE_DEG.
 */
export function meleeFacingTurn(heading: number, desired: number, dt: number, rateRadPerSec = MELEE_FACING_TURN_RATE): number {
  const d = signedHeadingDelta(heading, desired);
  if (Math.abs(d) <= MELEE_FACING_TOLERANCE_DEG || !(dt > 0)) return 0;
  const step = (rateRadPerSec * dt * 180) / Math.PI;
  return Math.abs(d) <= step ? d : Math.sign(d) * step;
}

export interface MeleeFacingDeps {
  /** The edition switch (isDreamWeave()); false = this never turns anyone. */
  enabled(): boolean;
  /** The player is in melee combat mode. */
  inMelee(): boolean;
  /**
   * An attack of the player's is engaged: the server owes an answer, a swing is in progress, or Repeat Attacks is
   * running (AttackRequestController). A charge build that has not been sent yet is not engaged.
   */
  attackEngaged(): boolean;
  /** The attack target's guid (0 = none). */
  targetId(): number;
  /** That target's position (AC world axes) and radius, null when unknown or gone. */
  target(id: number): { pos: SeqV3; radius: number } | null;
  /** The player's position (AC world axes) and radius. */
  playerPosition(): SeqV3;
  playerRadius(): number;
  /** The player's compass heading (degrees, clockwise from north). */
  playerHeading(): number;
  /** Turn the player by `deltaDeg` (positive = clockwise). */
  turnPlayer(deltaDeg: number): void;
  /** A server MoveTo / TurnTo is steering the player (it owns the heading until it ends). */
  serverSteering(): boolean;
  /** The player is moving or turning themselves (a key, autorun, mouse turning). */
  playerSteering(): boolean;
  /** The player stands on the ground. */
  grounded(): boolean;
}

/** Whether the player should be tracking its target this frame, and the heading to it. */
export function meleeFacingGoal(deps: MeleeFacingDeps): number | null {
  if (!deps.enabled() || !deps.inMelee() || !deps.attackEngaged()) return null;
  if (deps.serverSteering() || deps.playerSteering() || !deps.grounded()) return null;
  const id = deps.targetId();
  if (!id) return null;
  const t = deps.target(id);
  if (!t) return null;
  const me = deps.playerPosition();
  const gap = Math.hypot(t.pos.x - me.x, t.pos.y - me.y) - deps.playerRadius() - t.radius;
  if (gap > MELEE_FACING_MAX_GAP) return null;
  return headingFromTo(me, t.pos);
}

/** One frame: turn the player toward its melee target when it should track. Returns the turn applied (degrees). */
export function updateMeleeFacing(deps: MeleeFacingDeps, dt: number): number {
  const goal = meleeFacingGoal(deps);
  if (goal === null) return 0;
  const turn = meleeFacingTurn(deps.playerHeading(), goal, dt);
  if (turn !== 0) deps.turnPlayer(turn);
  return turn;
}

/** The AttackRequestController state attackEngaged reads. */
export interface AttackChainState {
  attackServerResponsePending: boolean;
  attackInProgress: boolean;
  repeatAttacking: boolean;
}

/**
 * MeleeFacingDeps.attackEngaged from the attack request controller: an attack was sent and the server owes an
 * answer, a swing is in progress, or Repeat Attacks keeps the chain going. A key still held to build the bar is
 * not engaged yet (nothing has been sent).
 */
export function attackEngaged(state: AttackChainState | null, autoRepeat: boolean): boolean {
  if (!state) return false;
  return state.attackServerResponsePending || state.attackInProgress || (autoRepeat && state.repeatAttacking);
}
