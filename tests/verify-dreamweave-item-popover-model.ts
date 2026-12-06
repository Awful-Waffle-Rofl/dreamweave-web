/**
 * Item popover view model (`buildItemPopoverModel`): golden fixtures, the headline ladder, element colours, buff
 * marks, cantrip order, the server detail blocks, requirement and tag keys, the additions join, and the life
 * caster decision.
 *
 * Every fixture goes through `tests/_harness/aceAppraisal.ts` (only properties an end-of-retail ACE sends) and
 * builds its builder context in ONE shared helper (`tests/_harness/itemPopoverFixtures.ts`). The goldens were
 * produced by running the model and then read line by line against the examine text; the per-section cases below
 * state the rules independently of them.
 */
import { describe, expect, it } from 'vitest';
import { finishAppraisalText, type AppraisalRun } from '../packages/renderer/src/ui/examine/ItemAppraisalText.js';
import { buildItemPopoverModel, type PopoverModel } from '../packages/renderer/src/dreamweave/ui/itemPopover/popoverModel.js';
import { elementFromTypeWords, printedWieldBlocks, tagKeyOf } from '../packages/renderer/src/dreamweave/ui/itemPopover/lineRules.js';
import { splitProtection, type ElementKind } from '../packages/renderer/src/dreamweave/ui/itemPopover/protections.js';
import { damageResistanceToString, DAMAGE_TYPE } from '../packages/renderer/src/ui/examine/appraisalFormat.js';
import {
  FIXTURES, digestModel, fixtureAdditions, fixtureByName, fixtureModel, fixtureText, itemAppraisalContext, type PopoverFixture,
} from './_harness/itemPopoverFixtures.js';
import { buildItemAppraisalText } from '../packages/renderer/src/ui/examine/ItemAppraisalText.js';

