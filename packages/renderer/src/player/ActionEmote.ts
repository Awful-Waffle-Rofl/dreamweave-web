/**
 * An Action-class emote key / chat pose (CommandInterpreter::MovePlayer @ 006b3f40 -> CPhysicsObj::DoMotion), as
 * main.ts's triggerEmoteMotion runs it after the combat-style refusal and the state-emote branch.
 *
 * MovePlayer runs CommandInterpreter::StopCompletely (vslot +0xbc) FIRST for an Action-class command: the lists
 * clear, autorun ends, the body stops and a stopped MoveToState goes out. Only then does DoMotion reach
 * CMotionInterp::DoInterpretedMotion @ 00528360, which refuses any Action-class command with no ground contact
 * (contact_allows_move @ 00528240 false) with 0x24. MovePlayer's switch on the result has no 0x24 case, so the
 * refusal is silent: no line, the emote is not played and no emote MoveToState is sent.
 */

/** What an Action-class emote touches. */
export interface ActionEmoteDeps {
  /** ACCmdInterp::TakeControlFromServer (HandleKeyboardCommand's, before MovePlayer). */
  takeControlFromServer(): void;
  /** CommandInterpreter::StopCompletely: the lists, autorun, the body, the stopped MoveToState. */
  stopCompletely(): void;
  /** CMotionInterp::contact_allows_move: the body is on the ground (the airborne flag's opposite). */
  hasContact(): boolean;
  /** Play the one-shot on the local player. */
  play(motion: number): void;
  /** The emote's own MoveToState (what nearby players see it by). */
  send(motion: number): void;
}

/** CommandMask.Action (0x10000000): a one-shot command, the class DoInterpretedMotion refuses in the air. */
const ACTION_CLASS = 0x10000000;

/** True for a command DoInterpretedMotion @ 00528360 refuses with no ground contact (0x24). */
export function actionMotionRefusedInAir(motion: number, hasContact: boolean): boolean {
  return !hasContact && (motion & ACTION_CLASS) !== 0;
}

/** Runs an Action-class emote; returns whether it played (false: refused in the air, silently). */
export function runActionEmote(deps: ActionEmoteDeps, motion: number): boolean {
  deps.takeControlFromServer();
  deps.stopCompletely();
  if (actionMotionRefusedInAir(motion, deps.hasContact())) return false;
  deps.play(motion);
  deps.send(motion);
  return true;
}
