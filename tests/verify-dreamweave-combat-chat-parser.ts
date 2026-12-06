import { describe, expect, it } from 'vitest';
import { COMBAT_CHAT_TYPES, parseCombatChatLine } from '../packages/renderer/src/dreamweave/combat/combatChatParser.js';
import {
  fromAttackerNotification, fromDefenderNotification, fromEvasionAttacker, fromEvasionDefender,
} from '../packages/renderer/src/dreamweave/combat/combatEvents.js';
import type { CombatTextEvent } from '../packages/renderer/src/dreamweave/combat/types.js';

const named = (name: string, amount: number, kind: CombatTextEvent['kind'], crit = false, small = false): CombatTextEvent =>
  ({ over: 'named', name, amount, kind, crit, small });
const self = (amount: number, kind: CombatTextEvent['kind'], crit = false, small = false): CombatTextEvent =>
  ({ over: 'self', name: null, amount, kind, crit, small });

// [row, line, chatType, expected]. Lines are the ACE format strings (origin/master a1bdf20a6) rendered with sample values.
const ROWS: Array<[string, string, number, CombatTextEvent | null]> = [
  ['A1', 'Critical hit! Overpower! Sneak Attack! You hit Drudge Skulker for 120 points with Flame Bolt VI. Your critical hit was avoided with their augmentation!', 7, named('Drudge Skulker', 120, 'damage', true)],
  ['A1 verb', 'You scratch Drudge Skulker for 3 points with Flame Bolt I.', 7, named('Drudge Skulker', 3, 'damage')],
  ['A1b ward', 'You hit Ward Golem for 45 points with Flame Bolt VII. (Ward: 1,234 remaining)', 7, named('Ward Golem', 45, 'damage')],
  ['A1b shattered', 'You hit Ward Golem for 45 points with Flame Bolt VII. (Ward shattered)', 7, named('Ward Golem', 45, 'damage')],
  ['A1b crit-prot + ward', 'Critical hit! You hit Ward Golem for 45 points with Flame Bolt VII. Your critical hit was avoided with their augmentation! (Ward: 9 remaining)', 7, named('Ward Golem', 45, 'damage', true)],
  ['A1c', 'You hit Guard for Hire for 12 points with Flame Bolt I.', 7, named('Guard for Hire', 12, 'damage')],
  ['A1 commas', 'You hit Drudge Skulker for 1,204 points with Flame Bolt VI.', 7, named('Drudge Skulker', 1204, 'damage')],
  ['A2', 'Critical hit! Drudge Skulker hits you for 35 points with Flame Bolt II. Your augmentation allows you to avoid a critical hit!', 7, self(35, 'damage', true)],
  ['A2 plain', 'Drudge Skulker hits you for 35 points with Flame Bolt II.', 7, self(35, 'damage')],
  ['A3', 'With Harm Other VI you drain 88 points of health from Drudge Skulker.', 7, named('Drudge Skulker', 88, 'damage')],
  ['A3 ward', 'With Harm Other VI you drain 88 points of health from Ward Golem. (Ward shattered)', 7, named('Ward Golem', 88, 'damage')],
  ['A3 stamina', 'With Drain Stamina Other I you drain 20 points of stamina from Drudge.', 7, null],
  ['A4', 'Drudge Shaman casts Harm Other II and drains 40 points of your health.', 7, self(40, 'damage')],
  ['A4 mana', 'Drudge Shaman casts Drain Mana Other II and drains 40 points of your mana.', 7, null],
  ['B1', 'Drudge Skulker resists your spell', 7, named('Drudge Skulker', 0, 'resist', false, true)],
  ['B2', 'You resist the spell cast by Drudge Shaman', 7, null],
  ['C1 heal', 'You cast Heal Self VI and restore 120 points of your health.', 7, self(120, 'heal')],
  ['C1 harm', 'You cast Harm Self I and drain 10 points of your health.', 7, self(10, 'damage')],
  ['C1 stamina', 'You cast Revitalize Self I and restore 10 points of your stamina.', 7, null],
  ['C2', 'Aun Healer casts Heal Other VI and restores 150 points of your health.', 7, self(150, 'heal')],
  ['C3', 'With Heal Other VI you restore 150 points of health to Bob.', 7, null],
  ['C4', 'You gain 25 points of health due to Bob casting Drain Health Other V on Drudge Skulker', 7, self(25, 'heal')],
  ['C5', 'You gain 52 points of health due to casting Drain Health Other I on Olthoi Warrior', 7, self(52, 'heal')],
  ['C6 gain', 'You gain 30 points of health due to Bob casting Infuse Health Other on you', 7, self(30, 'heal')],
  ['C6 lose', 'You lose 52 points of health due to Drudge Shaman casting Drain Health Other I on you', 7, self(52, 'damage')],
  ['C7', 'You lose 40 points of health due to casting Infuse Health Other I on Bob', 7, null],
  ['C6 mana', 'You lose 12 points of mana due to Zofrit Zefir casting Drain Mana Other II on you', 7, null],
  ['C8', 'You cast Stamina to Health Self VI on yourself and lose 100 points of stamina and also gain 80 points of health', 7, self(80, 'heal')],
  ['C8 health lost', 'You cast Health to Stamina Self VI on yourself and lose 100 points of health and also gain 80 points of stamina', 7, null],
  ['D1 expert', 'You expertly heal yourself for 87 Health points. Your Healing Kit has 4 uses left.', 0, self(87, 'heal', true)],
  ['D1 plain', 'You heal yourself for 87 Health points. Your Healing Kit is used up.', 0, self(87, 'heal')],
  ['D1 Bob', 'You heal Bob for 50 Health points.', 0, null],
  ['D1 stamina', 'You heal yourself for 30 Stamina points.', 0, null],
  ['D2', 'Bob heals you for 50 Health points.', 0, self(50, 'heal')],
  ['E1 heal', 'You receive 12 points of periodic healing.', 0, self(12, 'heal', false, true)],
  ['E1 harm', 'You receive 12 points of periodic harm.', 6, self(12, 'damage', false, true)],
  ['E2', 'You receive 15 points of periodic damage.', 6, self(15, 'damage', false, true)],
  ['E2 nether', 'You receive 15 points of periodic nether damage.', 7, self(15, 'damage', false, true)],
  ['E3', 'You hit Drudge Skulker for 22 points of periodic nether damage!', 7, named('Drudge Skulker', 22, 'damage', false, true)],
  ['E4', 'With Surge of Affliction you hit 30 points of health from Drudge Skulker!', 7, named('Drudge Skulker', 30, 'damage', false, true)],
  ['E5', 'You bleed Drudge Skulker for 9 points of periodic health damage!', 0x16, named('Drudge Skulker', 9, 'damage', false, true)],
  ['E6', 'Your acid deals 1,204 points of periodic damage to Drudge Skulker!', 0x16, named('Drudge Skulker', 1204, 'damage', false, true)],
  ['F1', "Critical hit! Recklessness! Hunter's Echo deals 64 points of pierce damage to Drudge Skulker!", 0x16, named('Drudge Skulker', 64, 'damage', true)],
  ['F1 no type', "Hunter's Echo deals 64 points of damage to Drudge Skulker!", 0x16, named('Drudge Skulker', 64, 'damage')],
  ['F1 crit-prot', "Critical hit! Hunter's Echo deals 64 points of pierce damage to Drudge Skulker! Your critical hit was avoided with their augmentation!", 0x16, named('Drudge Skulker', 64, 'damage', true)],
];

