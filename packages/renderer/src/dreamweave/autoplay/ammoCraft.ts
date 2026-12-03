/**
 * Auto-play ammo fletching: the best arrow/quarrel/dart the character can make at 75%+ for the wielded
 * launcher, when carried ammo of its type runs low. Pure; the macro runs the craft (vtMacro.ts).
 */
import type { PlanSkill } from '@ac/shared';
import { FLETCHING_SKILL, type CraftRow, type CraftStep } from '../../agent/macro/craftPlan.js';
import { ammoTypeOfName } from './ammoTypes.js';

/** Lowest success chance a craft may have (owner rule 2026-12-02). */
export const AMMO_CHANCE_FLOOR = 0.75;
/** Restock only while carried ammo of the launcher's type is below this. */
export const AMMO_RESTOCK_BELOW = 200;

export interface AmmoCraftItem {
  guid: number; name: string; stack?: number; where: string;
  itemType?: number; ammoType?: number; fits?: string; slot?: string;
}

/** ACE's skill check (SkillCheck.cs:9). */
export function fletchChance(skill: number, difficulty: number): number {
  return 1 - 1 / (1 + Math.exp(0.03 * (skill - difficulty)));
}

/** Ammo, by the pattern weaponLadder.ts and engage.ts use. */
function isAmmo(i: AmmoCraftItem): boolean {
  return i.fits !== undefined ? /(^|\+)MissileAmmo(\+|$)/.test(i.fits) : /ammo/i.test(i.slot ?? '');
}

const isEquipped = (i: AmmoCraftItem): boolean => i.where === 'equipped';

/** The wielded launcher's AmmoType; undefined with no launcher or one not yet examined. */
export function launcherAmmoType(items: AmmoCraftItem[]): number | undefined {
  const l = items.find((i) => isEquipped(i) && ((i.itemType ?? 0) & 0x100) !== 0 && !isAmmo(i));
  return l?.ammoType;
}

/** Carried ammo of an AmmoType, packed or equipped. */
export function carriedAmmo(items: AmmoCraftItem[], ammoType: number): number {
  let n = 0;
  for (const i of items) {
    if (!isAmmo(i)) continue;
    if ((i.ammoType ?? ammoTypeOfName(i.name)) === ammoType) n += i.stack ?? 1;
  }
  return n;
}

export function planAmmoCraft(input: { recipes: Map<string, CraftRow[]>; items: AmmoCraftItem[]; skills: PlanSkill[] }): CraftStep | null {
  const { recipes, items, skills } = input;
  const ammoType = launcherAmmoType(items);
  if (!ammoType) return null;
  if (carriedAmmo(items, ammoType) >= AMMO_RESTOCK_BELOW) return null;
  const sk = skills.find((s) => s.id === FLETCHING_SKILL);
  if (!sk || sk.training === 'untrained') return null;

  const packed = (name: string): AmmoCraftItem | undefined => {
    const n = name.toLowerCase();
    return items.find((i) => !isEquipped(i) && (i.stack ?? 1) > 0 && i.name.toLowerCase() === n);
  };

  let best: { row: CraftRow; first: AmmoCraftItem; second: AmmoCraftItem } | null = null;
  const better = (a: CraftRow, b: CraftRow): boolean => {
    if (a[5] !== b[5]) return a[5] > b[5];
    if (a[3] !== b[3]) return a[3] > b[3];
    return a[2].toLowerCase() < b[2].toLowerCase();
  };
  for (const rows of recipes.values()) {
    for (const row of rows) {
      if (row[4] !== FLETCHING_SKILL) continue;
      if (ammoTypeOfName(row[2]) !== ammoType) continue;
      if (fletchChance(sk.buffed, row[5]) < AMMO_CHANCE_FLOOR) continue;
      const first = packed(row[0]);
      const second = packed(row[1]);
      if (!first || !second) continue;
      if (!best || better(row, best.row)) best = { row, first, second };
    }
  }
  if (!best) return null;
  const { row, first, second } = best;
  const pct = Math.floor(fletchChance(sk.buffed, row[5]) * 100);
  return {
    first: { guid: first.guid, name: first.name, ...(first.stack !== undefined ? { stack: first.stack } : {}) },
    second: { guid: second.guid, name: second.name, ...(second.stack !== undefined ? { stack: second.stack } : {}) },
    result: row[2], count: row[3], for: row[2],
    why: `fletching ${row[2]} (${first.name} on ${second.name}), ${pct}% chance`,
  };
}
