/**
 * DreamWeave fork: the Auto Target option passes over the Allegiance Avatar that fights beside the player (owner 2026-12-31).
 * The server sends that Avatar as attackable so it can be healed, so retail's pick would take it when it is the nearest.
 * The player's own select keys must still reach it.
 */
import { describe, expect, it } from 'vitest';
import { AttackRequestController, type AttackRequestDeps } from '../packages/renderer/src/controllers/AttackRequest.js';
import { SelectionType, selectCycle, type SelectNextCandidate, type SelectNextContext } from '../packages/renderer/src/controllers/SelectNext.js';
import { ALLEGIANCE_AVATAR_FIGHTER_WCID, autoTargetPick } from '../packages/renderer/src/dreamweave/combat/friendlyFighter.js';

const AVATAR = 0x80000010, NEAR = 0x80000011, FAR = 0x80000012;
const WCIDS = new Map([[AVATAR, ALLEGIANCE_AVATAR_FIGHTER_WCID], [NEAR, 7], [FAR, 7]]);
const at = (guid: number, dx: number): SelectNextCandidate => ({ guid, dx, dy: 0, dz: 0, bitfield: 0x10, physicsState: 0, showableOnRadar: true, present: true });
const ctx: SelectNextContext = { playerGuid: 0x50000001, outside: true, meleeOrMissile: true, isAttackable: () => true, isFellow: () => false };

/** The controller as main.ts wires it: the target just died, and what Auto Target selects next (0: nothing). */
function afterKill(candidates: SelectNextCandidate[]): number {
  let selected = 0;
  const deps: AttackRequestDeps = {
    now: () => 1000, getTarget: () => 0, isAttackable: () => true, inReadyPosition: () => true, combatMode: () => 'melee', currentStyle: () => 0,
    sliderPower: () => 0.5, autoRepeat: () => false, sendAttack: () => {}, setPowerBarLevel: () => {}, showError: () => {}, sendCancelAttack: () => {},
    autoTarget: () => true, lastAttacker: () => 0, objectPresent: () => false, selectObject: () => {},
    selectNextCompassItem: () => { selected = autoTargetPick(candidates, ctx, (g) => WCIDS.get(g)); },
  };
  new AttackRequestController(deps).onSelectionChanged(0);
  return selected;
}

describe('Auto Target and the fighting Allegiance Avatar', () => {
  it('takes the nearest monster, not the Avatar standing closer', () => {
    expect(afterKill([at(AVATAR, 2), at(FAR, 9), at(NEAR, 5)])).toBe(NEAR);
  });

  it('selects nothing when only the Avatar is near', () => {
    expect(afterKill([at(AVATAR, 2)])).toBe(0);
  });

  // selectCycle only: that main.ts hands the select keys the unfiltered list is not covered here.
  it('selectCycle, which the select keys run, still takes the Avatar', () => {
    const none = { guid: 0, offset: null };
    for (const type of [SelectionType.Monster, SelectionType.CompassItem]) expect(selectCycle([at(AVATAR, 2), at(NEAR, 5)], ctx, none, type, 'closest')).toBe(AVATAR);
  });
});
