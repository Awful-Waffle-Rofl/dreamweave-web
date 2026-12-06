/** Shared types for the combat overlays. */

export type CombatTextKind = 'damage' | 'heal' | 'evade' | 'resist';

export interface CombatTextEvent {
  over: 'self' | 'named';
  name: string | null;
  amount: number;
  kind: CombatTextKind;
  crit: boolean;
  small: boolean;
}

export interface Vec3Like { x: number; y: number; z: number }

export interface NamedObject { guid: number; name: string; itemType: number; x: number; y: number; z: number }

export interface DebuffSlot {
  spellId: number;
  /** Infinity = no expiry. */
  expiresAtMs: number;
}
