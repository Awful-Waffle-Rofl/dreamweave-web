/**
 * MOVE.observer-strafe-turn - the motion table state ANOTHER object's sequence
 * keeps between its movement messages, so an observer sees what the mover sees.
 *
 * Which of a held turn and sidestep plays as the substate and which as a
 * modifier, and how many times a modifier's velocity is counted, depends on
 * the order the commands reached the motion table (MotionTableState,
 * CMotionTable::GetObjectSequence @ 00522860 / re_modify @ 005222e0). A retail
 * observer gets that order from the messages themselves: every UpdateMotion is
 * CMotionInterp::move_to_interpreted_state @ 005289c0 -> apply_current_movement
 * -> apply_interpreted_movement @ 00528600, which runs the WHOLE state through
 * the object's own persistent motion table, forward first, then the sidestep
 * (or a stop of SideStepRight), then the turn (or a stop of TurnRight). So
 * Z, D, X (three messages) leaves the observer's table where the mover's own is:
 * the turn held in the modifier list with omega 0 and the sidestep velocity
 * counted twice - a fast straight strafe - and A, C with a tap of X leaves the
 * sidestep doubled under the still-turning substate.
 *
 * The web resolved each message on its own (RemoteMotion.resolveMotion), so an
 * observer saw a plain turn while the mover strafed straight, and the server's
 * position updates snapped the body back.
 */
import type { MotionTable } from '@ac/dat-parser';
import { MotionCommand } from '../animation/MotionCommands.js';
import { MotionTableState } from '../animation/MotionTableState.js';
import type { InterpretedMotion } from './RemoteMotion.js';
import type { SequencePhysics } from '../animation/SequenceFrame.js';

export class RemoteSequenceTable {
  readonly state: MotionTableState;
  /** The contact the last applyState saw (contact_allows_move for the forward command). */
  allowsMove = true;

  constructor(readonly table: MotionTable, readonly style: number) {
    this.state = new MotionTableState(table, () => style, () => {});
    this.state.reset(table.styleDefaults.get(style) ?? table.styleDefaults.get(table.defaultStyle) ?? MotionCommand.Ready);
  }

  /**
   * `CMotionInterp::apply_interpreted_movement @ 00528600` (no standing long
   * jump for another object): with contact refusing the forward command the
   * sequence gets Falling at speed 1 in place of the forward and sidestep;
   * otherwise the forward, then the sidestep or a stop of SideStepRight; then
   * the turn or a stop of TurnRight. `st` holds the adjusted commands (the
   * Right-hand turn / sidestep at a signed speed).
   */
  applyState(st: InterpretedMotion, allowsMove: boolean): void {
    const ts = this.state;
    this.allowsMove = allowsMove;
    if (!allowsMove) {
      ts.doMotion(MotionCommand.Falling, 1);
    } else {
      ts.doMotion(st.forward || MotionCommand.Ready, st.forward ? st.forwardSpeed : 1);
      if (st.sidestep) ts.doMotion(st.sidestep, st.sidestepSpeed);
      else ts.stopMotion(MotionCommand.SideStepRight);
    }
    if (st.turn) ts.doMotion(st.turn, st.turnSpeed);
    else ts.stopMotion(MotionCommand.TurnRight);
  }

  /** The sequence's velocity / omega now (object-local AC axes). */
  physics(): SequencePhysics {
    return this.state.physics();
  }
}
