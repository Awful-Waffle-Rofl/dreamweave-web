/**
 * An evade plays no local 3D effect (BUG.invented-portal-burst-and-spell-effects):
 * ACE sends no script for it and the retail client adds none. The DreamWeave
 * combat overlay (owner decision 2026-12-05) does give an evade DOM text,
 * "Evade" over the player; that is a screen-space label, not an effect.
 *
 * (This file used to also pin FAITHFUL.337's defender floating "-N" spawn
 * position; BUG.floating-damage-numbers-invented removed floating combat
 * text, and the overlay now re-adds it behind the 'Floating combat text'
 * option. See tests/verify-combat-text-overlay-gated.ts.)
 */
import { describe, it, expect } from 'vitest';
import { fromEvasionDefender } from '../packages/renderer/src/dreamweave/combat/combatEvents.js';

describe('Evasion plays no local effect (BUG.invented-portal-burst-and-spell-effects)', () => {
  it('the SpellEffects sparkle API is gone', async () => {
    const { SpellEffects } = await import('../packages/renderer/src/effects/SpellEffects.js');
    expect((SpellEffects.prototype as unknown as Record<string, unknown>).createResistSparkle).toBeUndefined();
  });

  it('an evade defender event is DOM text over the player, nothing in 3D', () => {
    expect(fromEvasionDefender()).toMatchObject({ over: 'self', kind: 'evade' });
  });
});
