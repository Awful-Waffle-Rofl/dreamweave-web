/**
 * VTClassic's buffed-value loot requirements (2000, 2001, 2003, 2005, 2006, 2008), computed as VTClassic computes them:
 * `ComputedItemInfo.cs` and the requirement classes' Match / EarlyMatch in `LootRules.cs` (MIT, Copyright (c) 2009-2010
 * VirindiPlugins; address in docs/vtank-formats.md). RynthAi is no reference here: it compares unbuffed values.
 *
 * "Buffed" is the examined value plus the bonus of the item's own cantrips (by spell id), on a property the item has; a
 * property it lacks reads 0. Unlike Mag-Tools' item-info line, VTClassic takes no active enchantment back off, so the
 * magtools helpers are given no active spells here.
 */
import { PropertyFloat, PropertyInt } from '../weenie-types.js';
import { mtBuffedFloat, mtBuffedInt, mtBuffedTinkedDoT, mtDamageOverTime, type MtItemData } from '../magtools/itemInfo.js';
import type { LootMatch } from './RoutineDoc.js';
import { vtcBuffedKey } from './vtank.js';

/** An item as a buffed requirement reads it: its type's label, its examined property tables and its spell book by id. */
export interface VtcBuffedItem {
  type?: string;
  props?: { int?: Record<number, number>; float?: Record<number, number>; spellIds?: number[] };
}

const MELEE = { label: 'meleeweapon', bit: 0x1 };
const MISSILE = { label: 'missileweapon', bit: 0x100 };
/** The object classes each type's EarlyMatch lets through; a type not here tests any item. */
const CLASSES: Readonly<Record<number, ReadonlyArray<typeof MELEE>>> = { 2000: [MELEE, MISSILE], 2001: [MISSILE], 2006: [MELEE, MISSILE], 2008: [MELEE] };

/** Whether an item meets one buffed requirement. An item with no examination meets none. */
export function vtcBuffedHolds(b: NonNullable<LootMatch['buffed']>[number], item: VtcBuffedItem): boolean {
  const props = item.props;
  if (!props) return false;
  const label = (item.type ?? '').replace(/\s+/g, '').toLowerCase();
  const classes = CLASSES[b.type];
  if (classes && !classes.some((c) => c.label === label || ((props.int?.[PropertyInt.ItemType] ?? 0) & c.bit) !== 0)) return false;
  const data: MtItemData = {
    id: 0, name: '', objectClass: 0, int: props.int ?? {}, float: props.float ?? {},
    spells: (props.spellIds ?? []).map((id) => ({ id, name: '', family: 0, difficulty: 0 })),
  };
  const int = (id: number): number => (data.int[id] === undefined ? 0 : mtBuffedInt(data, id));
  const float = (id: number): number => (data.float[id] === undefined ? 0 : mtBuffedFloat(data, id));
  const variance = data.float[PropertyFloat.DamageVariance] ?? 0;
  const max = int(PropertyInt.Damage);
  const [want = NaN, second = NaN, third = NaN] = b.args;

  switch (b.type) {
    case 2000: return (max - variance * max + max) / 2 >= want;
    case 2001: return max + ((float(PropertyFloat.DamageMod) - 1) * 100) / 3 + int(PropertyInt.ElementalDamageBonus) >= want;
    case 2003: { const k = vtcBuffedKey(2003, second); return !!k && int(k.key) >= want; }
    case 2005: { const k = vtcBuffedKey(2005, second); return !!k && Math.fround((k.kind === 'int' ? int : float)(k.key)) >= Math.fround(want); }
    case 2006: return mtBuffedTinkedDoT(data) >= want;
    case 2008: {
      // CanReachTargetValues: each tink left goes to melee defense until it meets its target, then attack, then damage.
      let dmg = max, v = variance, md = float(PropertyFloat.WeaponDefense), atk = float(PropertyFloat.WeaponOffense);
      let left = Math.max(10 - (data.int[PropertyInt.NumTimesTinkered] ?? 0), 0);
      if (!data.int[PropertyInt.ImbuedEffect]) left--; // one is held back for the imbue
      if (!data.int[PropertyInt.MaterialType]) left = 0; // not loot generated: it can't be tinkered
      for (let i = 0; i < left; i++) {
        if (md < second) md += 0.01;
        else if (atk < third) atk += 0.01;
        else if (mtDamageOverTime(dmg + 24 + 1, v) >= mtDamageOverTime(dmg + 24, v * 0.8)) dmg++;
        else v *= 0.8;
      }
      return mtDamageOverTime(dmg + 24, v) >= want && md >= second && atk >= third;
    }
    default: return false;
  }
}
