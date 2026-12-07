/**
 * Fixtures for the item hover popover tests: ACE-shaped appraisals (through `aceAppraisal`, which throws on any
 * property an end-of-retail ACE server would not send) and ONE shared helper that builds the builder's context
 * for all of them.
 *
 * `itemAppraisalContext` below calls `buildItemAppraisalContext`, the function main.ts's `itemAppraisalContext`
 * hands both the Examine window and the popover (success flag, weenie info, viewer Shield skill, nether flag, resolvers).
 */
import type { IdentifyResponseData } from '../../packages/renderer/src/network/ServerMessageHandler.js';
import {
  buildItemAppraisalText, type AppraisedWeenieInfo, type ItemAppraisalContext, type ItemAppraisalText, type SpellInfo,
} from '../../packages/renderer/src/ui/examine/ItemAppraisalText.js';
import {
  buildItemPopoverModel, type PopoverAdditions, type PopoverModel,
} from '../../packages/renderer/src/dreamweave/ui/itemPopover/popoverModel.js';
import { buildItemAppraisalContext } from '../../packages/renderer/src/dreamweave/ui/itemPopover/appraisalContext.js';
import { aceAppraisal } from './aceAppraisal.js';

type Tables = {
  ints?: Record<number, number>; floats?: Record<number, number>; bools?: Record<number, boolean>;
  strings?: Record<number, string>; int64s?: Record<number, bigint>; dids?: Record<number, number>;
};

const SPELLS: Record<number, SpellInfo> = {
  1: { name: 'Blood Drinker VI', description: "Increases the weapon's damage." },
  2: { name: 'Minor Sword Mastery', description: 'Increases the wielder\'s sword skill.' },
  3: { name: 'Legendary Endurance', description: "Increases the wielder's endurance." },
  4: { name: 'Defender VI', description: "Increases the wielder's melee defense." },
  5: { name: 'Epic Magic Resistance', description: "Increases the wielder's magic defense." },
  6: { name: 'Strength Self VI', description: 'Increases your strength.' },
  7: { name: 'Flame Bolt VII', description: 'A bolt of fire.' },
};
const HERITAGES: Record<number, string> = { 1: 'Aluvian', 3: 'Sho' };

export interface PopoverFixture {
  name: string;
  data: IdentifyResponseData;
  weenie?: AppraisedWeenieInfo;
  viewerShieldSkill?: { current: number; advancementClass: number };
  title: string;
}

function item(p: Partial<IdentifyResponseData> & Tables): IdentifyResponseData {
  const m = <T>(o?: Record<number, T>) => (o ? new Map(Object.entries(o).map(([k, v]) => [Number(k), v])) : undefined);
  const { ints, floats, bools, strings, int64s, dids, ...rest } = p;
  return aceAppraisal({
    guid: 0x80000001, flags: 0,
    propertiesInt: m(ints), propertiesFloat: m(floats), propertiesBool: m(bools),
    propertiesString: m(strings), propertiesInt64: m(int64s), propertiesDataID: m(dids),
    ...rest,
  });
}

/** The builder context every fixture goes through: the SAME function the Examine window and the popover call (main.ts `itemAppraisalContext`). */
export function itemAppraisalContext(f: PopoverFixture): ItemAppraisalContext {
  return buildItemAppraisalContext(f.data, {
    weenieSources: [f.weenie],
    viewerShieldSkill: f.viewerShieldSkill,
    noNetherDamage: false,
    resolvers: {
      spell: (id) => SPELLS[id],
      heritageName: (id) => HERITAGES[id],
      creatureTypeName: (id) => (id === 31 ? 'Olthoi' : undefined),
      materialName: (id) => (id === 21 ? 'Steel' : undefined),
    },
  });
}

export function fixtureText(f: PopoverFixture): ItemAppraisalText {
  return buildItemAppraisalText(f.data, itemAppraisalContext(f));
}

