/**
 * DreamWeave fork, auto-play: what Auto Fight (and Patrol) fights with (owner request 2026-12-03).
 *
 * - Primary: the weapon wielded in the main hand at turn-on (melee, launcher or caster), unless it is KNOWN to be untrained
 *   (a caster: any magic school trained). A skill not yet read off its examination counts as yours: the server let you wield
 *   it. Gear a buff round still owes counts as wielded, and the caster it brought out does not (asHeld). Auto-play fights with it and never hops to another carried weapon: the profile
 *   lists it alone and pins it on the Monsters tab's <DEFAULT> row (profile.ts), so VTank's <AUTO> ladder never runs.
 * - Wand: one usable caster, the first one on the item quick bar (lowest slot) that you still carry, else the first in the
 *   pack. Usable: a magic school trained, its appraisal back, and no wield requirement it states unmet (AgentApi
 *   wieldRequirements, ACE CheckWieldRequirements); one still unexamined after the gather is not usable.
 * - The wand is fought with only when the primary cannot be: nothing wielded (or its skill known untrained), or a launcher with no
 *   ammunition left for it that fletching cannot make (ammoCraft.ts planAmmoCraft). A caster primary is its own wand.
 *
 * Pure: main.ts reads the game into an AutoGear (gear.ts) and the controller decides with these.
 */
import type { PlanSkill } from '@ac/shared';
import type { CraftRow } from '../../agent/macro/craftPlan.js';
import { canWieldAmmo, carriedAmmo, fletchingStock, planAmmoCraft, type AmmoCraftItem } from './ammoCraft.js';
import { AUTO_STATUS } from './copy.js';
import { AUTO_USE_SPECIAL_AMMO } from './profile.js';

/** One carried (or wielded) object, as the agent's inventory lists it, with its examined ints when known. */
export interface GearItem {
  guid: number;
  name: string;
  /** 'equipped', 'pack' or a side pack's name (AgentItem.where). */
  where: string;
  /** Equipped: its EquipMask slot names joined by + (AgentItem.slot). */
  slot?: string;
  /** Equipped: its EquipMask bits (AgentItem.mask). */
  mask?: number;
  stack?: number;
  /** ACE ItemType bits. */
  itemType?: number;
  ammoType?: number;
  fits?: string;
  objectDescFlags?: number;
  /** Examined PropertyInts (WeaponSkill 48, AmmoType 50), when examined. */
  ints?: Record<number, number>;
  /** An appraisal has arrived (its wield requirements are then known). */
  appraised?: boolean;
  /** Its wield requirements and whether you meet each, where known (AgentApi wieldRequirements). */
  wieldReqs?: ReadonlyArray<{ met?: boolean }>;
}

export interface AutoGear {
  items: GearItem[];
  /** The item quick bar's object ids by slot (0 = empty), slot 1 first. */
  quickBar: number[];
  /** The era's recipes by result (craftPlan indexRecipes); null while unknown. */
  recipes: Map<string, CraftRow[]> | null;
  /**
   * The era's special ammunition by lower-cased name: its UseSpecialAmmo mask (AgentApi specialAmmoTable); null while
   * unknown. Which of it the macro fires is the auto profile's UseSpecialAmmo (profile.ts AUTO_USE_SPECIAL_AMMO).
   */
  specialAmmo?: Map<string, number> | null;
}

export interface WeaponChoice {
  /** The main-hand weapon at turn-on (not one known to be untrained), or null. */
  primary: GearItem | null;
  /**
   * The rest of the primary set (owner ruling 2026-12-03): what the offhand held at turn-on, a shield or a dual-wield
   * weapon (not one known to be untrained); null with no primary, a two-handed primary, or nothing (usable) in the offhand.
   */
  offhand: GearItem | null;
  /** The usable wand (the primary itself when it is a caster), or null. */
  wand: GearItem | null;
  /** What the run fights with: the primary, else the wand; null: nothing (the 'no-weapon' stop). */
  fightWith: GearItem | null;
  /** Why fightWith is the wand: no usable primary, or the primary launcher has no ammunition. */
  reason: 'primary' | 'no-primary' | 'no-ammo' | 'none';
}

