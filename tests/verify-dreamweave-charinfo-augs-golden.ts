/**
 * Character Information report: a golden over EVERY luminance and gem augmentation id, with the expected
 * lines taken from origin/main's CharacterInfoReport.ts output (before the DreamWeave option existed), plus
 * the DreamWeave option keeping the lines for 293 and 327, which the augmentation list does not show.
 * Every token below resolves to a synthetic string naming the token, so a swapped or dropped line shows.
 */
import { describe, expect, it } from 'vitest';
import { acStringHash, registerStringTable } from '@ac/dat-parser/file-types/LayoutDesc.js';
import { buildCharacterInfoReport, type CharacterInfoSource } from '@ac/renderer/ui/CharacterInfoReport.js';
import { AUG_IDS, characterInfoAugLines } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/index.js';
import { mountAugList } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augPanel.js';
import { loadDomWindow } from './_harness/dom.js';

const LUM_TOKENS = ["ID_CharacterInfo_Luminance_Base_Damage","ID_CharacterInfo_Luminance_Spec_Damage","ID_CharacterInfo_Luminance_Base_Reduction","ID_CharacterInfo_Luminance_Spec_Reduction","ID_CharacterInfo_Luminance_Base_Crit_Damage","ID_CharacterInfo_Luminance_Spec_Crit_Damage","ID_CharacterInfo_Luminance_Base_Crit_Reduction","ID_CharacterInfo_Luminance_Spec_Crit_Reduction","ID_CharacterInfo_Luminance_Base_Surge_Chance","ID_CharacterInfo_Luminance_Base_Mana_Use","ID_CharacterInfo_Luminance_Base_Mana_Gain","ID_CharacterInfo_Luminance_Base_Healing","ID_CharacterInfo_Luminance_Base_Skilled_Craft","ID_CharacterInfo_Luminance_Spec_Skilled_Spec","ID_CharacterInfo_Luminance_Base_All_Skills"];
// [property id, token, token has a count slot]
const GEM_TOKENS: Array<[number, string, boolean]> = [[218,"ID_CharacterInfo_Augmentation_Attribute_Strength",true],[219,"ID_CharacterInfo_Augmentation_Attribute_Endurance",true],[220,"ID_CharacterInfo_Augmentation_Attribute_Coordination",true],[221,"ID_CharacterInfo_Augmentation_Attribute_Quickness",true],[222,"ID_CharacterInfo_Augmentation_Attribute_Focus",true],[223,"ID_CharacterInfo_Augmentation_Attribute_Self",true],[240,"ID_CharacterInfo_Augmentation_Resist_Slash",true],[241,"ID_CharacterInfo_Augmentation_Resist_Pierce",true],[242,"ID_CharacterInfo_Augmentation_Resist_Blunt",true],[243,"ID_CharacterInfo_Augmentation_Resist_Acid",true],[327,"ID_CharacterInfo_Augmentation_Resist_Nether",true],[244,"ID_CharacterInfo_Augmentation_Resist_Fire",true],[245,"ID_CharacterInfo_Augmentation_Resist_Frost",true],[246,"ID_CharacterInfo_Augmentation_Resist_Lightning",true],[224,"ID_CharacterInfo_Augmentation_Spec_Salvaging",false],[225,"ID_CharacterInfo_Augmentation_Spec_ItemTinkering",false],[226,"ID_CharacterInfo_Augmentation_Spec_ArmorTinkering",false],[227,"ID_CharacterInfo_Augmentation_Spec_MagicItemTinkering",false],[228,"ID_CharacterInfo_Augmentation_Spec_WeaponTinkering",false],[293,"ID_CharacterInfo_Augmentation_Spec_Gearcraft",false],[229,"ID_CharacterInfo_Augmentation_ExtraPackSlot",false],[230,"ID_CharacterInfo_Augmentation_IncreasedCarryingCapacity",false],[231,"ID_CharacterInfo_Augmentation_LessDeathItemLoss",false],[232,"ID_CharacterInfo_Augmentation_SpellsRemainPastDeath",false],[233,"ID_CharacterInfo_Augmentation_CriticalDefense",false],[234,"ID_CharacterInfo_Augmentation_BonusXP",false],[235,"ID_CharacterInfo_Augmentation_BonusSalvage",false],[236,"ID_CharacterInfo_Augmentation_BonusImbueChance",false],[237,"ID_CharacterInfo_Augmentation_FasterRegen",false],[238,"ID_CharacterInfo_Augmentation_IncreasedSpellDuration",false],[294,"ID_CharacterInfo_Augmentation_Infused_CreatureMagic",false],[295,"ID_CharacterInfo_Augmentation_Infused_ItemMagic",false],[296,"ID_CharacterInfo_Augmentation_Infused_LifeMagic",false],[297,"ID_CharacterInfo_Augmentation_Infused_WarMagic",false],[328,"ID_CharacterInfo_Augmentation_Infused_VoidMagic",false],[300,"ID_CharacterInfo_Augmentation_SkilledMelee",false],[301,"ID_CharacterInfo_Augmentation_SkilledMissile",false],[302,"ID_CharacterInfo_Augmentation_SkilledMagic",false],[309,"ID_CharacterInfo_Augmentation_DamageBonus",false],[310,"ID_CharacterInfo_Augmentation_DamageResist",false],[298,"ID_CharacterInfo_Augmentation_CriticalExpertise",false],[299,"ID_CharacterInfo_Augmentation_CriticalPower",false],[326,"ID_CharacterInfo_Augmentation_JackOfAllTrades",false]];