// Golden digests: one line per row, `@n` is the examine line the row came from, `+x` an owner-approved addition.
export const GOLDEN: Record<string, string[]> = {
  "melee sword": [
    "title \"Steel Sword of Vigor\" +title",
    "subline skill \"Skill: Sword (Sword)\" @4",
    "headline melee element=slash",
    "  damage \"22.8 - 38\" / \"Slashing\" [up] @5",
    "  speed \"Average\" / \"40\" @6",
    "stat attackSkill \"Bonus to Attack Skill: +15%.\" value=\"+15%\" [up] @7",
    "stat meleeDefense \"Bonus to Melee Defense: +10.0%.\" value=\"+10.0%\" @8",
    "tag sentence \"Cleave: 3 enemies in front arc.\" @12",
    "tag tag \"Critical Strike\" @14",
    "tag tag \"Attuned\" @14",
    "tag tag \"Bonded\" @14",
    "tag tag \"Crushing Blow\" key=\"Crushing Blow\" @14",
    "tag tag \"Biting Strike\" key=\"Biting Strike\" @14",
    "tag sentence \"This item cannot be further imbued.\" @15",
    "spell spell \"Minor Sword Mastery\" cantrip @10",
    "spell spell \"Blood Drinker VI\" @10",
    "spellInfo spellcraft \"Spellcraft: 300.\" @21",
    "spellInfo mana \"Mana: 200 / 200.\" @22",
    "spellInfo manaCost \"Mana Cost: 1 point per 30 seconds.\" @23",
    "spellGroup intrinsic @25",
    "  entry \"Blood Drinker VI\" \"Increases the weapon's damage.\" @26",
    "  entry \"Minor Sword Mastery\" \"Increases the wielder's sword skill.\" @27",
    "spellGroup enchantment @29",
    "  entry \"Strength Self VI\" \"Increases your strength.\" @31",
    "req Restricted \"Restricted to characters of Level 180 or greater.\" key=level:restriction @18",
    "req Wield \"Sword 250\" key=wield:1 @19",
    "req Activation \"Arcane Lore: 250\" key=activate:arcaneLore @20",
    "description description \"A well made sword.\" @33",
    "footer value \"Value: 1,200\" value=\"1,200\" @0",
    "footer burden \"Burden: 250\" value=\"250\" @1",
    "footer workmanship \"Workmanship: Flawless (7)\" value=\"Flawless (7)\" @2",
  ],
  "two-type weapon": [
    "title \"Twin Fang Dagger\" +title",
    "subline skill \"Skill: Dagger (Dagger)\" @3",
    "headline melee element=neutral",
    "  damage \"11 - 22\" / \"Slashing/Piercing\" @4",
    "  speed \"Fast\" / \"20\" @5",
    "tag tag \"Resistance Cleaving: Fire\" key=\"Resistance Cleaving\" @7",
    "tag tag \"Cast on Strike\" key=\"Cast on Strike\" @7",
    "req Wield \"Ontij\" key=- @9",
    "req Wield \"Dagger 200\" key=wield:1 @10",
    "req Wield \"level 100\" key=wield:3 @11",
    "footer value \"Value: 800\" value=\"800\" @0",
    "footer burden \"Burden: 120\" value=\"120\" @1",
  ],
  "bow with elemental bonus": [
    "title \"Lilitha's Fire Bow\" +title",
    "subline skill \"Skill: Missile Weapons (Bow)\" @3",
    "headline launcher element=fire",
    "  damageBonus \"20\" @4",
    "  damageModifier \"+80%\" [up] @6",
    "  elementalBonus \"7\" / \"Fire\" @5",
    "stat speed \"Speed: Average (40)\" value=\"Average\" @7",
    "stat range \"Range: 80 yds.\" value=\"80 yds.\" @8",
    "stat ammo \"Uses arrows as ammunition.\" @9",
    "stat meleeDefense \"Bonus to Melee Defense: +8.0%.\" value=\"+8.0%\" @10",
    "stat missileDefense \"Bonus to Missile Defense: +3.0%.\" value=\"+3.0%\" @11",
    "tag tag \"Biting Strike\" key=\"Biting Strike\" @15",
    "spell spell \"Defender VI\" @13",
    "spellGroup intrinsic @19",
    "  entry \"Defender VI\" \"Increases the wielder's melee defense.\" @20",
    "req Activation \"Missile Weapons: 230\" key=activate:skill @17",
    "description description \"A bow that burns.\" @22",
    "footer value \"Value: 875\" value=\"875\" @0",
    "footer burden \"Burden: 350\" value=\"350\" @1",
  ],
  "ammo": [
    "title \"Flaming Arrow\" +title",
    "subline skill \"Skill: Missile Weapons\" @3",
    "headline melee element=pierce",
    "  damage \"9.8 - 14\" / \"Piercing\" @4",
    "stat ammo \"Used as ammunition by bows.\" @5",
    "stat usesRemaining \"Number of uses remaining: 40\" value=\"40\" @7",
    "footer value \"Value: 5\" value=\"5\" @0",
    "footer burden \"Burden: 2\" value=\"2\" @1",
  ],
  "caster": [
    "title \"Staff of the Ember\" +title",
    "headline caster element=fire",
    "  casterElement \"Fire\" [up] @11",
    "  vsMonsters \"+8.0%\" [up] @12",
    "  vsPlayers \"+2.0%\" [up] @13",
    "stat magicDefense \"Bonus to Magic Defense: +5.0%.\" value=\"+5.0%\" @3",
    "stat manaConversion \"Bonus to Mana Conversion: +10%.\" value=\"+10%\" [down] @9",
    "spell spell \"Epic Magic Resistance\" cantrip @5",
    "spell spell \"Legendary Endurance\" cantrip @5",
    "spell spell \"Flame Bolt VII\" @5",
    "spell spell \"Strength Self VI\" @5",
    "spellInfo spellcraft \"Spellcraft: 280.\" @14",
    "spellInfo mana \"Mana: 400 / 400.\" @15",
    "spellInfo manaCost \"Mana Cost: 1 point per 25 seconds.\" @16",
    "spellGroup intrinsic @18",
    "  entry \"Flame Bolt VII\" \"A bolt of fire.\" @19",
    "  entry \"Epic Magic Resistance\" \"Increases the wielder's magic defense.\" @20",
    "  entry \"Legendary Endurance\" \"Increases the wielder's endurance.\" @21",
    "  entry \"Strength Self VI\" \"Increases your strength.\" @22",
    "req Activation \"Arcane Lore: 220\" key=activate:arcaneLore @7",
    "description description \"A staff of war.\" @24",
    "footer value \"Value: 2,000\" value=\"2,000\" @0",
    "footer burden \"Burden: 90\" value=\"90\" @1",
  ],
  "armor with protections and buffs": [
    "title \"Aluvian Cuirass\" +title",
    "subline covers \"Covers Chest, Abdomen\" @11",
    "headline armor element=neutral",
    "  armorLevel \"290\" [up] @13",
    "protect slash \"Above Average\" 348 @14",
    "protect pierce \"Average\" 261 [down] @15",
    "protect bludgeon \"Above Average\" 377 @16",
    "protect fire \"Poor\" 87 [up] @17",
    "protect cold \"Below Average\" 174 @18",
    "protect acid \"Excellent\" 493 @19",
    "protect electric \"Your armor is extremely conductive.\" -145 @20",
    "protect nether \"Unparalleled\" 580 @21",
    "tag tag \"Bonded\" @25",
    "spell spell \"Legendary Endurance\" cantrip @23",
    "spell spell \"Defender VI\" @23",
    "spellGroup intrinsic @31",
    "  entry \"Legendary Endurance\" \"Increases the wielder's endurance.\" @32",
    "  entry \"Defender VI\" \"Increases the wielder's melee defense.\" @33",
    "setRating set \"Set: Soldier's\" value=\"Soldier's\" @6",
    "setRating rating \"Dam 3\" value=\"3\" @7",
    "setRating rating \"Crit 5\" value=\"5\" @7",
    "setRating vitality \"This item adds 10 Vitality.\" value=\"10\" @8",
    "req Wield \"Aluvian\" key=- @27",
    "req Wield \"level 150\" key=wield:1 @28",
    "req Activation \"Arcane Lore: 200\" key=activate:arcaneLore @29",
    "req Activation \"Allegiance Rank: 2\" key=activate:rank @29",
    "req Activation \"Aluvian\" key=activate:heritage @29",
    "req Activation \"Missile Defense: 180\" key=activate:skill @29",
    "req Activation \"Endurance: 90\" key=activate:attribute @29",
    "req Activation \"Health: 120\" key=activate:vital @29",
    "description description \"A breastplate.\" @35",
    "footer value \"Value: 6,000\" value=\"6,000\" @0",
    "footer burden \"Burden: 600\" value=\"600\" @1",
    "footer tinkered \"This item has been tinkered 3 times.\" value=\"3\" @2",
    "footer tinkerer \"Last tinkered by Mymer.\" value=\"Mymer\" @3",
    "footer workmanship \"Workmanship: Nearly flawless (6)\" value=\"Nearly flawless (6)\" @4",
  ],
  "shield": [
    "title \"Kite Shield\" +title",
    "headline shield element=neutral",
    "  baseShield \"120\" @3",
    "  effectiveShield \"100\" / \"(with Shield skill)\" label=\"with your skill\" +label @4",
    "stat armorLevel \"Armor Level: 120\" value=\"120\" @6",
    "protect slash \"Average\" 120 @7",
    "protect pierce \"Average\" 120 @8",
    "protect bludgeon \"Average\" 120 @9",
    "protect fire \"Below Average\" 60 @10",
    "protect cold \"Below Average\" 60 @11",
    "protect acid \"Below Average\" 60 @12",
    "protect electric \"Above Average\" 180 @13",
    "protect nether \"No\" 0 @14",
    "footer value \"Value: 900\" value=\"900\" @0",
    "footer burden \"Burden: 400\" value=\"400\" @1",
  ],
  "cloak": [
    "title \"Cloak of Embers\" +title",
    "headline itemLevel element=neutral",
    "  itemLevel \"2\" / \"5\" @9",
    "stat itemXp \"Item XP: 2,500 / 3,000\" value=\"2,500\" @10",
    "tag sentence \"Cooldown When Used: 1m 30s\" @6",
    "tag tag \"Bonded\" @7",
    "tag sentence \"This cloak has a chance to reduce an incoming attack by 200 damage.\" @12",
    "spell spell \"Defender VI\" @4",
    "spellGroup intrinsic @15",
    "  entry \"Defender VI\" \"Increases the wielder's melee defense.\" @16",
    "footer value \"Value: 100,000\" value=\"100,000\" @0",
    "footer burden \"Burden: 100\" value=\"100\" @1",
  ],
  "jewelry": [
    "title \"Ring of Insight\" +title",
    "tag tag \"Attuned\" @9",
    "tag sentence \"This item is tethered to the left side.\" @10",
    "block \"Property Details\" @13",
    "  bullet \"Aspect: Ember 2\" @14",
    "  bullet \"Layer: Vitality +1\" @15",
    "spell spell \"Minor Sword Mastery\" cantrip @7",
    "spellInfo spellcraft \"Spellcraft: 150.\" @18",
    "spellInfo mana \"Mana: 100 / 100.\" @19",
    "spellInfo manaCost \"Mana Cost: 5.\" @21",
    "spellInfo manaCostNote \"(Can be reduced by the Mana Conversion skill)\" @22",
    "spellGroup intrinsic @24",
    "  entry \"Minor Sword Mastery\" \"Increases the wielder's sword skill.\" @25",
    "setRating rating \"Heal Boost 7\" value=\"7\" @3",
    "req Activation \"Arcane Lore: 150\" key=activate:skill @16",
    "req - \"This item can only be activated by Ontij.\" key=- @17",
    "footer value \"Value: 300\" value=\"300\" @0",
    "footer burden \"Burden: 15\" value=\"15\" @1",
  ],
  "consumable": [
    "title \"Healing Philter\" +title",
    "stat boost \"Restores 80 Health when used.\" value=\"80\" @16",
    "stat usesRemaining \"Number of uses remaining: 5\" value=\"5\" @17",
    "tag sentence \"You can only carry 1 of these items.\" @5",
    "tag sentence \"Cooldown When Used: 30s\" @6",
    "own \"Drink to restore health.\" @8",
    "req Restricted \"Restricted to characters of Level 10 or greater.\" key=level:restriction @10",
    "req Use \"level 25\" key=use:level @12",
    "req Use \"Healing of at least 100\" key=use:skill @13",
    "req Use \"specialized Healing\" key=use:spec @14",
    "description description \"A philter of healing.\" @19",
    "footer value \"Value: 40\" value=\"40\" @0",
    "footer burden \"Burden: 5\" value=\"5\" @1",
  ],
  "mana stone": [
    "title \"Blue Mana Charm\" +title",
    "stat manaStone \"Stored Mana: 3000\" value=\"3000\" @6",
    "stat manaStone \"Efficiency: 70%\" value=\"70%\" @7",
    "stat manaStone \"Chance of Destruction: 10%\" value=\"10%\" @8",
    "own \"Use on an item to transfer mana.\" @5",
    "description description \"A charm holding mana.\" @10",
    "footer value \"Value: 500\" value=\"500\" @0",
    "footer burden \"Burden: 5\" value=\"5\" @1",
  ],
  "failed appraisal": [
    "title \"Mysterious Buckler\" +title",
    "stat shieldUnknown \"Shield Level: Unknown\" @3",
    "stat usesRemaining \"Number of uses remaining:  Unknown\" value=\"Unknown\" @8",
    "spell unknown \"unknown.\" @5",
    "spellInfo unknown \"Spells: unknown.\" @10",
    "footer value \"Value: 700\" value=\"700\" @0",
    "footer burden \"Burden: 300\" value=\"300\" @1",
  ],
  "life caster with Property Details": [
    "title \"Hecatomb Wand\" +title",
    "stat manaConversion \"Bonus to Mana Conversion: +12%.\" value=\"+12%\" @13",
    "tag tag \"Attuned\" @6",
    "tag tag \"Bonded\" @6",
    "tag tag \"Ivoryable\" @6",
    "block \"Property Details\" @9",
    "  bullet \"Resistance Cleaving: Life\" @10",
    "  bullet \"Damage bonus for Life: +8% vs. monsters, +4% vs. players\" @11",
    "spell spell \"Flame Bolt VII\" @4",
    "spellGroup intrinsic @15",
    "  entry \"Flame Bolt VII\" \"A bolt of fire.\" @16",
    "footer value \"Value: 3,000\" value=\"3,000\" @0",
    "footer burden \"Burden: 60\" value=\"60\" @1",
  ],
  "weapon with Weapon Mods": [
    "title \"Reforged Mace\" +title",
    "subline skill \"Skill: Mace (Mace)\" @6",
    "headline melee element=bludgeon",
    "  damage \"15 - 30\" / \"Bludgeoning\" @7",
    "  speed \"Slow\" / \"60\" @8",
    "stat attackSkill \"Bonus to Attack Skill: -10%.\" value=\"-10%\" @9",
    "tag sentence \"Cleave: 2 enemies in front arc.\" @11",
    "own \"Strike with intent.\" @14",
    "block \"Property Details\" @16",
    "  bullet \"Multi Shot: Fires 2 additional arrows in a 20\u00b0 arc.\" @17",
    "block \"Weapon Mods\" @19",
    "  bullet \"Paragon: +4 Damage Rating\" @20",
    "  bullet \"Cleaving: +1 target\" @21",
    "setRating rating \"Dam 4\" value=\"4\" @3",
    "req Wield \"trained Mace\" key=wield:1 @22",
    "footer value \"Value: 2,200\" value=\"2,200\" @0",
    "footer burden \"Burden: 200\" value=\"200\" @1",
  ],
  "container": [
    "title \"Leather Satchel\" +title",
    "stat capacity \"Can hold up to 24 items and 3 containers.\" @6",
    "stat capacity \"3 of 10 pages full.\" @8",
    "stat lock \"Locked\" @10",
    "stat lock \"The lock looks difficult to pick (Resistance 120).\" @12",
    "stat usesRemaining \"Contains 2 keys.\" value=\"2\" @13",
    "req Use \"Throne of Destiny\" key=- @4",
    "footer value \"Value: 60\" value=\"60\" @0",
    "footer burden \"Burden: 80\" value=\"80\" @1",
    "footer craftsman \"Created by Trinnis.\" value=\"Trinnis\" @14",
    "footer notSellable \"This item cannot be sold.\" @15",
    "footer rare \"This rare item has a timer restriction of 3 minutes. You will not be able to use another rare item with a timer within 3 minutes of using this one.\" @17",
  ],
  "healing kit": [
    "title \"Master Healing Kit\" +title",
    "stat heal \"Bonus to Healing Skill: 40\" value=\"40\" @5",
    "stat heal \"Restoration Bonus: 140%\" value=\"140\" @6",
    "stat usesRemaining \"Number of uses remaining: 25\" value=\"25\" @7",
    "description description \"A kit of bandages.\" @9",
    "footer value \"Value: 250\" value=\"250\" @0",
    "footer burden \"Burden: 30\" value=\"30\" @1",
  ],
  "portal gem": [
    "title \"Gem of Return\" +title",
    "stat destination \"Destination: Holtburg\" value=\"Holtburg\" @5",
    "description expiry \"This item expires in 50 seconds.\" @6",
    "description description \"A gem that opens a way.\" @8",
    "description portal \"Player Killers may not use this portal.\" @10",
    "description portal \"This portal cannot be recalled nor linked to.\" @11",
    "description augmentCost \"Using this gem will drain 5000 points of your available experience.\" @13",
    "footer value \"Value: 900\" value=\"900\" @0",
    "footer burden \"Burden: 5\" value=\"5\" @1",
  ],
  "salvage bag": [
    "title \"Bag of Steel Salvage\" +title",
    "description description \"A bag of salvage.\" @9",
    "footer value \"Value: 4,000\" value=\"4,000\" @0",
    "footer burden \"Burden: 100\" value=\"100\" @1",
    "footer imbuer \"Imbued by Alvin.\" value=\"Alvin\" @2",
    "footer workmanship \"Workmanship: Well-crafted (1.50)\" value=\"Well-crafted (1.50)\" @3",
    "footer salvaged \"Salvaged from 4 items.\" value=\"4\" @5",
  ],
};

