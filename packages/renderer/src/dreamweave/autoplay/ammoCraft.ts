/**
 * Auto-play ammo fletching: the best arrow/quarrel/dart the character can make at 75%+ for the wielded
 * launcher, when carried ammo of its type runs low. Pure; the macro runs the craft (vtMacro.ts).
 */
import type { PlanSkill } from '@ac/shared';
import { FLETCHING_SKILL, type CraftRow, type CraftStep } from '../../agent/macro/craftPlan.js';
import { AMMO_WIELD_BY_NAME, ammoTypeOfName } from './ammoTypes.js';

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
export function carriedAmmo(items: AmmoCraftItem[], ammoType: number, unusable?: (name: string) => boolean): number {
  let n = 0;
  for (const i of items) {
    if (!isAmmo(i) || unusable?.(i.name)) continue;
    if ((i.ammoType ?? ammoTypeOfName(i.name)) === ammoType) n += i.stack ?? 1;
  }
  return n;
}

const TRAINING_LEVEL: Record<PlanSkill['training'], number> = { untrained: 1, trained: 2, specialized: 3 };

/**
 * Whether the character can wield an ammo result, mirroring combatPlan's canWield: RawSkill (2) compares the skill's base
 * value, Skill (1) the buffed one; Training (8) the training level (3 = specialized). No requirement on file: wieldable.
 */
export function canWieldAmmo(name: string, skills: PlanSkill[]): boolean {
  const w = AMMO_WIELD_BY_NAME.get(name.toLowerCase());
  if (!w) return true;
  const sk = skills.find((x) => x.id === w.skill);
  if (w.requirement === 8) return !!sk && TRAINING_LEVEL[sk.training] >= w.difficulty;
  if (w.requirement !== 1 && w.requirement !== 2) return true;
  return !!sk && (w.requirement === 1 ? sk.buffed : sk.base) >= w.difficulty;
}

/**
 * The Fletching recipes making ammunition of `ammoType` the character can use at 75%+ (in the era's order), with the
 * buffed Fletching skill they were judged at; null when Fletching is untrained. The server picks a recipe by the pair's
 * wcids, not names: a name pair with two recipes is held to the harder one.
 */
function fletchRows(recipes: Map<string, CraftRow[]>, skills: PlanSkill[], ammoType: number, unusable: (name: string) => boolean): { rows: CraftRow[]; skill: number } | null {
  const sk = skills.find((s) => s.id === FLETCHING_SKILL);
  if (!sk || sk.training === 'untrained') return null;
  const pairDifficulty = new Map<string, number>();
  for (const rows of recipes.values()) {
    for (const r of rows) {
      if (r[4] !== FLETCHING_SKILL) continue;
      const k = `${r[0].toLowerCase()}|${r[1].toLowerCase()}`;
      pairDifficulty.set(k, Math.max(pairDifficulty.get(k) ?? 0, r[5]));
    }
  }
  const out: CraftRow[] = [];
  for (const rows of recipes.values()) {
    for (const row of rows) {
      if (row[4] !== FLETCHING_SKILL) continue;
      if (ammoTypeOfName(row[2]) !== ammoType) continue;
      if (unusable(row[2])) continue;
      if (fletchChance(sk.buffed, pairDifficulty.get(`${row[0].toLowerCase()}|${row[1].toLowerCase()}`) ?? row[5]) < AMMO_CHANCE_FLOOR) continue;
      out.push(row);
    }
  }
  return { rows: out, skill: sk.buffed };
}

/**
 * The fletching stock for a launcher's AmmoType (auto-play's status lines): packed heads and shafts (stacks summed) that
 * some recipe the craft step may use makes that ammunition from. A recipe's first ingredient is the heads, its second
 * the shafts (every ammunition recipe of the era's table: "Bundle of Arrowheads" on "Bundle of Arrowshafts").
 */