function tok(name: string, strings: string[]) {
  return { id: acStringHash(name), varNames: [], vars: [], strings, comments: [], unknown: 0 };
}
const short = (t: string) => t.replace('ID_CharacterInfo_', '');
registerStringTable({
  id: 0x23000001, language: 1, unknown: 0,
  entries: [
    tok('ID_CharacterInfo_Luminance_Header', ['Luminance Augmentations:\\n\\n']),
    tok('ID_CharacterInfo_Load_None', ['You are not overburdened at this time.\\n']),
    ...LUM_TOKENS.map((t) => tok(t, [`${short(t)} `, '.\\n\\n'])),
    ...GEM_TOKENS.map(([, t, count]) => tok(t, count ? [`${short(t)} `, ' {time[1]|times}.\\n\\n'] : [`${short(t)}.\\n\\n`])),
  ],
});

const VALUES: Record<number, number> = {"5":0,"218":1,"219":2,"220":3,"221":1,"222":2,"223":3,"224":3,"225":1,"226":2,"227":3,"228":1,"229":3,"230":1,"231":2,"232":3,"233":1,"234":2,"235":3,"236":1,"237":2,"238":3,"240":1,"241":2,"242":3,"243":1,"244":3,"245":1,"246":2,"293":2,"294":1,"295":2,"296":3,"297":1,"298":2,"299":3,"300":3,"301":1,"302":2,"309":3,"310":1,"326":1,"327":2,"328":2,"333":7,"334":6,"335":8,"336":9,"338":3,"339":2,"340":4,"342":5,"343":1,"344":3,"365":9};
const source = (values: Record<number, number>): CharacterInfoSource => ({
  prop: (i) => values[i], attribute: () => 60, innateAttribute: () => 50, strength: 60,
});