const model = (name: string, extra = {}): PopoverModel => fixtureModel(fixtureByName(name), extra).model;

/** A copy of a fixture with some tables overridden (hand-built, so it skips the ACE-shape check on purpose). */
function variant(f: PopoverFixture, patch: { ints?: Record<number, number>; weaponProfile?: Partial<NonNullable<PopoverFixture['data']['weaponProfile']>>; int64s?: Record<number, bigint>; remove?: number[] }): PopoverFixture {
  const ints = new Map(f.data.propertiesInt ?? []);
  for (const [k, v] of Object.entries(patch.ints ?? {})) ints.set(Number(k), v);
  for (const k of patch.remove ?? []) ints.delete(k);
  const int64 = new Map(f.data.propertiesInt64 ?? []);
  for (const [k, v] of Object.entries(patch.int64s ?? {})) int64.set(Number(k), v);
  const wp = patch.weaponProfile ? { damageType: 0, weaponTime: 0, weaponSkill: 0, damage: 1, damageVariance: 0, damageMod: 1, weaponLength: 0, maxVelocity: 0, weaponOffense: 1, maxVelocityEstimated: 0, ...f.data.weaponProfile, ...patch.weaponProfile } : f.data.weaponProfile;
  return { ...f, data: { ...f.data, propertiesInt: ints, propertiesInt64: int64, weaponProfile: wp } };
}