const IT_MELEE = 0x1, IT_MISSILE = 0x100, IT_CASTER = 0x8000;
/** EquipMask: MeleeWeapon, MissileWeapon, Held (a caster), TwoHanded. Shield (0x200000) is the offhand, a dual-wield weapon's too. */
const MAIN_HAND_MASK = 0x00100000 | 0x00400000 | 0x01000000 | 0x02000000;
const MAIN_HAND_SLOT = /(^|\+)(MeleeWeapon|MissileWeapon|Held|TwoHanded)(\+|$)/;
const EM_SHIELD = 0x00200000, EM_TWO_HANDED = 0x02000000;
const isTwoHandedWorn = (i: GearItem): boolean => ((i.mask ?? 0) & EM_TWO_HANDED) !== 0 || /(^|\+)TwoHanded(\+|$)/.test(i.slot ?? '');
const P_WEAPON_SKILL = 48, P_AMMO_TYPE = 50;
/** The magic schools (ACE Skill: Creature 31, Item 32, Life 33, War 34, Void 43). */
const MAGIC_SKILLS = new Set([31, 32, 33, 34, 43]);
/** ObjectDescriptionFlags.Healer: a healing kit (defaultLoadout.ts). */
const FLAG_HEALER = 0x10000;

const trained = (s: PlanSkill | undefined): boolean => !!s && s.training !== 'untrained';
const isAmmo = (i: GearItem): boolean => (i.fits !== undefined ? /(^|\+)MissileAmmo(\+|$)/.test(i.fits) : /(^|\+)MissileAmmo(\+|$)/.test(i.slot ?? ''));
export const isCaster = (i: GearItem): boolean => ((i.itemType ?? 0) & IT_CASTER) !== 0;
export const isLauncher = (i: GearItem): boolean => !isCaster(i) && ((i.itemType ?? 0) & IT_MISSILE) !== 0 && !isAmmo(i);
const isWeapon = (i: GearItem): boolean => ((i.itemType ?? 0) & (IT_MELEE | IT_MISSILE | IT_CASTER)) !== 0 && !isAmmo(i);
const anyMagic = (skills: PlanSkill[]): boolean => skills.some((s) => MAGIC_SKILLS.has(s.id) && trained(s));

/** In the main hand: equipped in a main-hand slot (by its mask, else its slot names). */
function inMainHand(i: GearItem): boolean {
  if (i.where !== 'equipped') return false;
  if (i.mask !== undefined && i.mask !== 0) return (i.mask & MAIN_HAND_MASK) !== 0;
  return MAIN_HAND_SLOT.test(i.slot ?? '');
}

/** Worn in the shield slot: a shield, or a dual-wield weapon (by its mask, else its slot names). */
export function isInShieldSlot(i: GearItem): boolean {
  if (i.where !== 'equipped') return false;
  if (i.mask !== undefined && i.mask !== 0) return (i.mask & EM_SHIELD) !== 0;
  return /(^|\+)Shield(\+|$)/.test(i.slot ?? '');
}

/** What is in the hands: the main hand and the shield slot. */
export function inHands(items: GearItem[]): GearItem[] {
  return items.filter((i) => inMainHand(i) || isInShieldSlot(i));
}

/**
 * You can fight with what you wield: a caster with a magic school trained, a weapon unless its examined skill is one you are
 * not trained in. One with no skill read yet (no examination answer) is yours: the server let you wield it.
 */
function trainedFor(i: GearItem, skills: PlanSkill[]): boolean {
  if (isCaster(i)) return anyMagic(skills);
  const skill = i.ints?.[P_WEAPON_SKILL];
  return skill === undefined || trained(skills.find((s) => s.id === skill));
}

/** What a buff round took out of the hands and has not put back (buffRound.ts), and the caster it brought out. */
export interface OwedGear { weapon: number | null; offhand: number | null; caster: number }

/**
 * The items as the player holds them for the pick: gear a buff round still owes is in its hand again, whether or not the
 * put-back has succeeded, and the round's caster is in the pack. Another weapon taken in the main hand since was a choice
 * (BuffRound.settle): the hands are then read as they are.
 */
export function asHeld(items: GearItem[], owed: OwedGear | null): GearItem[] {
  if (!owed) return items;
  const is = (i: GearItem | undefined, guid: number | null): boolean => !!i && guid !== null && (i.guid >>> 0) === (guid >>> 0);
  const main = items.find((i) => inMainHand(i) && isWeapon(i));
  // With no weapon owed, the one in hand is the run's own, already back: the record would be gone had it been another.
  if (main && owed.weapon !== null && ![owed.caster, owed.weapon, owed.offhand].some((g) => is(main, g))) return items;
  return items.map((i) => {
    // A weapon already back in hand keeps its own row (its mask says whether it is two-handed).
    if (is(i, owed.weapon) && !inMainHand(i)) return { ...i, where: 'equipped', mask: 0, slot: MAIN_HAND_SLOT.exec(i.fits ?? '')?.[2] ?? 'MeleeWeapon' };
    if (is(i, owed.offhand) && !isInShieldSlot(i)) return { ...i, where: 'equipped', mask: EM_SHIELD, slot: 'Shield' };
    if (is(i, owed.caster) && i.where === 'equipped') return { ...i, where: 'pack', mask: 0, slot: undefined };
    return i;
  });
}

