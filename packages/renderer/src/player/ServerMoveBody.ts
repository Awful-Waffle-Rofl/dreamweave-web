/**
 * What moves the local player's body while a server MoveTo / TurnTo drives it
 * (a walk to a door, NPC or item you used, a melee charge, the cast turn).
 *
 * Retail's MoveToManager only issues motion commands: MoveToManager::_DoMotion
 * @ 00529010, BeginTurnToHeading @ 00529b90, HandleTurnToHeading @ 0052a0c0.
 * The body then moves like any other motion, by the offset its sequence
 * produces (CPhysicsObj::UpdatePositionInternal @ 00512c30 over
 * CSequence::apply_physics @ 00524ab0). A MoveTo walk is therefore the walk
 * cycle's own root motion for the current stance (peace 2.60 m/s, magic 1.22,
 * melee 1.36, bow 1.15 on the human table), the run cycle's 4.0 m/s x run rate,
 * the start link's slow first steps and the stop link's coast on arrival.
 *
 * With a motion table loaded the sequence moves the body in the same physics
 * substeps as keyboard movement (CameraController.sequenceStep, collided by
 * stepPlayerMovement), the MoveTo's commands reaching the table through
 * approachAnimInput, so this module moves nothing: it only reports the
 * heading the MoveTo turns by and what the animation input should show. The
 * constant-speed walk (WALK_ANIM_SPEED / RUN_ANIM_SPEED x the command's speed)
 * is the fallback for a body with no motion table yet.
 *
 * The turn leg stays here in both modes: PLAYER_TURN_OMEGA x the turn's speed
 * is what the human table's TurnRight carries (-1.5 rad/s at speed 1), and the
 * heading is the MoveToManager's to snap on arrival (HandleTurnToHeading).
 */
import { RUN_ANIM_SPEED, WALK_ANIM_SPEED } from '@ac/shared';
import { MotionCommand } from '../animation/MotionCommands.js';
import { PLAYER_TURN_OMEGA } from '../controllers/MoveToManager.js';
import type { InterpretedMotion } from '../world/RemoteMotion.js';
import { stepMoveToMotion, type MovementServices, type MovementStepState } from './OutdoorMovement.js';

/** The locomotion a MoveTo is driving this frame (CharacterAnimController's input through approachAnimInput). */
export interface MoveToDrive {
  forward: boolean; running: boolean; turn: 'left' | 'right' | null;
  /** The forward command's speed as the MoveToManager issued it (a use-walk 1, a melee charge 1.5 x run rate); set when forward. */
  forwardSpeed?: number;
  /** The turn command's signed speed as the MoveToManager issued it (a charge's aux turn 1.5 x run factor); set when turning. */
  turnSpeed?: number;
}

export interface ServerMoveBodyResult {
  /** The player's heading after the MoveTo's turn. */
  yaw: number;
  /** The body's position after a fallback constant-speed walk; null = the sequence moved it (or nothing to move). */
  moved: { x: number; z: number } | null;
  /** The drive the animation input follows next frame; null = the MoveTo issued no locomotion. */
  drive: MoveToDrive | null;
}

/**
 * Whether a server MoveTo / TurnTo is turning the body this frame: one is running AND its turn command is up (the `st.turn` that
 * serverMoveBodyStep turns the yaw by). A move that is active but turns nothing (no ground contact, waiting for its target or the
 * player's motions, a straight leg) leaves the body to whatever else turns it, an agent steer target included.
 */
export function serverMoveTurning(movingTo: boolean, st: Pick<InterpretedMotion, 'turn'>): boolean {
  return movingTo && st.turn !== 0;
}

/**
 * main.ts's wiring of the camera's steer gate (CameraController.serverMoveActive): an agent steer target is dropped while a server
 * turn runs (serverMoveTurning), reading the manager and the motion live each frame (the manager is created later than the camera).
 */
export function wireServerTurnGate(
  camera: { serverMoveActive: (() => boolean) | null },
  moveTo: () => { isMovingTo(): boolean } | null,
  motion: Pick<InterpretedMotion, 'turn'>,
): void {
  camera.serverMoveActive = () => serverMoveTurning(moveTo()?.isMovingTo() ?? false, motion);
}

export function serverMoveBodyStep(a: {
  /** The interpreted state the MoveToManager's _DoMotion / _StopMotion drive. */
  st: InterpretedMotion;
  /** True when the player's motion table is loaded: the sequence moves the body. */
  sequenced: boolean;
  yaw: number;
  /** The frame's physics seconds. */
  physDt: number;
  state: MovementStepState;
  steps: readonly number[];
  services: MovementServices;
}): ServerMoveBodyResult {
  const { st } = a;
  const forward = st.forward === MotionCommand.RunForward || st.forward === MotionCommand.WalkForward;
  let yaw = a.yaw;
  if (st.turn) yaw += PLAYER_TURN_OMEGA * st.turnSpeed * a.physDt;
  let moved: { x: number; z: number } | null = null;
  if (forward && !a.sequenced) {
    const speed = (st.forward === MotionCommand.RunForward ? RUN_ANIM_SPEED : WALK_ANIM_SPEED) * st.forwardSpeed;
    // Collided like keyed movement (OutdoorMovement.stepMoveToMotion).
    moved = stepMoveToMotion(a.state, yaw, speed, a.steps, a.services);
  }
  const drive = forward || st.turn
    ? { forward, ...(forward ? { forwardSpeed: st.forwardSpeed } : {}), ...(st.turn ? { turnSpeed: st.turnSpeed } : {}), running: st.forward === MotionCommand.RunForward, turn: st.turn ? (st.turnSpeed >= 0 ? 'right' as const : 'left' as const) : null }
    : null;
  return { yaw, moved, drive };
}