describe('golden fixtures', () => {
  it('every fixture has a golden and every golden a fixture', () => {
    expect(Object.keys(GOLDEN).sort()).toEqual(FIXTURES.map((f) => f.name).sort());
    expect(FIXTURES.length).toBeGreaterThanOrEqual(14);
  });
  for (const f of FIXTURES) {
    it(`${f.name}: the model digest is pinned`, () => {
      expect(digestModel(fixtureModel(f).model)).toEqual(GOLDEN[f.name]);
    });
  }
});

describe('headline ladder (first match wins, one rung)', () => {
  const kinds: Array<[string, string | null]> = [
    ['melee sword', 'melee'], ['two-type weapon', 'melee'], ['ammo', 'melee'], ['bow with elemental bonus', 'launcher'],
    ['caster', 'caster'], ['shield', 'shield'], ['armor with protections and buffs', 'armor'], ['cloak', 'itemLevel'],
    ['jewelry', null], ['consumable', null], ['mana stone', null], ['failed appraisal', null],
    ['life caster with Property Details', null], ['weapon with Weapon Mods', 'melee'],
  ];
  for (const [name, kind] of kinds) {
    it(`${name} -> ${kind ?? 'no headline'}`, () => { expect(model(name).headline?.kind ?? null).toBe(kind); });
  }

  it('the armor rung wins over Item Level, and Item Level falls to the key stats', () => {
    const f = variant(fixtureByName('armor with protections and buffs'), { ints: { 319: 5, 320: 1 }, int64s: { 5: 1000n, 4: 2500n } });
    const m = fixtureModel(f).model;
    expect(m.headline?.kind).toBe('armor');
    expect(m.keyStats.map((s) => s.kind)).toEqual(expect.arrayContaining(['itemLevel', 'itemXp']));
  });

  it('the shield rung wins over armor; Armor Level and the resistances stay as rows', () => {
    const m = model('shield');
    expect(m.headline?.kind).toBe('shield');
    expect(m.keyStats.map((s) => s.kind)).toContain('armorLevel');
    expect(m.protections).toHaveLength(8);
  });

  it('the shield headline relabels the effective level as an addition', () => {
    const eff = model('shield').headline!.rows.find((r) => r.role === 'effectiveShield')!;
    expect(eff.label).toEqual({ text: 'with your skill', src: { addition: 'label' } });
    expect(eff.value).toBe('100');
  });

  it('a launcher takes Damage Bonus, Damage Modifier and Elemental Damage Bonus; Speed and Range stay rows', () => {
    const m = model('bow with elemental bonus');
    expect(m.headline!.rows.map((r) => r.role)).toEqual(['damageBonus', 'damageModifier', 'elementalBonus']);
    expect(m.keyStats.map((s) => s.kind)).toEqual(expect.arrayContaining(['speed', 'range', 'ammo']));
  });

  it('a melee headline carries Damage with Speed, and Attack Skill stays a row', () => {
    const m = model('melee sword');
    expect(m.headline!.rows.map((r) => [r.role, r.value, r.extra])).toEqual([['damage', '22.8 - 38', 'Slashing'], ['speed', 'Average', '40']]);
    expect(m.keyStats.map((s) => s.kind)).toContain('attackSkill');
  });

  it('the caster rung beats a weapon profile if one is ever sent; the weapon lines fall to key stats', () => {
    const f = { ...fixtureByName('caster'), data: { ...fixtureByName('caster').data, weaponProfile: { damageType: 0x10, weaponTime: 40, weaponSkill: 34, damage: 10, damageVariance: 0, damageMod: 1, weaponLength: 0, maxVelocity: 0, weaponOffense: 1, maxVelocityEstimated: 0 } } };
    const m = fixtureModel(f).model;
    expect(m.headline?.kind).toBe('caster');
    expect(m.keyStats.map((s) => s.kind)).toContain('damage');
  });

  it('the caster headline is the element with its two printed figures', () => {
    expect(model('caster').headline!.rows.map((r) => [r.role, r.value])).toEqual([['casterElement', 'Fire'], ['vsMonsters', '+8.0%'], ['vsPlayers', '+2.0%']]);
  });
});