export function fixtureAdditions(f: PopoverFixture, extra: Partial<PopoverAdditions> = {}): PopoverAdditions {
  return { title: f.title, ints: f.data.propertiesInt, ...extra };
}

export function fixtureModel(f: PopoverFixture, extra: Partial<PopoverAdditions> = {}): { text: ItemAppraisalText; model: PopoverModel } {
  const text = fixtureText(f);
  return { text, model: buildItemPopoverModel(text, fixtureAdditions(f, extra)) };
}

// EquipMask bits (ACE EquipMask).
const MELEE = 0x100000; const MISSILE_LAUNCHER = 0x400000; const AMMO = 0x800000; const SHIELD = 0x200000;
const HELD = 0x1000000; const CHEST = 0x200; const CLOAK = 0x8000000; const FINGER = 0x20000;

export const FIXTURES: PopoverFixture[] = [
  {
    name: 'melee sword', title: 'Steel Sword of Vigor',
    weenie: { validLocations: MELEE },
    data: item({
      ints: {
        19: 1200, 5: 250, 353: 2, 33: 1, 114: 1, 179: 1, 292: 3, 105: 7, 131: 21,
        158: 1, 159: 11, 160: 250, 109: 250, 106: 300, 107: 200, 108: 200, 86: 180, 369: 0,
      },
      floats: { 29: 1.1, 147: 1.5, 136: 3, 5: -1 / 30 },
      strings: { 16: 'A well made sword.' },
      spellBook: [1, 2], activeEnchantments: [6],
      weaponProfile: { damageType: 1, weaponTime: 40, weaponSkill: 11, damage: 38, damageVariance: 0.4, damageMod: 1.0, weaponLength: 0, maxVelocity: 0, weaponOffense: 1.15, maxVelocityEstimated: 0 },
      weaponEnchantment: { highlight: 0x1 | 0x8, color: 0x1 | 0x8 },
    }),
  },
  {
    name: 'two-type weapon', title: 'Twin Fang Dagger',
    weenie: { validLocations: MELEE },
    data: item({
      ints: { 19: 800, 5: 120, 353: 6, 158: 1, 159: 4, 160: 200, 273: 7, 274: 0, 275: 100, 263: 0x10 },
      floats: { 157: 1.0 },
      dids: { 55: 7 },
      bools: { 85: true },
      strings: { 25: 'Ontij' },
      weaponProfile: { damageType: 3, weaponTime: 20, weaponSkill: 4, damage: 22, damageVariance: 0.5, damageMod: 1.0, weaponLength: 0, maxVelocity: 0, weaponOffense: 1.0, maxVelocityEstimated: 0 },
      spellBook: [], activeEnchantments: [],
    }),
  },
  {
    name: 'bow with elemental bonus', title: "Lilitha's Fire Bow",
    weenie: { validLocations: MISSILE_LAUNCHER, ammoType: 1 },
    data: item({
      ints: { 19: 875, 5: 350, 353: 8, 204: 7, 115: 230, 176: 47 },
      floats: { 29: 1.08, 147: 1.5, 149: 1.03 },
      strings: { 16: 'A bow that burns.' },
      spellBook: [4], activeEnchantments: [],
      weaponProfile: { damageType: 0x10, weaponTime: 40, weaponSkill: 47, damage: 20, damageVariance: 0, damageMod: 1.8, weaponLength: 0, maxVelocity: 27, weaponOffense: 1.0, maxVelocityEstimated: 0 },
      weaponEnchantment: { highlight: 0x20, color: 0x20 },
    }),
  },
  {
    name: 'ammo', title: 'Flaming Arrow',
    weenie: { validLocations: AMMO, ammoType: 1 },
    data: item({
      ints: { 19: 5, 5: 2, 92: 40 },
      weaponProfile: { damageType: 0x2, weaponTime: 0, weaponSkill: 47, damage: 14, damageVariance: 0.3, damageMod: 1.0, weaponLength: 0, maxVelocity: 0, weaponOffense: 1.0, maxVelocityEstimated: 0 },
    }),
  },
  {
    name: 'caster', title: 'Staff of the Ember',
    weenie: { validLocations: HELD },
    data: item({
      ints: { 19: 2000, 5: 90, 45: 0x10, 109: 220, 106: 280, 107: 400, 108: 400 },
      floats: { 144: 0.1, 152: 1.08, 5: -1 / 25, 150: 1.05 },
      strings: { 16: 'A staff of war.' },
      spellBook: [7, 5, 3, 6], activeEnchantments: [],
      resistEnchantment: { highlight: 0x2000 | 0x1000, color: 0x2000 },
    }),
  },
  {
    name: 'armor with protections and buffs', title: 'Aluvian Cuirass',
    weenie: { validLocations: CHEST, priority: 0x400 | 0x800 },
    data: item({
      ints: {
        19: 6000, 5: 600, 28: 290, 265: 13, 370: 3, 372: 5, 379: 10, 171: 3, 105: 6, 324: 1, 33: 1,
        158: 7, 159: 0, 160: 150, 109: 200, 110: 2, 188: 1, 115: 180, 176: 7, 258: 90, 257: 2, 260: 120, 259: 2,
      },
      strings: { 39: 'Mymer', 16: 'A breastplate.' },
      spellBook: [3, 4], activeEnchantments: [],
      armorProfile: { slashing: 1.2, piercing: 0.9, bludgeoning: 1.3, cold: 0.6, fire: 0.3, acid: 1.7, nether: 2.2, lightning: -0.5 },
      armorEnchantment: { highlight: 0x1 | 0x4 | 0x20, color: 0x1 | 0x20 },
    }),
  },
  {
    name: 'shield', title: 'Kite Shield',
    weenie: { validLocations: SHIELD },
    viewerShieldSkill: { current: 200, advancementClass: 2 },
    data: item({
      ints: { 19: 900, 5: 400, 28: 120 },
      armorProfile: { slashing: 1.0, piercing: 1.0, bludgeoning: 1.0, cold: 0.5, fire: 0.5, acid: 0.5, nether: 0, lightning: 1.5 },
    }),
  },
  {
    name: 'cloak', title: 'Cloak of Embers',
    weenie: { validLocations: CLOAK },
    data: item({
      ints: { 19: 100000, 5: 100, 319: 5, 320: 1, 352: 2, 33: 1 },
      int64s: { 5: 1000n, 4: 2500n },
      floats: { 167: 90 },
      spellBook: [4], activeEnchantments: [],
    }),
  },
  {
    name: 'jewelry', title: 'Ring of Insight',
    weenie: { validLocations: FINGER },
    data: item({
      ints: { 19: 300, 5: 15, 376: 7, 106: 150, 107: 100, 108: 100, 115: 150, 176: 14, 114: 1, 117: 5 },
      bools: { 130: true, 94: true },
      strings: { 25: 'Ontij', 14: 'Property Details:\n- Aspect: Ember 2\n- Layer: Vitality +1' },
      spellBook: [2], activeEnchantments: [],
    }),
  },
  {
    name: 'consumable', title: 'Healing Philter',
    data: item({
      ints: { 19: 40, 5: 5, 89: 2, 90: 80, 92: 5, 369: 25, 366: 21, 367: 100, 368: 21, 86: 10, 279: 1 },
      floats: { 167: 30 },
      strings: { 14: 'Drink to restore health.', 15: 'A philter of healing.' },
    }),
  },
  {
    name: 'mana stone', title: 'Blue Mana Charm',
    data: item({
      ints: { 19: 500, 5: 5, 107: 3000 },
      floats: { 87: 0.7, 137: 0.1 },
      strings: { 14: 'Use on an item to transfer mana.', 16: 'A charm holding mana.' },
    }),
  },
  {
    name: 'failed appraisal', title: 'Mysterious Buckler',
    weenie: { validLocations: SHIELD, objectDescriptionFlags: 0x20000 },
    viewerShieldSkill: { current: 100, advancementClass: 1 },
    data: item({
      success: false,
      ints: { 19: 700, 5: 300 },
      spellBook: [], activeEnchantments: [],
    }),
  },
  {
    name: 'life caster with Property Details', title: 'Hecatomb Wand',
    weenie: { validLocations: HELD },
    data: item({
      // ACE LifeCasterDisplay.SuppressUnlabelledClientLines removes Int 263 and Float 152; Casters carry no weapon profile.
      ints: { 19: 3000, 5: 60, 45: 128, 33: 1, 114: 1 },
      bools: { 99: true },
      floats: { 144: 0.12 },
      strings: { 14: 'Property Details:\n- Resistance Cleaving: Life\n- Damage bonus for Life: +8% vs. monsters, +4% vs. players' },
      spellBook: [7], activeEnchantments: [],
    }),
  },
  {
    name: 'weapon with Weapon Mods', title: 'Reforged Mace',
    weenie: { validLocations: MELEE },
    data: item({
      ints: { 19: 2200, 5: 200, 353: 4, 292: 2, 370: 4, 158: 8, 159: 5, 160: 2 },
      strings: {
        14: "Strike with intent.\n\nProperty Details:\n- Multi Shot: Fires 2 additional arrows in a 20\u00b0 arc.\n\nWeapon Mods:\n- Paragon: +4 Damage Rating\n- Cleaving: +1 target",
      },
      weaponProfile: { damageType: 4, weaponTime: 60, weaponSkill: 5, damage: 30, damageVariance: 0.5, damageMod: 1.0, weaponLength: 0, maxVelocity: 0, weaponOffense: 0.9, maxVelocityEstimated: 0 },
      spellBook: [], activeEnchantments: [],
    }),
  },
  {
    name: 'container', title: 'Leather Satchel',
    weenie: { itemsCapacity: 24, containersCapacity: 3 },
    data: item({
      ints: { 19: 60, 5: 80, 193: 2, 38: 120, 173: 40, 26: 1, 174: 3, 175: 10 },
      bools: { 3: true, 69: false, 108: true },
      strings: { 25: 'Trinnis' },
    }),
  },
  {
    name: 'healing kit', title: 'Master Healing Kit',
    weenie: { objectDescriptionFlags: 0x10000 },
    data: item({
      ints: { 19: 250, 5: 30, 90: 40, 92: 25 },
      floats: { 100: 1.4 },
      strings: { 16: 'A kit of bandages.' },
    }),
  },
  {
    name: 'portal gem', title: 'Gem of Return',
    data: item({
      ints: { 19: 900, 5: 5, 111: 0x2 | 0x20, 267: 100, 98: 1700000000, 268: 50 },
      int64s: { 3: 5000n },
      strings: { 38: 'Holtburg', 16: 'A gem that opens a way.' },
    }),
  },
  {
    name: 'salvage bag', title: 'Bag of Steel Salvage',
    data: item({
      ints: { 19: 4000, 5: 100, 105: 6, 170: 4, 131: 21 },
      strings: { 16: 'A bag of salvage.', 40: 'Alvin' },
    }),
  },
];

