/**
 * DreamWeave: a spell projectile's white Setup light takes its element's colour (owner report 2026-12-03, "the
 * colour of the lighting does not match the colour of the spell"). Most retail projectile Setups carry a white light
 * (0x0200040D, shared by Flame, Frost, Force and Acid Bolt weenies: 0xffffffff, intensity 100, falloff 8).
 */
import { describe, it, expect } from 'vitest';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { elementTintForName, NETHER_LIGHT_COLOR, spellLightTint, wireSpellLightTint } from '../packages/renderer/src/dreamweave/gfx/lights/spellLightTint.js';
import { elementLightColor, UI_EFFECTS_ACID, UI_EFFECTS_FIRE, UI_EFFECTS_FROST, UI_EFFECTS_LIGHTNING } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.js';

describe('spell light tint: the element a name names', () => {
  it('retail projectile names map to the elemental weapon palette', () => {
    expect(elementTintForName('Flame Bolt')).toEqual(elementLightColor(UI_EFFECTS_FIRE));
    expect(elementTintForName('Frost Bolt')).toEqual(elementLightColor(UI_EFFECTS_FROST));
    expect(elementTintForName('Acid Stream')).toEqual(elementLightColor(UI_EFFECTS_ACID));
    expect(elementTintForName('Lightning Arc')).toEqual(elementLightColor(UI_EFFECTS_LIGHTNING));
    expect(elementTintForName('Nether Bolt')).toEqual(NETHER_LIGHT_COLOR);
    expect(elementTintForName('Hail of Ice')).toEqual(elementLightColor(UI_EFFECTS_FROST));
    expect(elementTintForName('Incineration')).toEqual(elementLightColor(UI_EFFECTS_FIRE));
  });

  it('physical projectiles and non-element words keep white', () => {
    for (const n of ['Force Bolt', 'Whirling Blade', 'Shock Wave', 'Justice', 'Device', 'Spiced Ham', '', undefined]) expect([n, elementTintForName(n)]).toEqual([n, null]);
  });

  it('only projectiles (PhysicsState Missile) are tinted: not portals, creatures or players (review 2026-12-03)', () => {
    const base = { name: 'Flame Bolt', itemType: 0, objectDescFlags: 0, physicsState: PhysicsState.Missile | PhysicsState.LightingOn };
    expect(spellLightTint(base)).toEqual(elementLightColor(UI_EFFECTS_FIRE));
    expect(spellLightTint({ ...base, name: 'Consuming Flames', physicsState: PhysicsState.Static | PhysicsState.LightingOn })).toBeNull();
    expect(spellLightTint({ ...base, name: 'Lightning Cistern Core Extreme', physicsState: PhysicsState.Static | PhysicsState.LightingOn })).toBeNull();
    expect(spellLightTint({ ...base, itemType: ItemType.Creature })).toBeNull();
    expect(spellLightTint({ ...base, objectDescFlags: ObjectDescriptionFlag.Player })).toBeNull();
  });

  it('wires only in the DreamWeave edition', () => {
    const om = { objectLightTint: null as null | ((o: { name: string; itemType: number; objectDescFlags: number; physicsState: number }) => unknown) };
    wireSpellLightTint(false, om as never);
    expect(om.objectLightTint).toBeNull();
    wireSpellLightTint(true, om as never);
    expect(om.objectLightTint).toBe(spellLightTint);
  });
});

// What acgl2 does with the tint (a white Setup light takes it, a coloured one does not, 1999 keeps white) is pinned where the lights are built: tests/verify-acgl2-object-lights.ts.