/** The weapon in the main hand; null when nothing is wielded there or it is known to be untrained. */
export function pickPrimary(items: GearItem[], skills: PlanSkill[]): GearItem | null {
  const main = items.find((i) => inMainHand(i) && isWeapon(i));
  return main && trainedFor(main, skills) ? main : null;
}

/**
 * The primary set's offhand: the item worn in the shield slot beside `main` (a shield counts; a dual-wield weapon counts
 * unless it is known to be untrained). None beside a two-handed main hand, a caster, or a launcher that fires ammunition: each
 * keeps the shield slot empty (AutoWield blocksUseOfShield), so nothing there belongs with it.
 */
export function pickOffhand(items: GearItem[], skills: PlanSkill[], main: GearItem | null): GearItem | null {
  if (!main || isTwoHandedWorn(main) || isCaster(main) || firesAmmo(main)) return null;
  const off = items.find((i) => i !== main && i.where === 'equipped'
    && ((i.mask !== undefined && i.mask !== 0) ? (i.mask & EM_SHIELD) !== 0 : /(^|\+)Shield(\+|$)/.test(i.slot ?? '')));
  if (!off) return null;
  if (isWeapon(off)) return trainedFor(off, skills) ? off : null;
  return off;
}

/** A caster you can fight with now: a magic school trained, appraised, and no stated wield requirement unmet. */
export function isUsableCaster(i: GearItem, skills: PlanSkill[]): boolean {
  if (!isCaster(i) || !anyMagic(skills) || !i.appraised) return false;
  return !(i.wieldReqs ?? []).some((r) => r.met === false);
}

/** The wand: the first usable caster on the quick bar (slot order) that you carry, else the first usable one carried. */
export function pickWand(gear: Pick<AutoGear, 'items' | 'quickBar'>, skills: PlanSkill[]): GearItem | null {
  const usable = gear.items.filter((i) => isUsableCaster(i, skills));
  for (const id of gear.quickBar) {
    if (!id) continue;
    const hit = usable.find((i) => (i.guid >>> 0) === (id >>> 0));
    if (hit) return hit;
  }
  return usable[0] ?? null;
}

/** The launcher's AmmoType: from its public description, else its examination. */
export const launcherAmmoTypeOf = (l: GearItem): number | undefined => {
  const t = l.ammoType ?? l.ints?.[P_AMMO_TYPE];
  return t ? t : undefined;
};

/** A launcher that shoots ammunition (a bow, crossbow or atlatl): its AmmoType known. A thrown weapon has none. */
export const firesAmmo = (i: GearItem): boolean => isLauncher(i) && launcherAmmoTypeOf(i) !== undefined;


/**
 * Ammunition the macro never fires for you: one you cannot wield (canWieldAmmo, as combatPlan's canWield), or special
 * ammunition UseSpecialAmmo leaves out (combatPlan ammoOf).
 */
function ammoUnusable(gear: AutoGear, skills: PlanSkill[]): (name: string) => boolean {
  return (n) => {
    if (!canWieldAmmo(n, skills)) return true;
    const m = gear.specialAmmo?.get(n.toLowerCase()) ?? 0;
    return m !== 0 && (m & AUTO_USE_SPECIAL_AMMO) === 0;
  };
}

/** The craft planner's view of what you carry; the AmmoType known only from an examination is carried over too. */
const asCraftItems = (items: GearItem[]): AmmoCraftItem[] => items.map((i) => {
  const ammoType = i.ammoType ?? i.ints?.[P_AMMO_TYPE];
  return {
    guid: i.guid, name: i.name, where: i.where,
    ...(i.stack !== undefined ? { stack: i.stack } : {}), ...(i.itemType !== undefined ? { itemType: i.itemType } : {}),
    ...(ammoType ? { ammoType } : {}), ...(i.fits !== undefined ? { fits: i.fits } : {}), ...(i.slot !== undefined ? { slot: i.slot } : {}),
  };
});

/**
 * The launcher has nothing to shoot: no carried ammunition of its type, and fletching cannot make any (Fletching untrained,
 * no head and shaft pair at 75%+, or the recipes unknown). A launcher whose AmmoType is unknown is never "out".
 */
