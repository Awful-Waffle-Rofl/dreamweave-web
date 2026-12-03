/**
 * DreamWeave: a spell projectile's white Setup light takes its element's colour (owner report 2026-12-03, "the
 * colour of the lighting does not match the colour of the spell"). Most retail projectile Setups carry a white light
 * (0x0200040D, shared by Flame, Frost, Force and Acid Bolt weenies: 0xffffffff, intensity 100, falloff 8).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { LightInfo } from '@ac/dat-parser/file-types/SetupModel.js';
import { initObjectLights, syncObjectLights, objectLightsOf, tintedLightColor } from '../packages/renderer/src/effects/ObjectLights.js';
import { lightColourRule } from '../packages/renderer/src/models/RetailLighting.js';
import { elementTintForName, NETHER_LIGHT_COLOR, spellLightTint, wireSpellLightTint } from '../packages/renderer/src/dreamweave/gfx/lights/spellLightTint.js';
import { elementLightColor, UI_EFFECTS_ACID, UI_EFFECTS_FIRE, UI_EFFECTS_FROST, UI_EFFECTS_LIGHTNING } from '../packages/renderer/src/dreamweave/gfx/lights/weaponLights.js';

const WHITE_BOLT: LightInfo = {
  viewerSpaceLocation: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as LightInfo['viewerSpaceLocation'],
  color: 0xffffffff, intensity: 100, falloff: 8, coneAngle: 0,
};
const LIGHTNING_BOLT: LightInfo = { ...WHITE_BOLT, color: 0xffc800ff };

afterEach(() => { lightColourRule.value = 'rgb'; });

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

describe('spell light tint: ObjectLights applies it to white DAT lights only', () => {
  const fire = elementLightColor(UI_EFFECTS_FIRE)!;

  it('a white light takes the tint; a coloured light keeps its own; no tint keeps white', () => {
    const [w] = initObjectLights(new THREE.Group(), [WHITE_BOLT], false, null, fire);
    expect([w.color.r, w.color.g, w.color.b]).toEqual([fire[0], fire[1], fire[2]].map((v) => expect.closeTo(v, 6)));
    expect(w.intensity).toBe(100);
    expect(w.decay).toBe(100); // the DAT dynamic tag the High pool reads
    const [c] = initObjectLights(new THREE.Group(), [LIGHTNING_BOLT], false, null, fire);
    expect([c.color.r, c.color.g, c.color.b]).toEqual([0xc8 / 255, 0, 1].map((v) => expect.closeTo(v, 6)));
    const [n] = initObjectLights(new THREE.Group(), [WHITE_BOLT], false, null, null);
    expect([n.color.r, n.color.g, n.color.b]).toEqual([1, 1, 1]);
  });

  it('the 1999 colour rule keeps every light white, tint or not', () => {
    lightColourRule.value = 'intensityOnly';
    const c = tintedLightColor(0xffffffff, fire);
    expect([c.r, c.g, c.b]).toEqual([1, 1, 1]);
  });

  it('syncObjectLights passes the tint through on the LightingOn edge', () => {
    const root = new THREE.Group();
    syncObjectLights(root, new Map([[0, WHITE_BOLT]]), PhysicsState.Missile | PhysicsState.LightingOn, null, fire);
    const [pl] = objectLightsOf(root);
    expect(pl.color.g).toBeCloseTo(fire[1], 6);
  });

  it('a lazy tint is asked only when lights are created, not on every sync', () => {
    let asked = 0;
    const tint = (): typeof fire => { asked++; return fire; };
    const root = new THREE.Group();
    syncObjectLights(root, new Map(), PhysicsState.Missile | PhysicsState.LightingOn, null, tint); // no lights
    syncObjectLights(root, new Map([[0, WHITE_BOLT]]), PhysicsState.Missile, null, tint); // LightingOn off
    expect(asked).toBe(0);
    syncObjectLights(root, new Map([[0, WHITE_BOLT]]), PhysicsState.Missile | PhysicsState.LightingOn, null, tint);
    syncObjectLights(root, new Map([[0, WHITE_BOLT]]), PhysicsState.Missile | PhysicsState.LightingOn, null, tint); // already lit
    expect(asked).toBe(1);
    expect(objectLightsOf(root)[0].color.g).toBeCloseTo(fire[1], 6);
  });
});