// What origin/main's buildCharacterInfoReport returned for VALUES.
const GOLDEN: string[] = [
  "Luminance Augmentations:",
  "Luminance_Base_Damage 5.",
  "Luminance_Spec_Damage 2.",
  "Luminance_Base_Reduction 5.",
  "Luminance_Spec_Reduction 1.",
  "Luminance_Base_Crit_Damage 5.",
  "Luminance_Spec_Crit_Damage 3.",
  "Luminance_Base_Crit_Reduction 5.",
  "Luminance_Spec_Crit_Reduction 4.",
  "Luminance_Base_Surge_Chance 3.",
  "Luminance_Base_Mana_Use 10.",
  "Luminance_Base_Mana_Gain 20.",
  "Luminance_Base_Healing 5.",
  "Luminance_Base_Skilled_Craft 1.",
  "Luminance_Spec_Skilled_Spec 6.",
  "Luminance_Base_All_Skills 9.",
  "Augmentation_Attribute_Strength 1 time.",
  "Augmentation_Attribute_Endurance 2 times.",
  "Augmentation_Attribute_Coordination 3 times.",
  "Augmentation_Attribute_Quickness 1 time.",
  "Augmentation_Attribute_Focus 2 times.",
  "Augmentation_Attribute_Self 3 times.",
  "Augmentation_Resist_Slash 1 time.",
  "Augmentation_Resist_Pierce 2 times.",
  "Augmentation_Resist_Blunt 3 times.",
  "Augmentation_Resist_Acid 1 time.",
  "Augmentation_Resist_Nether 2 times.",
  "Augmentation_Resist_Fire 3 times.",
  "Augmentation_Resist_Frost 1 time.",
  "Augmentation_Resist_Lightning 2 times.",
  "Augmentation_Spec_Salvaging.",
  "Augmentation_Spec_ItemTinkering.",
  "Augmentation_Spec_ArmorTinkering.",
  "Augmentation_Spec_MagicItemTinkering.",
  "Augmentation_Spec_WeaponTinkering.",
  "Augmentation_Spec_Gearcraft.",
  "Augmentation_ExtraPackSlot.",
  "Augmentation_IncreasedCarryingCapacity.",
  "Augmentation_LessDeathItemLoss.",
  "Augmentation_SpellsRemainPastDeath.",
  "Augmentation_CriticalDefense.",
  "Augmentation_BonusXP.",
  "Augmentation_BonusSalvage.",
  "Augmentation_BonusImbueChance.",
  "Augmentation_FasterRegen.",
  "Augmentation_IncreasedSpellDuration.",
  "Augmentation_Infused_CreatureMagic.",
  "Augmentation_Infused_ItemMagic.",
  "Augmentation_Infused_LifeMagic.",
  "Augmentation_Infused_WarMagic.",
  "Augmentation_Infused_VoidMagic.",
  "Augmentation_SkilledMelee.",
  "Augmentation_SkilledMissile.",
  "Augmentation_SkilledMagic.",
  "Augmentation_DamageBonus.",
  "Augmentation_DamageResist.",
  "Augmentation_CriticalExpertise.",
  "Augmentation_CriticalPower.",
  "Augmentation_JackOfAllTrades.",
  "You are not overburdened at this time."
];

describe('report with every augmentation id set', () => {
  it('matches origin/main output line for line, default and with no omit set', () => {
    expect(GOLDEN.length).toBe(1 + LUM_TOKENS.length + GEM_TOKENS.length + 1);
    expect(buildCharacterInfoReport(source(VALUES), 'eor')).toEqual(GOLDEN);
    expect(buildCharacterInfoReport(source(VALUES), 'eor', undefined)).toEqual(GOLDEN);
  });

  it('DreamWeave omit set drops the header and every shown id, and keeps the lines for 293 and 327', () => {
    const lines = buildCharacterInfoReport(source(VALUES), 'eor', AUG_IDS);
    expect(lines).toEqual([
      GOLDEN.find((l) => l.startsWith('Augmentation_Resist_Nether'))!,
      GOLDEN.find((l) => l.startsWith('Augmentation_Spec_Gearcraft'))!,
      'You are not overburdened at this time.',
    ]);
    expect(lines.join('\n')).not.toContain('Luminance Augmentations:');
  });

  it('with only 293 and 327 held, both lines show in the DreamWeave text and neither is in the list', async () => {
    const held = { 293: 1, 327: 2 };
    const lines = buildCharacterInfoReport(source(held), 'eor', AUG_IDS);
    expect(lines.filter((l) => l.startsWith('Augmentation_'))).toEqual(['Augmentation_Resist_Nether 2 times.', 'Augmentation_Spec_Gearcraft.']);
    expect(AUG_IDS.has(293)).toBe(false);
    expect(AUG_IDS.has(327)).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const handle = mountAugList({ doc: win.document, prop: (id) => held[id as 293 | 327], retailLines: () => [], zIndex: '1', width: 262 });
    expect(handle.el.querySelector('[data-aug-id="293"]')).toBeNull();
    expect(handle.el.querySelector('[data-aug-id="327"]')).toBeNull();
  });

  it('characterInfoAugLines words one id exactly as the full report does', () => {
    expect(characterInfoAugLines(source(VALUES), 333)).toEqual(['Luminance_Base_Damage 5.', 'Luminance_Spec_Damage 2.']);
    expect(characterInfoAugLines(source(VALUES), 343)).toEqual(['Luminance_Base_Skilled_Craft 1.']);
  });
});