export function launcherOutOfAmmo(launcher: GearItem, gear: AutoGear, skills: PlanSkill[]): boolean {
  const type = launcherAmmoTypeOf(launcher);
  if (!type || !firesAmmo(launcher)) return false;
  const unusable = ammoUnusable(gear, skills);
  // The launcher itself carries its AmmoType into the planner (which reads the wielded launcher's), however it was learned.
  const items = asCraftItems(gear.items).map((i) => ((i.guid >>> 0) === (launcher.guid >>> 0) ? { ...i, ammoType: type } : i));
  if (carriedAmmo(items, type, unusable) > 0) return false;
  if (!gear.recipes) return true;
  return planAmmoCraft({ recipes: gear.recipes, items, skills, unusable }) === null;
}

/** Primary, wand and what the run fights with (see the file comment). */
export function chooseWeapons(gear: AutoGear, skills: PlanSkill[]): WeaponChoice {
  const primary = pickPrimary(gear.items, skills);
  const offhand = pickOffhand(gear.items, skills, primary);
  const wand = primary && isCaster(primary) ? primary : pickWand(gear, skills);
  if (!primary) return { primary, offhand, wand, fightWith: wand, reason: wand ? 'no-primary' : 'none' };
  if (firesAmmo(primary) && wand && launcherOutOfAmmo(primary, gear, skills)) return { primary, offhand, wand, fightWith: wand, reason: 'no-ammo' };
  return { primary, offhand, wand, fightWith: primary, reason: 'primary' };
}

/** The ammunition a launcher fires: the one in the quiver of its type, else the carried stack of its type with the most. */
function ammoName(launcher: GearItem, items: GearItem[]): string | null {
  const type = launcherAmmoTypeOf(launcher);
  if (!type) return null;
  const ofType = items.filter((i) => isAmmo(i) && (i.ammoType ?? i.ints?.[P_AMMO_TYPE]) === type && (i.stack ?? 1) > 0);
  const quiver = ofType.find((i) => i.where === 'equipped');
  if (quiver) return quiver.name;
  return ofType.reduce<GearItem | null>((best, i) => (!best || (i.stack ?? 1) > (best.stack ?? 1) ? i : best), null)?.name ?? null;
}

/**
 * The status lines of a run (copy.ts AUTO_STATUS: the agent test build reads them), each omitted when its
 * condition is false:
 * - what it fights with: "Patrolling with X" (Patrol on) or "Fighting with X"; with the primary set's offhand, both
 *   ("... with X and Y");
 * - "Primary Wand: W" when a wand was found that is not the weapon named in the first line;
 * - "Healing kits: N" when any is carried: the number of kit objects (stacks summed), as the pack shows them;
 * - "Arrows and fletching: A, N heads, M shafts" when the primary is a launcher that shoots ammunition (not a thrown
 *   weapon; ammoCraft.ts fletchingStock);
 * - "Tapers: N" always (Prismatic Taper stacks summed).
 * Empty when it fights with nothing.
 */
export function buildStatusLines(o: { patrol: boolean; choice: WeaponChoice; gear: AutoGear; skills: PlanSkill[] }): string[] {
  const { choice, gear } = o;
  const w = choice.fightWith;
  if (!w) return [];
  const off = w === choice.primary ? choice.offhand?.name : undefined;
  const lines = [o.patrol ? AUTO_STATUS.patrolling(w.name, off) : AUTO_STATUS.fighting(w.name, off)];
  if (choice.wand && choice.wand !== w) lines.push(AUTO_STATUS.wand(choice.wand.name));
  const kits = gear.items.filter((i) => ((i.objectDescFlags ?? 0) & FLAG_HEALER) !== 0).reduce((n, i) => n + (i.stack ?? 1), 0);
  if (kits > 0) lines.push(AUTO_STATUS.healingKits(kits));
  const type = choice.primary ? launcherAmmoTypeOf(choice.primary) : undefined;
  if (choice.primary && type !== undefined && firesAmmo(choice.primary)) {
    const unusable = ammoUnusable(gear, o.skills);
    const stock = gear.recipes ? fletchingStock({ recipes: gear.recipes, items: asCraftItems(gear.items), skills: o.skills, ammoType: type, unusable }) : { heads: 0, shafts: 0 };
    lines.push(AUTO_STATUS.ammo(ammoName(choice.primary, gear.items), stock.heads, stock.shafts));
  }
  const tapers = gear.items.filter((i) => /^prismatic tapers?$/i.test(i.name.trim())).reduce((n, i) => n + (i.stack ?? 1), 0);
  lines.push(AUTO_STATUS.tapers(tapers));
  return lines;
}