export function fletchingStock(input: {
  recipes: Map<string, CraftRow[]>; items: AmmoCraftItem[]; skills: PlanSkill[]; ammoType: number; unusable?: (name: string) => boolean;
}): { heads: number; shafts: number } {
  const unusable = (n: string): boolean => !!input.unusable?.(n) || !canWieldAmmo(n, input.skills);
  const rows = fletchRows(input.recipes, input.skills, input.ammoType, unusable);
  if (!rows) return { heads: 0, shafts: 0 };
  const heads = new Set(rows.rows.map((r) => r[0].toLowerCase()));
  const shafts = new Set(rows.rows.map((r) => r[1].toLowerCase()));
  let h = 0, s = 0;
  for (const i of input.items) {
    if (isEquipped(i)) continue;
    const n = i.name.toLowerCase();
    if (heads.has(n)) h += i.stack ?? 1;
    else if (shafts.has(n)) s += i.stack ?? 1;
  }
  return { heads: h, shafts: s };
}

export function planAmmoCraft(input: {
  recipes: Map<string, CraftRow[]>; items: AmmoCraftItem[]; skills: PlanSkill[];
  /** Ammo the character will not fire (special ammo UseSpecialAmmo excludes): not crafted, not counted. */
  unusable?: (name: string) => boolean;
}): CraftStep | null {
  const { recipes, items, skills } = input;
  const unusable = (n: string): boolean => !!input.unusable?.(n) || !canWieldAmmo(n, skills);
  const ammoType = launcherAmmoType(items);
  if (!ammoType) return null;
  if (carriedAmmo(items, ammoType, unusable) >= AMMO_RESTOCK_BELOW) return null;
  const rows = fletchRows(recipes, skills, ammoType, unusable);
  if (!rows) return null;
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
  for (const row of rows.rows) {
    const first = packed(row[0]);
    const second = packed(row[1]);
    if (!first || !second) continue;
    if (!best || better(row, best.row)) best = { row, first, second };
  }
  if (!best) return null;
  const { row, first, second } = best;
  const pct = Math.floor(fletchChance(rows.skill, row[5]) * 100);
  return {
    first: { guid: first.guid, name: first.name, ...(first.stack !== undefined ? { stack: first.stack } : {}) },
    second: { guid: second.guid, name: second.name, ...(second.stack !== undefined ? { stack: second.stack } : {}) },
    result: row[2], count: row[3], for: row[2],
    why: `fletching ${row[2]} (${first.name} on ${second.name}), ${pct}% chance`,
  };
}

/** What the macro hands the planner for the auto-play profile (vtMacro.ts ammoCraftStep). */
export interface AmmoCraftHost {
  settings: Record<string, string | number | boolean>;
  /** The era's special-ammo mask by lower-cased name; null until loaded (fail closed). */
  specialAmmo: Map<string, number> | null;
  inventory: Array<AmmoCraftItem>;
  skills: PlanSkill[];
  recipes: Map<string, CraftRow[]>;
}

/** The auto-play flag, read straight from the settings (any case): VTank's opt() throws for names it does not know. */
export function ammoCraftEnabled(settings: Record<string, string | number | boolean>): boolean {
  return Object.entries(settings).some(([k, v]) => k.toLowerCase() === 'dreamweaveammocraft' && v === true);
}

/** The ammo craft due now, or null: special ammo UseSpecialAmmo excludes is neither made nor counted, as combatPlan never fires it. */
export function ammoCraftFor(h: AmmoCraftHost): CraftStep | null {
  if (!h.specialAmmo) return null;
  const allowed = Math.trunc(Number((Object.entries(h.settings).find(([k]) => k.toLowerCase() === 'usespecialammo') ?? [])[1]) || 0);
  const special = h.specialAmmo;
  const unusable = (n: string): boolean => { const m = special.get(n.toLowerCase()) ?? 0; return m !== 0 && (m & allowed) === 0; };
  return planAmmoCraft({ recipes: h.recipes, items: h.inventory, skills: h.skills, unusable });
}
