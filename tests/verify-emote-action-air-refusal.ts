/**
 * CMotionInterp::DoInterpretedMotion @ 00528360 refuses any Action-class command (0x10000000) with no ground
 * contact (contact_allows_move @ 00528240 false) with 0x24. CommandInterpreter::MovePlayer @ 006b3f40 runs
 * StopCompletely first for an Action-class command, then DoMotion; its switch on the result has no 0x24 case, so
 * the refusal is silent: no line, the emote neither plays nor goes out as a MoveToState.
 *
 * runActionEmote (player/ActionEmote.ts) is what main.ts's triggerEmoteMotion runs after the combat-style refusal
 * and the state-emote branch.
 */
import { describe, it, expect } from 'vitest';
import { runActionEmote, actionMotionRefusedInAir, type ActionEmoteDeps } from '../packages/renderer/src/player/ActionEmote.js';
import { buildEmoteMotionMap } from '../packages/renderer/src/input/EmoteActionMap.js';
import { MotionCommand, isSubstateCommand } from '../packages/renderer/src/animation/MotionCommands.js';

function deps(grounded: boolean): { d: ActionEmoteDeps; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    d: {
      takeControlFromServer: () => calls.push('takeControl'),
      stopCompletely: () => calls.push('stopCompletely'),
      hasContact: () => grounded,
      play: (m) => calls.push(`play ${m.toString(16)}`),
      send: (m) => calls.push(`send ${m.toString(16)}`),
    },
  };
}

describe('Action-class emote with no ground contact (DoInterpretedMotion @ 00528360, 0x24)', () => {
  it('on the ground it plays and is sent, after the StopCompletely MovePlayer runs first', () => {
    const { d, calls } = deps(true);
    expect(runActionEmote(d, MotionCommand.Wave)).toBe(true);
    expect(calls).toEqual(['takeControl', 'stopCompletely', 'play 13000087', 'send 13000087']);
  });

  it('in the air it is refused: the StopCompletely still ran, but nothing plays and nothing is sent', () => {
    const { d, calls } = deps(false);
    expect(runActionEmote(d, MotionCommand.Wave)).toBe(false);
    expect(calls).toEqual(['takeControl', 'stopCompletely']);
  });

  it('every Emote key that is an Action-class command is refused in the air (the class bit, not a list)', () => {
    const actions = [...buildEmoteMotionMap().values()].filter((m) => !isSubstateCommand(m));
    expect(actions.length).toBeGreaterThan(40);
    for (const m of actions) {
      expect(actionMotionRefusedInAir(m, false), m.toString(16)).toBe(true);
      expect(actionMotionRefusedInAir(m, true), m.toString(16)).toBe(false);
    }
  });

  it('only the Action class: a substate command (Ready, Sitting) is not refused by this rule', () => {
    expect(actionMotionRefusedInAir(MotionCommand.Ready, false)).toBe(false);
    expect(actionMotionRefusedInAir(MotionCommand.Sitting, false)).toBe(false);
  });
});
