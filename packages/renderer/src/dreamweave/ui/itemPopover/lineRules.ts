/**
 * Line recognisers for the item popover.
 *
 * `buildItemAppraisalText` (ui/examine/ItemAppraisalText.ts) is the only author of the examine wording. This
 * module never re-derives a value: it names each printed line by (retail function name, anchored pattern over
 * the line text) so the model can place it. A line no rule matches is not dropped: the model files it under
 * `notes`, word for word, and the coverage test fails for every fixture line that lands there.
 *
 * Each rule sits on ONE source line on purpose: the coverage test's mutation proof deletes a rule by line.
 */
import type { ItemAppraisalText } from '../../../ui/examine/ItemAppraisalText.js';
import type { ElementKind } from './protections.js';

// --- keys the later PRs join on (spelled exactly as the contract with the requirement and tag helpers) ---------

export type ReqKey =
  | 'wield:1' | 'wield:2' | 'wield:3' | 'wield:4'
  | 'use:level' | 'use:skill' | 'use:spec'
  | 'activate:arcaneLore' | 'activate:rank' | 'activate:heritage' | 'activate:skill' | 'activate:attribute' | 'activate:vital'
  | 'level:restriction';

export type TagKey = 'Biting Strike' | 'Crushing Blow' | 'Resistance Cleaving' | 'Cast on Strike';

/** The tag keyword a printed `Properties:` item carries, when it is one the owner wants a number for. */
export function tagKeyOf(item: string): TagKey | null {
  if (item === 'Biting Strike' || item === 'Crushing Blow' || item === 'Cast on Strike') return item;
  if (item.startsWith('Resistance Cleaving: ')) return 'Resistance Cleaving';
  return null;
}

// --- the four wield-requirement blocks -------------------------------------------------------------------------

/** Property Int ids of the four blocks `showWieldRequirements` prints, in builder order (requirement, skill, difficulty). */
export const WIELD_BLOCK_IDS: ReadonlyArray<readonly [number, number, number]> = [
  [158, 159, 160], [270, 271, 272], [273, 274, 275], [276, 277, 278],
];

/**
 * Which of the four blocks (1..4) the builder printed for these raw Ints, in print order. Mirrors the loop in
 * `showWieldRequirements`: a block needs all three ints, and an unknown requirement type ends the loop.
 */
export function printedWieldBlocks(ints: ReadonlyMap<number, number> | undefined): Array<1 | 2 | 3 | 4> {
  const out: Array<1 | 2 | 3 | 4> = [];
  if (!ints) return out;
  for (let i = 0; i < WIELD_BLOCK_IDS.length; i++) {
    const [r, s, d] = WIELD_BLOCK_IDS[i];
    const req = ints.get(r); const skill = ints.get(s); const diff = ints.get(d);
    if (req === undefined || skill === undefined || diff === undefined) continue;
    if (!((req >= 1 && req <= 12))) break;
    out.push((i + 1) as 1 | 2 | 3 | 4);
  }
  return out;
}

// --- line map ----------------------------------------------------------------------------------------------------

export interface LineInfo {
  index: number;
  /** The line text exactly as the builder produced it. */
  text: string;
  color: 0 | 1 | 2;
  /** Retail function that began this line's content ('' for a blank line or when the map is unavailable). */
  section: string;
  /** Index into `runs` of the run that began this line's content, or -1. */
  runIndex: number;
}

/**
 * Maps every line of `text.lines` to the run that began it. This replays `finishAppraisalText`'s line splitting
 * (a separator breaks one line per character, each `\n` inside a run breaks another). If the replay does not
 * land on the same line count, the sections are blanked so every line falls to `notes` instead of being misplaced.
 */
export function describeLines(text: ItemAppraisalText): { lines: LineInfo[]; runFirstLine: number[] } {
  const owner: Array<{ runIndex: number; section: string }> = [];
  const runFirstLine: number[] = [];
  let cur: { runIndex: number; section: string } | null = null;
  const flush = () => { owner.push(cur ?? { runIndex: -1, section: '' }); cur = null; };
  text.runs.forEach((run, runIndex) => {
    for (let i = 0; i < run.separator.length; i++) flush();
    runFirstLine.push(owner.length);
    run.text.split('\n').forEach((seg, j) => {
      if (j > 0) flush();
      if (seg.length && !cur) cur = { runIndex, section: run.section };
    });
  });
  if (cur || text.runs.length) flush();
  const ok = owner.length === text.lines.length;
  const lines = text.lines.map((l, index): LineInfo => ({
    index, text: l.text, color: l.color,
    section: ok ? owner[index].section : '', runIndex: ok ? owner[index].runIndex : -1,
  }));
  return { lines, runFirstLine: ok ? runFirstLine : runFirstLine.map(() => -1) };
}