describe('element colour from the printed type words', () => {
  const sword = fixtureByName('melee sword');
  const cases: Array<[number, ElementKind | null]> = [
    [DAMAGE_TYPE.Slash, 'slash'], [DAMAGE_TYPE.Pierce, 'pierce'], [DAMAGE_TYPE.Bludgeon, 'bludgeon'], [DAMAGE_TYPE.Cold, 'cold'],
    [DAMAGE_TYPE.Fire, 'fire'], [DAMAGE_TYPE.Acid, 'acid'], [DAMAGE_TYPE.Electric, 'electric'], [DAMAGE_TYPE.Nether, 'nether'],
    [DAMAGE_TYPE.Base, null], [DAMAGE_TYPE.Slash | DAMAGE_TYPE.Pierce, null], [DAMAGE_TYPE.Fire | DAMAGE_TYPE.Cold, null], [0, null],
  ];
  for (const [bits, element] of cases) {
    it(`damage type 0x${bits.toString(16)} -> ${element ?? 'neutral'}`, () => {
      const m = fixtureModel(variant(sword, { weaponProfile: { damageType: bits } })).model;
      expect(m.headline?.kind).toBe('melee');
      expect(m.headline?.element).toBe(element);
    });
  }
  it('elementFromTypeWords reads the words damageTypeToString prints', () => {
    expect(elementFromTypeWords('Electrical')).toBe('electric');
    expect(elementFromTypeWords('Slashing/Piercing')).toBeNull();
    expect(elementFromTypeWords('Prismatic')).toBeNull();
    expect(elementFromTypeWords('')).toBeNull();
    expect(elementFromTypeWords(undefined)).toBeNull();
  });
});

describe('buff marks come from the run colour', () => {
  it('green is up, red is down, plain is none', () => {
    const sword = model('melee sword');
    expect(sword.headline!.rows[0].mark).toBe('up'); // Damage (weapon enchantment 0x8, colour set)
    expect(sword.headline!.rows[1].mark).toBeNull();
    expect(model('caster').keyStats.find((s) => s.kind === 'manaConversion')!.mark).toBe('down'); // highlighted, colour bit clear
    const armor = model('armor with protections and buffs');
    expect(armor.headline!.rows[0].mark).toBe('up');
    expect(armor.protections.map((p) => p.mark)).toEqual([null, 'down', null, 'up', null, null, null, null]);
  });
  it('the mark equals the colour of the examine line the row came from', () => {
    for (const f of FIXTURES) {
      const { text, model: m } = fixtureModel(f);
      const rows: Array<{ mark: string | null; src: { line: number } | { addition: string } }> = [
        ...(m.headline?.rows ?? []), ...m.keyStats, ...m.protections, ...m.tags, ...m.requirements, ...m.spells.names,
      ];
      for (const r of rows) {
        if (!('line' in r.src)) continue;
        const c = text.lines[r.src.line].color;
        expect(r.mark, `${f.name} line ${r.src.line}`).toBe(c === 1 ? 'up' : c === 2 ? 'down' : null);
      }
    }
  });
});