describe('combat chat parser', () => {
  it.each(ROWS)('catalogue %s', (_row, line, type, expected) => {
    expect(parseCombatChatLine(line, type)).toEqual(expected);
  });

  it('E6 is a small DoT tick, not an F1 type-word match', () => {
    const e = parseCombatChatLine('Your acid deals 1,204 points of periodic damage to Drudge Skulker!', 0x16);
    expect(e?.small).toBe(true);
    expect(e?.name).toBe('Drudge Skulker');
  });

  it('chat type gate', () => {
    expect([...COMBAT_CHAT_TYPES].sort((a, b) => a - b)).toEqual([0, 6, 7, 0x15, 0x16]);
    expect(parseCombatChatLine('You hit Drudge Skulker for 120 points with Flame Bolt VI.', 3)).toBeNull();
  });

  it('unmatched lines are ignored', () => {
    expect(parseCombatChatLine('Welcome to Dereth!', 7)).toBeNull();
    expect(parseCombatChatLine('', 7)).toBeNull();
  });
});

describe('notification mapping', () => {
  it('attacker / defender / evade', () => {
    expect(fromAttackerNotification({ defenderName: 'Drudge', damage: 7, critical: true }))
      .toEqual({ over: 'named', name: 'Drudge', amount: 7, kind: 'damage', crit: true, small: false });
    expect(fromDefenderNotification({ damage: 5, critical: false }))
      .toEqual({ over: 'self', name: null, amount: 5, kind: 'damage', crit: false, small: false });
    expect(fromEvasionAttacker('Drudge'))
      .toEqual({ over: 'named', name: 'Drudge', amount: 0, kind: 'evade', crit: false, small: true });
    expect(fromEvasionDefender())
      .toEqual({ over: 'self', name: null, amount: 0, kind: 'evade', crit: false, small: true });
  });
});