// --- rules ---------------------------------------------------------------------------------------------------------

export interface LineRule {
  id: string;
  /** Builder functions (`AppraisalRun.section`) whose lines this rule may name. */
  sections: readonly string[];
  /** Anchored pattern over the trimmed line text. */
  re: RegExp;
}

const r = (id: string, sections: string | string[], re: RegExp): LineRule => ({ id, sections: Array.isArray(sections) ? sections : [sections], re });
const W = 'ShowWeaponAndArmorData';

export const LINE_RULES: readonly LineRule[] = [
  r('value', 'ShowValueInfo', /^Value: (.+)$/),
  r('burden', 'ShowBurdenInfo', /^Burden: (.+)$/),
  r('tinkered', 'ShowTinkeringInfo', /^This item has been tinkered (\d+) times?\.$/),
  r('tinkerer', 'ShowTinkeringInfo', /^Last tinkered by (.+)\.$/),
  r('imbuer', 'ShowTinkeringInfo', /^Imbued by (.+)\.$/),
  r('workmanship', 'ShowTinkeringInfo', /^Workmanship: (.+)$/),
  r('salvaged', 'ShowTinkeringInfo', /^Salvaged from (\d+) items\.$/),
  r('set', 'ShowSet', /^Set: (.+)$/),
  r('ratings', 'ShowRatings', /^Ratings: (.+)\.$/),
  r('vitality', 'ShowRatings', /^This item adds (\d+) Vitality\.$/),
  r('covers', W, /^Covers (.+)$/),
  r('skill', W, /^Skill: (.+)$/),
  r('shieldUnknown', W, /^Shield Level: Unknown$/),
  r('baseShield', W, /^Base Shield Level: (\d+)$/),
  r('effectiveShield', W, /^Effective Shield Level : (\d+) \(with Shield skill\)$/),
  r('damage', W, /^Damage( Bonus)?: (.+?)(?:, ([A-Za-z/ ]+))?$/),
  r('elementalBonus', W, /^Elemental Damage Bonus: (\d+), (.*)\.$/),
  r('damageModifier', W, /^Damage Modifier: (.+?)\.?$/),
  r('speed', W, /^Speed: +(.+?)(?: \((\d+)\))?$/),
  r('range', W, /^Range: +(.+)$/),
  r('attackSkill', W, /^Bonus to Attack Skill: (.+)\.$/),
  r('ammo', W, /^(?:Uses (?:arrows|quarrels|atlatl darts) as ammunition|Used as ammunition by (?:bows|crossbows|atlatls))\.$/),
  r('meleeDefense', 'ShowDefenseModData', /^Bonus to Melee Defense: (.+)\.$/),
  r('missileDefense', 'ShowDefenseModData', /^Bonus to Missile Defense: (.+)\.$/),
  r('magicDefense', 'ShowDefenseModData', /^Bonus to Magic Defense: (.+)\.$/),
  r('armorLevel', 'ShowArmorMods', /^Armor Level: (\d+)$/),
  r('protection', 'ShowArmorMods', /^(?:(?:Slashing|Piercing|Bludgeoning|Cold|Fire|Acid|Electric|Nether): .*|Your armor .+)  \((-?\d+)\)$/),
  r('spellNames', ['ShowShortMagicInfo', 'ShowMagicInfo'], /^Spells: (.*)$/),
  r('properties', 'ShowSpecialProperties', /^Properties: (.+)$/),
  r('cleave', 'ShowSpecialProperties', /^Cleave: (\d+) enemies in front arc\.$/),
  r('uniqueLimit', 'ShowSpecialProperties', /^You can only carry (.+) of these items\.$/),
  r('cooldown', 'ShowSpecialProperties', /^Cooldown (?:When Used|Remaining): (.+)$/),
  r('imbueLocked', 'ShowSpecialProperties', /^This item cannot be further imbued\.$/),
  r('tethered', 'ShowSpecialProperties', /^This item is tethered to the left side\.$/),
  r('use', 'ShowUsage', /^[\s\S]+$/),
  r('levelRestriction', 'ShowLevelLimitInfo', /^Restricted to characters of Levels? (.+)\.$/),
  r('destination', 'ShowLevelLimitInfo', /^Destination: (.+)$/),
  r('wieldRequires', 'ShowWieldRequirements', /^Wield requires (.+)$/),
  r('throneRequires', 'ShowWieldRequirements', /^Use requires (Throne of Destiny)\.$/),
  r('useLevel', 'ShowUsageLimitInfo', /^Use requires level (\d+)\.$/),
  r('useSkill', 'ShowUsageLimitInfo', /^Use requires (.+) of at least (\d+)\.$/),
  r('useSpec', 'ShowUsageLimitInfo', /^Use requires specialized (.+)\.$/),
  r('itemLevel', 'ShowItemLevelInfo', /^Item Level: (\d+) \/ (\d+)$/),
  r('itemXp', 'ShowItemLevelInfo', /^Item XP: (.+) \/ (.+)$/),
  r('cloakProc', 'ShowItemLevelInfo', /^This cloak has a chance to reduce an incoming attack by 200 damage\.$/),
  r('activation', 'ShowActivationRequirements', /^Activation requires (.+)$/),
  r('onlyActivatedBy', 'ShowActivationRequirements', /^This item can only be activated by (.+)\.$/),
  r('manaConversion', 'ShowCasterData', /^Bonus to Mana Conversion: (.+)\.$/),
  r('casterBonus', 'ShowCasterData', /^Damage bonus for (.*) spells:$/),
  r('vsMonsters', 'ShowCasterData', /^vs\. Monsters: (.+)\.$/),
  r('vsPlayers', 'ShowCasterData', /^vs\. Players: (.+)\.$/),
  r('boost', 'ShowBoostValue', /^(?:Restores|Depletes) (\d+) (?:Health|Stamina|Mana) when (?:used|consumed)\.$/),
  r('heal', 'ShowHealKitValues', /^(?:Bonus to Healing Skill: (-?\d+)|Restoration Bonus: (\d+)%)$/),
  r('capacity', 'ShowCapacity', /^(?:Can hold up to .+\.|\d+ of \d+ pages full\.)$/),
  r('lock', 'ShowLockAppraiseInfo', /^.+$/),
  r('manaStone', 'ShowManaStoneInfo', /^(?:Stored Mana|Efficiency|Chance of Destruction): (.+)$/),
  r('usesRemaining', 'ShowRemainingUses', /^(?:Contains (\d+) keys?\.|Number of uses remaining: +(.+))$/),
  r('craftsman', 'ShowCraftsman', /^Created by (.+)\.$/),
  r('notSellable', 'SetAppraiseInfo', /^This item cannot be sold\.$/),
  r('rare', 'ShowRareInfo', /^(?:Rare #(\d+)|This rare item has a timer restriction.*)$/),
  r('spellcraft', 'ShowMagicInfo', /^Spellcraft: (\d+)\.$/),
  r('mana', 'ShowMagicInfo', /^Mana: (\d+) \/ (\d+)\.$/),
  r('manaCost', 'ShowMagicInfo', /^Mana Cost: (.+)$/),
  r('manaCostNote', 'ShowMagicInfo', /^\(Can be reduced by the Mana Conversion skill\)$/),
  r('spellDescriptionsHeader', 'ShowMagicInfo', /^Spell Descriptions:$/),
  r('enchantmentsHeader', 'ShowMagicInfo', /^Enchantments:$/),
  r('spellDescription', 'ShowMagicInfo', /^~ (.*)$/),
  r('expiry', 'ShowDescription', /^This item (?:expires in .*|is in the act of disintegrating\.)$/),
  r('portalNote', 'ShowDescription', /^(?:(?:Player Killers|Lite Player Killers|Non-Player Killers) may not use this portal\.|This portal cannot be (?:recalled nor linked to|summoned)\.)$/),
  r('augmentCost', 'ShowDescription', /^Using this gem will drain .+$/),
  r('description', 'ShowDescription', /^(?!This item (?:expires in |is in the act of )|(?:Player Killers|Lite Player Killers|Non-Player Killers) may not use|This portal cannot be |Using this gem will drain )[\s\S]+$/),
];

export interface RuleHit { rule: LineRule; m: RegExpExecArray }

/** Every rule that names this line (the coverage test requires exactly one). */
export function matchingRules(section: string, text: string, rules: readonly LineRule[] = LINE_RULES): RuleHit[] {
  const t = text.trim();
  const out: RuleHit[] = [];
  for (const rule of rules) {
    if (!rule.sections.includes(section)) continue;
    const m = rule.re.exec(t);
    if (m) out.push({ rule, m });
  }
  return out;
}

// --- element colour from printed type words ----------------------------------------------------------------------------

const WORD_TO_ELEMENT: Readonly<Record<string, ElementKind>> = {
  Slashing: 'slash', Piercing: 'pierce', Bludgeoning: 'bludgeon', Cold: 'cold', Fire: 'fire',
  Acid: 'acid', Electrical: 'electric', Nether: 'nether',
};

/**
 * The element a printed damage-type phrase names (`damageTypeToString`: words joined by "/"). Several types,
 * Prismatic, an empty phrase or an unknown word all read as null, which the view draws neutral.
 */
export function elementFromTypeWords(words: string | null | undefined): ElementKind | null {
  if (!words) return null;
  const parts = words.split('/').map((w) => w.trim()).filter((w) => w.length);
  if (parts.length !== 1) return null;
  return WORD_TO_ELEMENT[parts[0]] ?? null;
}