describe('spells', () => {
  it('cantrips (Minor, Major, Epic, Legendary) come first, the rest keep the builder order', () => {
    expect(model('caster').spells.names.map((n) => n.name)).toEqual(['Epic Magic Resistance', 'Legendary Endurance', 'Flame Bolt VII', 'Strength Self VI']);
    expect(model('caster').spells.names.map((n) => n.cantrip)).toEqual([true, true, false, false]);
  });
  it('descriptions stay in builder order for the Shift state', () => {
    const g = model('caster').spells.groups;
    expect(g).toHaveLength(1);
    expect(g[0].group).toBe('intrinsic');
    expect(g[0].entries.map((e) => e.name)).toEqual(['Flame Bolt VII', 'Epic Magic Resistance', 'Legendary Endurance', 'Strength Self VI']);
    expect(g[0].entries[0]).toMatchObject({ name: 'Flame Bolt VII', description: 'A bolt of fire.' });
  });
  it('active enchantments form their own group', () => {
    const f = { ...fixtureByName('melee sword'), data: { ...fixtureByName('melee sword').data, activeEnchantments: [6] } };
    const g = fixtureModel(f).model.spells.groups;
    expect(g.map((x) => x.group)).toEqual(['intrinsic', 'enchantment']);
    expect(g[1].entries[0]).toMatchObject({ name: 'Strength Self VI', description: 'Increases your strength.' });
  });
  it('a failed appraisal prints Spells: unknown. and no activation requirements', () => {
    const m = model('failed appraisal');
    expect(m.spells.names.map((n) => n.kind)).toEqual(['unknown']);
    expect(m.requirements.filter((r) => r.verb === 'Activation')).toEqual([]);
    expect(m.notes).toEqual([]);
  });
});

describe('server detail blocks (the Use string)', () => {
  it('property details alone', () => {
    const d = model('jewelry').serverDetail;
    expect(d.own).toEqual([]);
    expect(d.blocks.map((b) => [b.title, b.bullets.map((x) => x.text)])).toEqual([['Property Details', ['Aspect: Ember 2', 'Layer: Vitality +1']]]);
  });
  it('own text, details and weapon mods', () => {
    const d = model('weapon with Weapon Mods').serverDetail;
    expect(d.own.map((r) => r.text)).toEqual(['Strike with intent.']);
    expect(d.blocks.map((b) => b.title)).toEqual(['Property Details', 'Weapon Mods']);
    expect(d.blocks[1].bullets.map((r) => r.text)).toEqual(['Paragon: +4 Damage Rating', 'Cleaving: +1 target']);
  });
  it('plain own use text has no blocks', () => {
    const d = model('consumable').serverDetail;
    expect(d.own.map((r) => r.text)).toEqual(['Drink to restore health.']);
    expect(d.blocks).toEqual([]);
  });
  it('every bullet row points at the examine line that printed it', () => {
    for (const name of ['jewelry', 'weapon with Weapon Mods', 'life caster with Property Details']) {
      const f = fixtureByName(name);
      const { text, model: m } = fixtureModel(f);
      for (const b of m.serverDetail.blocks) {
        for (const r of [b.header, ...b.bullets]) {
          const line = text.lines[(r.src as { line: number }).line].text;
          expect(line === r.text || line === `- ${r.text}` || line === `${b.title}:`, `${name}: ${line}`).toBe(true);
        }
      }
    }
  });
});

describe('life and summoner casters (decision)', () => {
  // ACE never sends a weapon profile for a Caster (AppraiseInfo.cs:874-875 `if (!(weapon is Caster)) WeaponProfile = ...`),
  // and LifeCasterDisplay removes Int 263 and Float 152, so neither the weapon `Damage:` rung nor the caster rung has
  // a line to match. The ladder therefore needs no special case: the rung is simply absent and the model shows no
  // headline, while the server's own lines arrive as Property Details.
  it('prints no weapon damage line and gets no headline', () => {
    const f = fixtureByName('life caster with Property Details');
    const { text, model: m } = fixtureModel(f);
    expect(f.data.weaponProfile).toBeUndefined();
    expect(text.lines.some((l) => /^Damage( Bonus)?:/.test(l.text))).toBe(false);
    expect(m.headline).toBeNull();
    expect(m.keyStats.map((s) => s.kind)).not.toContain('damage');
  });
  it('keeps the server caster lines as Property Details bullets', () => {
    const bullets = model('life caster with Property Details').serverDetail.blocks[0].bullets.map((b) => b.text);
    expect(bullets).toEqual(['Resistance Cleaving: Life', 'Damage bonus for Life: +8% vs. monsters, +4% vs. players']);
  });
});