export function fixtureByName(name: string): PopoverFixture {
  const f = FIXTURES.find((x) => x.name === name);
  if (!f) throw new Error(`no fixture named ${name}`);
  return f;
}

// --- readable digest of a model, for goldens -------------------------------------------------------------------

const srcOf = (s: { line: number } | { addition: string }): string => ('line' in s ? `@${s.line}` : `+${s.addition}`);
const markOf = (m: string | null): string => (m === 'up' ? ' [up]' : m === 'down' ? ' [down]' : '');

/** One short line per row, in section order: the form the golden fixtures pin. */
export function digestModel(m: PopoverModel): string[] {
  const out: string[] = [];
  out.push(`title ${JSON.stringify(m.header.title.text)} ${srcOf(m.header.title.src)}`);
  if (m.header.icon) out.push(`icon ${m.header.icon.icon.iconId} ${srcOf(m.header.icon.src)}`);
  if (m.header.subline) out.push(`subline ${m.header.subline.kind} ${JSON.stringify(m.header.subline.text)} ${srcOf(m.header.subline.src)}`);
  if (m.headline) {
    out.push(`headline ${m.headline.kind} element=${m.headline.element ?? 'neutral'}`);
    for (const r of m.headline.rows) {
      out.push(`  ${r.role} ${JSON.stringify(r.value)}${r.extra ? ` / ${JSON.stringify(r.extra)}` : ''}${r.label ? ` label=${JSON.stringify(r.label.text)} ${srcOf(r.label.src)}` : ''}${markOf(r.mark)} ${srcOf(r.src)}`);
    }
  }
  for (const r of m.keyStats) out.push(`stat ${r.kind} ${JSON.stringify(r.text)}${r.value !== null ? ` value=${JSON.stringify(r.value)}` : ''}${markOf(r.mark)} ${srcOf(r.src)}`);
  for (const r of m.protections) out.push(`protect ${r.element} ${r.sentence ? JSON.stringify(r.sentence) : JSON.stringify(r.adjective)} ${r.value}${markOf(r.mark)} ${srcOf(r.src)}`);
  for (const r of m.tags) out.push(`tag ${r.kind} ${JSON.stringify(r.text)}${r.tagKey ? ` key=${JSON.stringify(r.tagKey)}` : ''}${r.number ? ` number=${JSON.stringify(r.number.text)} ${srcOf(r.number.src)}` : ''}${markOf(r.mark)} ${srcOf(r.src)}`);
  for (const r of m.serverDetail.own) out.push(`own ${JSON.stringify(r.text)} ${srcOf(r.src)}`);
  for (const b of m.serverDetail.blocks) {
    out.push(`block ${JSON.stringify(b.title)} ${srcOf(b.header.src)}`);
    for (const r of b.bullets) out.push(`  bullet ${JSON.stringify(r.text)} ${srcOf(r.src)}`);
  }
  for (const r of m.spells.names) out.push(`spell ${r.kind} ${JSON.stringify(r.name)}${r.cantrip ? ' cantrip' : ''}${markOf(r.mark)} ${srcOf(r.src)}`);
  for (const r of m.spells.info) out.push(`spellInfo ${r.kind} ${JSON.stringify(r.text)} ${srcOf(r.src)}`);
  for (const g of m.spells.groups) {
    out.push(`spellGroup ${g.group}${g.header ? ` ${srcOf(g.header.src)}` : ' (no header)'}`);
    for (const e of g.entries) out.push(`  entry ${JSON.stringify(e.name)} ${JSON.stringify(e.description)} ${srcOf(e.src)}`);
  }
  for (const r of m.setRatings) out.push(`setRating ${r.kind} ${JSON.stringify(r.text)}${r.value !== null ? ` value=${JSON.stringify(r.value)}` : ''} ${srcOf(r.src)}`);
  for (const r of m.requirements) {
    out.push(`req ${r.verb ?? '-'} ${JSON.stringify(r.text)} key=${r.reqKey ?? '-'}${r.status ? ` status=${r.status.value} ${srcOf(r.status.src)}` : ''}${markOf(r.mark)} ${srcOf(r.src)}`);
  }
  for (const r of m.notes) out.push(`note ${JSON.stringify(r.text)} ${srcOf(r.src)}`);
  for (const r of m.description) out.push(`description ${r.kind} ${JSON.stringify(r.text)} ${srcOf(r.src)}`);
  for (const r of m.footer) out.push(`footer ${r.kind} ${JSON.stringify(r.text)}${r.value !== null ? ` value=${JSON.stringify(r.value)}` : ''} ${srcOf(r.src)}`);
  return out;
}
