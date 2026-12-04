/**
 * ClientCombatSystem::OnAction @ 0056d890 hands the spell actions to HandleMagicAction @ 0056a6e0 only when the
 * client's combat mode is Magic (mode 2 / 4 go to HandleCombatAction, peace to nothing), and ACCmdInterp::OnAction
 * @ 0058b370 has no case for them, so a spell key outside magic mode does nothing: no cast, no stance change, no
 * message. The web client used to switch to Magic by itself and cast 500 ms later (main.ts sendCastSpellAction).
 *
 * Covers the key dispatcher (input/ActionDispatch.ts), which is where every spell key goes (Cast Current Spell, the
 * selection and tab walks, Spell Slot 1-12).
 */
import { describe, it, expect } from 'vitest';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.js';
import { ACT } from '../packages/renderer/src/input/KeybindDefaults.js';
import { CombatMode } from '../packages/shared/src/index.js';

const SPELL_KEYS: Array<[string, number]> = [
  ['Cast Current Spell', ACT.CastSpell],
  ['Next Spell', ACT.NextSpell], ['Previous Spell', ACT.PreviousSpell], ['First Spell', ACT.FirstSpell], ['Last Spell', ACT.LastSpell],
  ['Next Spell Tab', ACT.NextSpellTab], ['Previous Spell Tab', ACT.PreviousSpellTab], ['First Spell Tab', ACT.FirstSpellTab], ['Last Spell Tab', ACT.LastSpellTab],
  ...Array.from({ length: 12 }, (_, i): [string, number] => [`Spell Slot ${i + 1}`, ACT.SpellSlot1 + i]),
];

/** A host whose only live parts are the mode and the spell UI; anything else it is asked is a wrong path. */
function host(mode: CombatMode): { h: ActionHost; calls: string[] } {
  const calls: string[] = [];
  const ui = new Proxy({}, { get: (_t, k) => (..._a: unknown[]) => { calls.push(`ui.${String(k)}`); } });
  const h = new Proxy({ ui, camera: {}, inMagicMode: () => mode === CombatMode.Magic, emoteMotion: () => undefined } as unknown as ActionHost, {
    get(t, k) {
      if (k in t) return (t as unknown as Record<string | symbol, unknown>)[k];
      throw new Error(`a spell key touched host.${String(k)}`);
    },
  });
  return { h, calls };
}

describe('spell keys act only in magic mode (ClientCombatSystem::OnAction @ 0056d890)', () => {
  for (const mode of [CombatMode.NonCombat, CombatMode.Melee, CombatMode.Missile]) {
    it.each(SPELL_KEYS)(`${CombatMode[mode]}: %s does nothing (the key is consumed, no spell UI is touched)`, (_name, id) => {
      const { h, calls } = host(mode);
      expect(dispatchGameAction(id, h)).toBe(true);
      expect(calls).toEqual([]);
    });
  }

  it.each(SPELL_KEYS)('Magic: %s reaches the spell bar as before', (_name, id) => {
    const { h, calls } = host(CombatMode.Magic);
    expect(dispatchGameAction(id, h)).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/^ui\.(castFromSpellBar|castSelectedSpell|cycleSpellSelection|switchSpellBarTab)$/);
  });

  it('the spell keys are exactly HandleMagicAction\'s cases: 0x10000060-0x10000070 and 0x10000102-0x10000105', () => {
    const ids = SPELL_KEYS.map(([, id]) => id).sort((a, b) => a - b);
    const expected = [...Array.from({ length: 0x11 }, (_, i) => 0x10000060 + i), 0x10000102, 0x10000103, 0x10000104, 0x10000105];
    expect(ids).toEqual(expected);
  });

  it('keys that are not spell keys are untouched by the mode (the spellbook panel toggle works in any mode)', () => {
    const { h, calls } = host(CombatMode.NonCombat);
    expect(dispatchGameAction(ACT.ShowHideSpellManagementPanel, h)).toBe(true);
    expect(calls).toEqual(['ui.toggleMagicPanel']);
  });
});