describe('requirement keys', () => {
  const keys = (name: string) => model(name).requirements.map((r) => [r.verb, r.text, r.reqKey]);
  it('maps the wield blocks even when earlier lines are not blocks', () => {
    expect(keys('two-type weapon')).toEqual([['Wield', 'Ontij', null], ['Wield', 'Dagger 200', 'wield:1'], ['Wield', 'level 100', 'wield:3']]);
    expect(keys('armor with protections and buffs').slice(0, 2)).toEqual([['Wield', 'Aluvian', null], ['Wield', 'level 150', 'wield:1']]);
    expect(keys('weapon with Weapon Mods')).toEqual([['Wield', 'trained Mace', 'wield:1']]);
  });
  it('maps every activation part to its key in print order', () => {
    expect(keys('armor with protections and buffs').slice(2)).toEqual([
      ['Activation', 'Arcane Lore: 200', 'activate:arcaneLore'], ['Activation', 'Allegiance Rank: 2', 'activate:rank'],
      ['Activation', 'Aluvian', 'activate:heritage'], ['Activation', 'Missile Defense: 180', 'activate:skill'],
      ['Activation', 'Endurance: 90', 'activate:attribute'], ['Activation', 'Health: 120', 'activate:vital'],
    ]);
  });
  it('tells Arcane Lore the difficulty from Arcane Lore the item skill', () => {
    expect(keys('melee sword').find((k) => k[0] === 'Activation')).toEqual(['Activation', 'Arcane Lore: 250', 'activate:arcaneLore']);
    expect(keys('jewelry')).toEqual([['Activation', 'Arcane Lore: 150', 'activate:skill'], [null, 'This item can only be activated by Ontij.', null]]);
  });
  it('maps use and level restriction lines', () => {
    expect(keys('consumable')).toEqual([
      ['Restricted', 'Restricted to characters of Level 10 or greater.', 'level:restriction'],
      ['Use', 'level 25', 'use:level'], ['Use', 'Healing of at least 100', 'use:skill'], ['Use', 'specialized Healing', 'use:spec'],
    ]);
  });
  it('gives no wield key without the raw ints (never a guess)', () => {
    const f = fixtureByName('two-type weapon');
    const m = fixtureModel(f, { ints: undefined }).model;
    expect(m.requirements.map((r) => r.reqKey)).toEqual([null, null, null]);
  });
  it('an extra Wield requires line the ints do not explain leaves every wield key correct or null', () => {
    for (const name of ['two-type weapon', 'armor with protections and buffs', 'weapon with Weapon Mods']) {
      const f = fixtureByName(name);
      const base = fixtureText(f);
      const original = new Map(fixtureModel(f).model.requirements.map((r) => [r.text, r.reqKey]));
      const runs: AppraisalRun[] = [...base.runs, { separator: '\n', text: 'Wield requires foo', color: 0, section: 'ShowWieldRequirements' }];
      const m = buildItemPopoverModel(finishAppraisalText({ value: base.value, burden: base.burden }, runs), fixtureAdditions(f));
      const wield = m.requirements.filter((r) => r.verb === 'Wield');
      expect(wield.map((r) => r.text)).toContain('foo');
      for (const r of wield) {
        const was = original.get(r.text);
        expect(r.reqKey === null || r.reqKey === was, `${name}: ${r.text} -> ${r.reqKey}`).toBe(true);
      }
      // the shifted mapping is detected: no wield line keeps a key
      expect(wield.map((r) => r.reqKey).filter((k) => k !== null)).toEqual([]);
    }
  });
  it('a block whose line does not read like its difficulty gets no key', () => {
    const f = fixtureByName('armor with protections and buffs');
    const m = fixtureModel(f, { ints: new Map([...f.data.propertiesInt!, [160, 999]]) }).model;
    expect(m.requirements.filter((r) => r.verb === 'Wield').map((r) => r.reqKey)).toEqual([null, null]);
  });
  it('printedWieldBlocks mirrors the builder loop', () => {
    const i = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));
    expect(printedWieldBlocks(i({ 158: 1, 159: 2, 160: 3, 276: 8, 277: 11, 278: 3 }))).toEqual([1, 4]);
    expect(printedWieldBlocks(i({ 158: 1, 159: 2 }))).toEqual([]); // difficulty missing: not printed
    expect(printedWieldBlocks(i({ 158: 99, 159: 2, 160: 3, 270: 1, 271: 2, 272: 3 }))).toEqual([]); // unknown type ends the loop
    expect(printedWieldBlocks(undefined)).toEqual([]);
  });
  it('requirement keys are exactly the contract names', () => {
    const all = new Set(FIXTURES.flatMap((f) => fixtureModel(f).model.requirements.map((r) => r.reqKey)).filter((k) => k));
    const allowed = new Set(['wield:1', 'wield:2', 'wield:3', 'wield:4', 'use:level', 'use:skill', 'use:spec', 'activate:arcaneLore', 'activate:rank', 'activate:heritage', 'activate:skill', 'activate:attribute', 'activate:vital', 'level:restriction']);
    for (const k of all) expect(allowed.has(k as string)).toBe(true);
    expect(all.size).toBeGreaterThanOrEqual(11);
  });
});

describe('tag keys', () => {
  it('only the four keywords carry a tagKey', () => {
    const tags = FIXTURES.flatMap((f) => fixtureModel(f).model.tags);
    const keyed = new Set(tags.filter((t) => t.tagKey).map((t) => t.tagKey));
    expect(keyed).toEqual(new Set(['Biting Strike', 'Crushing Blow', 'Resistance Cleaving', 'Cast on Strike']));
    expect(tags.filter((t) => t.tagKey).every((t) => t.kind === 'tag')).toBe(true);
    expect(tagKeyOf('Resistance Cleaving: Fire')).toBe('Resistance Cleaving');
    expect(tagKeyOf('Armor Cleaving')).toBeNull();
    expect(tagKeyOf('Bonded')).toBeNull();
  });
  it('Properties: items split on the comma and Cleave stays one sentence', () => {
    const m = model('melee sword');
    expect(m.tags.filter((t) => t.kind === 'tag').map((t) => t.text)).toEqual(['Critical Strike', 'Attuned', 'Bonded', 'Crushing Blow', 'Biting Strike']);
    expect(m.tags.find((t) => t.text.startsWith('Cleave:'))).toMatchObject({ kind: 'sentence', text: 'Cleave: 3 enemies in front arc.' });
  });
});

