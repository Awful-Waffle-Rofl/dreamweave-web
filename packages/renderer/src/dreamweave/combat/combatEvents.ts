import type { CombatTextEvent } from './types.js';

export function fromAttackerNotification(d: { defenderName: string; damage: number; critical: boolean }): CombatTextEvent {
  return { over: 'named', name: d.defenderName, amount: d.damage, kind: 'damage', crit: d.critical, small: false };
}

export function fromDefenderNotification(d: { damage: number; critical: boolean }): CombatTextEvent {
  return { over: 'self', name: null, amount: d.damage, kind: 'damage', crit: d.critical, small: false };
}

export function fromEvasionAttacker(targetName: string): CombatTextEvent {
  return { over: 'named', name: targetName, amount: 0, kind: 'evade', crit: false, small: true };
}

export function fromEvasionDefender(): CombatTextEvent {
  return { over: 'self', name: null, amount: 0, kind: 'evade', crit: false, small: true };
}
