/**
 * BUG.combat-mode-kept-over-relog (2026-12-29, reported by RynthLink's author) - a player who logged out with a weapon drawn came
 * back with the page still in melee. The server starts every login in peace. DreamWeave's says so half a second after the login, another
 * ACE may never say it, and until then a request for melee was no change and did nothing.
 *
 * Drives what teardownWorldState (packages/renderer/src/main.ts) calls, on the shipped classes.
 */
import { describe, expect, it } from 'vitest';
import { CombatMode } from '../packages/shared/src/index.js';
import { CombatController } from '../packages/renderer/src/controllers/CombatController.js';
import {
  MODE_REFUSED_ERROR, PendingCombatMode, UnconfirmedCombatMode, endCombatModeSession, followModeRefusal,
} from '../packages/renderer/src/controllers/CombatModeChange.js';

const PEACE_STANCE = 0x8000003d;

function session(mode: CombatMode) {
  const controller = new CombatController(), hud = { combatMode: mode };
  const pending = new PendingCombatMode(), unconfirmed = new UnconfirmedCombatMode();
  controller.setCombatMode(mode);
  return {
    controller, hud, pending, unconfirmed,
    end: () => endCombatModeSession({ controller, hud, pending, unconfirmed }),
    /** main.ts's frame: the HUD's mode is written over the controller's. */
    frame: () => controller.setCombatMode(hud.combatMode),
  };
}

describe('the combat mode ends with the session', () => {
  for (const mode of [CombatMode.Melee, CombatMode.Missile, CombatMode.Magic]) {
    it(`${CombatMode[mode]}: the next login starts in peace, and stays there once frames run`, () => {
      const s = session(mode);
      s.controller.autoAttack = true;
      s.end();
      expect(s.controller.mode).toBe(CombatMode.NonCombat);
      expect(s.controller.autoAttack).toBe(false);
      s.frame();
      expect(s.controller.mode).toBe(CombatMode.NonCombat);
      expect(s.hud.combatMode).toBe(CombatMode.NonCombat);
    });
  }

  it('a change parked for a ready position is not sent in the next session', () => {
    const s = session(CombatMode.NonCombat);
    expect(s.pending.request(CombatMode.Melee, false)).toBe(false);
    s.end();
    expect(s.pending.poll(true)).toBe(CombatMode.Undef);
  });

  it('a refusal in the next session does not bring back the last session\'s mode', () => {
    const s = session(CombatMode.Melee);
    s.unconfirmed.sent(CombatMode.Melee, 0x8000003e, CombatMode.Magic, 1000);
    s.end();
    const put: number[] = [];
    const followed = followModeRefusal(s.unconfirmed, MODE_REFUSED_ERROR, 1100, {
      setMode: (m) => { put.push(m); }, stance: () => PEACE_STANCE, setStance: (v) => { put.push(v); },
    });
    expect(followed).toBe(false);
    expect(put).toEqual([]);
  });
});
