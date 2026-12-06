/**
 * Item hover popover: the number that goes beside a property tag (Biting Strike, Crushing Blow, ...).
 *
 * Pure. Reads only properties ACE already sends in the appraisal (an [AssessmentProperty] id), so nothing here
 * invents a value. A missing property gives no entry. Numbers print with up to 2 decimals, trailing zeros trimmed.
 */

import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';

export type PropTagKey = 'Biting Strike' | 'Crushing Blow' | 'Resistance Cleaving' | 'Cast on Strike';

export type PropTagData = Pick<IdentifyResponseData, 'propertiesFloat' | 'propertiesDataID'>;

export type PropTagNumbers = Partial<Record<PropTagKey, string>>;

const FLOAT_CRITICAL_MULTIPLIER = 136;
const FLOAT_CRITICAL_FREQUENCY = 147;
const FLOAT_RESISTANCE_MODIFIER = 157;
const DID_PROC_SPELL = 55;

/** Up to 2 decimals, trailing zeros trimmed: 3 -> "3", 1.25 -> "1.25", 0.1 + 0.2 -> "0.3". */
export function trimNumber(n: number): string {
  return String(Number(n.toFixed(2)));
}

export function propTagNumbers(data: PropTagData, spellName: (id: number) => string | undefined): PropTagNumbers {
  const out: PropTagNumbers = {};
  const pFloat = (id: number): number | undefined => {
    const v = data.propertiesFloat?.get(id);
    return v === undefined || !Number.isFinite(v) ? undefined : v;
  };

  // Biting Strike: Float 147 CriticalFrequency is the crit chance per hit (WorldObject_Weapon.cs:385,
  // `critRate = weapon.CriticalFrequency ?? default`), so 0.15 prints "15%".
  const freq = pFloat(FLOAT_CRITICAL_FREQUENCY);
  if (freq !== undefined) out['Biting Strike'] = `${trimNumber(freq * 100)}%`;

  // Crushing Blow: Float 136 CriticalMultiplier. DamageEvent.cs:604 sets `CriticalDamageMod = 1.0f +
  // GetWeaponCritDamageMod(...)`, and the comment at :602-603 says the multiplier applies only to the additional
  // crit damage, so the weapon's total crit multiplier is 1 + v (2.0 -> "x3"). Execution mods and crit-damage
  // ratings multiply on top (:610-611, :622); this is the weapon's own figure. Owner decision 2026-12-06.
  const crit = pFloat(FLOAT_CRITICAL_MULTIPLIER);
  if (crit !== undefined) out['Crushing Blow'] = `x${trimNumber(1 + crit)}`;

  // Resistance Cleaving: Float 157 ResistanceModifier. WorldObject_Weapon.cs:659-660 sets
  // `resistMod = 1.0f + weapon.ResistanceModifier` for a hit of the matching type (Int 263, already printed in the
  // keyword), so the number is x(1 + v).
  const resist = pFloat(FLOAT_RESISTANCE_MODIFIER);
  if (resist !== undefined) out['Resistance Cleaving'] = `x${trimNumber(1 + resist)}`;

  // Cast on Strike: DID 55 ProcSpell, shown by spell name; an unresolved name gives no entry.
  const spellId = data.propertiesDataID?.get(DID_PROC_SPELL);
  if (spellId !== undefined) {
    const name = spellName(spellId);
    if (name) out['Cast on Strike'] = name;
  }
  return out;
}