describe('additions (the only rows that do not come from a line)', () => {
  it('title and icon carry their own source; a missing icon is null', () => {
    const f = fixtureByName('melee sword');
    const m = fixtureModel(f, { icon: { iconId: 0x6001234 } }).model;
    expect(m.header.title).toEqual({ text: 'Steel Sword of Vigor', src: { addition: 'title' } });
    expect(m.header.icon).toEqual({ icon: { iconId: 0x6001234 }, src: { addition: 'icon' } });
    expect(fixtureModel(f).model.header.icon).toBeNull();
  });
  it('tag numbers and requirement marks join by key and carry their own source', () => {
    const f = fixtureByName('two-type weapon');
    const m = fixtureModel(f, { tagNumbers: { 'Resistance Cleaving': 'Fire x2', 'Cast on Strike': 'Flame Bolt VII' }, reqStatus: { 'wield:1': 'met', 'wield:3': 'unmet' } }).model;
    expect(m.tags.map((t) => t.number)).toEqual([
      { text: 'Fire x2', src: { addition: 'tagNumber' } }, { text: 'Flame Bolt VII', src: { addition: 'tagNumber' } },
    ]);
    expect(m.requirements.map((r) => r.status)).toEqual([null, { value: 'met', src: { addition: 'reqStatus' } }, { value: 'unmet', src: { addition: 'reqStatus' } }]);
  });
  it('an unkeyed tag or requirement never receives an addition', () => {
    const m = fixtureModel(fixtureByName('melee sword'), { tagNumbers: { 'Biting Strike': '150%' }, reqStatus: { 'wield:1': 'met' } }).model;
    expect(m.tags.filter((t) => t.number).map((t) => t.text)).toEqual(['Biting Strike']);
    expect(m.requirements.filter((r) => r.status).map((r) => r.reqKey)).toEqual(['wield:1']);
  });
});

describe('protections', () => {
  it('splits a normal row into element, adjective and number', () => {
    expect(splitProtection('Slashing: Above Average  (348)')).toEqual({ element: 'slash', adjective: 'Above Average', sentence: null, value: '348' });
    expect(splitProtection('Nether: No  (0)')).toEqual({ element: 'nether', adjective: 'No', sentence: null, value: '0' });
  });
  it('splits the negative-modifier sentence and keeps the sentence word for word', () => {
    expect(splitProtection('Your armor is extremely conductive.  (-145)')).toEqual({ element: 'electric', adjective: null, sentence: 'Your armor is extremely conductive.', value: '-145' });
  });
  it('rejects a line that is not a resistance row', () => {
    expect(splitProtection('Armor Level: 290')).toBeNull();
    expect(splitProtection('Your armor is shiny.  (3)')).toBeNull();
  });
  it('reads every row the builder can print, for every type and modifier band', () => {
    const types: Array<[number, ElementKind]> = [
      [DAMAGE_TYPE.Slash, 'slash'], [DAMAGE_TYPE.Pierce, 'pierce'], [DAMAGE_TYPE.Bludgeon, 'bludgeon'], [DAMAGE_TYPE.Cold, 'cold'],
      [DAMAGE_TYPE.Fire, 'fire'], [DAMAGE_TYPE.Acid, 'acid'], [DAMAGE_TYPE.Electric, 'electric'], [DAMAGE_TYPE.Nether, 'nether'],
    ];
    for (const [type, element] of types) {
      for (const mod of [-1.5, -0.1, 0, 0.3, 0.6, 1.0, 1.4, 1.8, 2.5]) {
        const line = damageResistanceToString(type, 200, mod)!;
        const p = splitProtection(line);
        expect(p, line).not.toBeNull();
        expect(p!.element, line).toBe(element);
        expect(p!.sentence !== null, line).toBe(mod < 0);
        expect(line.includes(p!.value), line).toBe(true);
      }
    }
  });
});

describe('unknown wording is never dropped', () => {
  it('a line no rule names goes to notes verbatim, claimed by the notes rule', () => {
    const f = fixtureByName('melee sword');
    const base = fixtureText(f);
    const runs: AppraisalRun[] = [...base.runs, { separator: '\n\n', text: 'A brand new retail sentence.', color: 0, section: 'ShowBrandNew' }];
    const m = buildItemPopoverModel(finishAppraisalText({ value: base.value, burden: base.burden }, runs), fixtureAdditions(f));
    expect(m.notes.map((n) => n.text)).toEqual(['A brand new retail sentence.']);
    expect(m.claims.filter((c) => c.rule === 'notes')).toHaveLength(1);
  });
  it('a reworded line inside a known section also lands in notes', () => {
    const f = fixtureByName('melee sword');
    const base = fixtureText(f);
    const runs = base.runs.map((r) => (r.section === 'ShowDefenseModData' ? { ...r, text: 'Melee Defense Bonus: +10.0%' } : r));
    const m = buildItemPopoverModel(finishAppraisalText({ value: base.value, burden: base.burden }, runs), fixtureAdditions(f));
    expect(m.notes.map((n) => n.text)).toEqual(['Melee Defense Bonus: +10.0%']);
  });
});

describe('the examine context is the shared one', () => {
  it('every fixture text equals a direct builder call with the shared context', () => {
    for (const f of FIXTURES) expect(fixtureText(f).text).toBe(buildItemAppraisalText(f.data, itemAppraisalContext(f)).text);
  });
});
