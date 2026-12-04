import { describe, it, expect } from 'vitest';
import { EquipMask, getMaxMissileRange, missileVelocityKnown, appraisedMissileVelocity } from '@ac/shared';
import type { EquippedItem } from '@ac/shared';
import {
  RING_DEFAULT_METERS, wieldedMissileGuid, weaponRingMeters, appraisalToRequest, type WeaponProfileRaw,
} from '../packages/renderer/src/ui/radar/weaponRing.js';

const item = (id: number, slot: EquipMask, maxStackSize?: number): EquippedItem =>
  ({ id, weenieClassId: id, name: `i${id}`, slot, maxStackSize } as unknown as EquippedItem);
const bow = (id = 100) => item(id, EquipMask.MissileWeapon);
const sword = item(200, EquipMask.MeleeWeapon);
const profiles = (o: Record<number, WeaponProfileRaw>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

describe('missileVelocityKnown', () => {
  it('is false exactly when appraisedMissileVelocity substitutes', () => {
    for (const [v, e] of [[1, 0], [0, 0], [1, 1], [24, 0], [5.45, 1], [0, 1], [2, 0]] as const) {
      expect(missileVelocityKnown(v, e)).toBe(appraisedMissileVelocity(v, e) === v);
    }
    expect(missileVelocityKnown(1.0, 0)).toBe(false);
    expect(missileVelocityKnown(0, 0)).toBe(false);
    expect(missileVelocityKnown(1.0, true)).toBe(true);
  });
});

describe('weaponRingMeters', () => {
  it('uses the real range for a known velocity', () => {
    expect(weaponRingMeters([bow()], profiles({ 100: { maxVelocity: 24, estimated: 0 } }))).toBe(getMaxMissileRange(24));
  });
  it('falls back to 75 for placeholder velocities', () => {
    expect(weaponRingMeters([bow()], profiles({ 100: { maxVelocity: 1.0, estimated: 0 } }))).toBe(75);
    expect(weaponRingMeters([bow()], profiles({ 100: { maxVelocity: 0, estimated: 0 } }))).toBe(75);
  });
  it('trusts an estimated velocity', () => {
    expect(weaponRingMeters([bow()], profiles({ 100: { maxVelocity: 5.45, estimated: 1 } }))).toBe(getMaxMissileRange(5.45));
  });
  it('is 75 with a sword, nothing, or no profile', () => {
    expect(weaponRingMeters([sword], profiles({}))).toBe(75);
    expect(weaponRingMeters([], profiles({}))).toBe(75);
    expect(weaponRingMeters([bow()], profiles({}))).toBe(RING_DEFAULT_METERS);
  });
});

describe('wieldedMissileGuid', () => {
  it('finds the launcher or thrown weapon, else null', () => {
    expect(wieldedMissileGuid([sword, bow(7)])).toBe(7);
    expect(wieldedMissileGuid([item(9, EquipMask.MissileWeapon, 50)])).toBe(9);
    expect(wieldedMissileGuid([sword])).toBeNull();
  });
});

describe('appraisalToRequest', () => {
  it('requests a profile-less missile weapon once', () => {
    const req = new Set<number>();
    expect(appraisalToRequest([bow()], profiles({}), req)).toBe(100);
    expect(appraisalToRequest([bow()], profiles({}), req)).toBeNull();
  });
  it('does not request when a profile exists or nothing is wielded', () => {
    const req = new Set<number>();
    expect(appraisalToRequest([bow()], profiles({ 100: { maxVelocity: 24, estimated: 0 } }), req)).toBeNull();
    expect(appraisalToRequest([sword], profiles({}), req)).toBeNull();
    expect(req.size).toBe(0);
  });
  it('swap A -> sword -> A is null; B is requested', () => {
    const req = new Set<number>();
    expect(appraisalToRequest([bow(1)], profiles({}), req)).toBe(1);
    expect(appraisalToRequest([sword], profiles({}), req)).toBeNull();
    expect(appraisalToRequest([bow(1)], profiles({}), req)).toBeNull();
    expect(appraisalToRequest([bow(2)], profiles({}), req)).toBe(2);
  });
});

describe('ammo alone and thrown weapons', () => {
  it('an ammo stack with no launcher is not a wielded missile weapon', () => {
    const ammo = item(300, EquipMask.MissileAmmo, 50);
    expect(wieldedMissileGuid([ammo])).toBeNull();
    expect(weaponRingMeters([ammo], profiles({ 300: { maxVelocity: 24, estimated: 0 } }))).toBe(75);
  });
  it('a thrown weapon (launcher-slot stack) uses its real range', () => {
    const dart = item(400, EquipMask.MissileWeapon, 50);
    expect(weaponRingMeters([dart], profiles({ 400: { maxVelocity: 24, estimated: 0 } }))).toBe(getMaxMissileRange(24));
  });
});
