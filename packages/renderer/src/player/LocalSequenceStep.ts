/**
 * The local player's body moves by its animation sequence, as retail's does
 * (BUG.local-movement-ignores-links, docs/movement-ab.md).
 *
 * `CPhysicsObj::UpdatePositionInternal @ 00512c30` builds an identity offset
 * frame, has `CPartArray::Update` advance the sequence by the quantum into it
 * (`CSequence::update_internal @ 005255d0`: every whole frame stepped over
 * combines that frame's root pos-frame, then `apply_physics @ 00524ab0` adds
 * the sequence velocity for 1 / framerate), scales the origin by `m_scale`
 * (zeroes it when the object is not on a walkable surface), and combines the
 * result onto `m_position`. So the player moves through whatever node is
 * playing: the Ready → Run start link's first slow steps, the Run → Ready
 * stop link's coast after the key is released, and a press made while the
 * stop link still plays waits for it (GetObjectSequence keeps the links and
 * only drops the cyclic tail) - unless it is made while the START link is
 * still playing, when remove_redundant_links @ 0051bf20 drops the stop link
 * and the second start link and the body keeps running (MotionManager.
 * removeRedundantLinks). The retail A/B capture
 * (tools/retail-movement-ab.ts) shows exactly that: four 0.5 s run taps cover
 * 7.45 m in retail, 13.2 m when the body moved at the run cycle's averaged
 * velocity from the first frame.
 *
 * Heading stays with CameraController (its keyboard turn takes the rate from
 * the motion table's omega, localTurnOmega below); the sequence's omega is
 * left out of the step so the offset is pure translation in the player's
 * frame.
 */
import type { SequenceMotion } from '../animation/SequenceFrame.js';
import { identityFrame } from '../animation/SequenceFrame.js';
import type { MotionManager } from '../animation/MotionManager.js';
import { sequencePhysicsFor, type InterpretedMotion } from '../world/RemoteMotion.js';

/** What localSequenceStep advances: an AnimatedEntity (or anything that steps a MotionManager with a root-motion sink). */
export interface SequencedBody {
  readonly motionManager: MotionManager;
  update(deltaTime: number, motion?: SequenceMotion): void;
}

/**
 * Advance `body`'s sequence by `dt` and return the root offset it produced,
 * player-local metres (x + right, y + ahead) × `scale`. `st` is the
 * interpreted state, which sets the sequence velocity (a modifier's — the
 * sidestep while running — on top of the cycle's). Null when the body has no
 * motion table yet (the caller falls back to the averaged velocity).
 */
export function localSequenceStep(body: SequencedBody, dt: number, st: InterpretedMotion, scale = 1): { x: number; y: number } | null {
  const mm = body.motionManager;
  const table = mm.activeMotionTable;
  if (!table) return null;
  // The turn stays in the state: it decides whether a sidestep is the
  // substate or a modifier (InterpretedMotion.turnFirst). Its omega is not
  // applied here — CameraController owns the heading.
  // The local player's motion-table state knows which of a turn and a
  // sidestep is the substate and which a modifier (MotionTableState); the
  // stateless resolution stands in without one.
  const physics = mm.motionTableState ? mm.motionTableState.physics() : sequencePhysicsFor(table, mm.currentStyleId || table.defaultStyle, st);
  const motion: SequenceMotion = { frame: identityFrame(), velocity: physics.velocity, omega: { x: 0, y: 0, z: 0 } };
  body.update(dt, motion);
  return { x: motion.frame.origin.x * scale, y: motion.frame.origin.y * scale };
}

/**
 * The local player's keyboard turn rate, rad/s about the vertical axis in the
 * motion table's sign (TurnRight is negative), from the sequence omega the
 * motion table's own state holds - or null when there is no table state to
 * ask (no motion table loaded yet) or the controller is not following the
 * keys (`suspended`: in the air or dead).
 *
 * Retail turns the body by the sequence's omega: CSequence::apply_physics
 * @ 00524ab0 rotates the offset frame by omega * quantum on every
 * UpdatePositionInternal @ 00512c30. The table state is the record of which
 * held turns the motion table kept: a turn pressed after a sidestep that a
 * backward step then demoted to a modifier is dropped by re_modify @ 005222e0
 * (MotionTableState), so Z, D, X held is a straight fast strafe in retail,
 * where a constant-rate turn would go on turning.
 *
 * `syncTable` brings the table up to the keys held right now (when a turn is
 * at stake: `turnKeyHeld`, or the table still turns) before it is read (the controller's own update with no time passing): retail's key
 * handler runs the motion command into the table at once, before the same
 * frame's UpdatePositionInternal, while our controller updates after the
 * camera, so without it every turn would start a frame late (about 2 degrees
 * at the run turn rate, measured against the retail sweep).
 *
 * In the air, and dead, the keys are not read (CharacterAnimController returns
 * before them), so the table state does not follow them and its last omega
 * would go on for good; the held key's constant rate stays in charge there.
 */
export function localTurnOmega(mm: MotionManager, suspended: boolean, turnKeyHeld: boolean, syncTable?: () => void): number | null {
  if (suspended) return null;
  // The table is brought up to date only when a turn is at stake (a turn key
  // is down, or the table still turns): any other frame leaves the
  // controller's own update order, and the sequence step's timing, alone.
  if (turnKeyHeld || (mm.motionTableState?.omega.z ?? 0) !== 0) syncTable?.();
  const state = mm.motionTableState;
  return state ? state.physics().omega.z : null;
}
