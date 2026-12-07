/**
 * Item hover popover: met / unmet marks for an item's requirement rows.
 *
 * Pure. `data` is the appraisal property maps the client already decodes; `viewer` is a plain snapshot of the
 * player that PR7 fills from PlayerState. The result is keyed by `RequirementKey`; a key ABSENT from the result
 * means "no mark" (the row shows plain). Every rule mirrors ACE (read at origin/master 6297f9c31+):
 *   wield:     Player_Inventory.cs CheckWieldRequirement (:2556-2662), SkillWieldRequirementMet (:2534-2548)
 *   use/activ: WorldObject_Use.cs CheckUseRequirements (:290-406)
 *   level:     Portal.cs:254-262
 *
 * NO-MARK CASES (a mark that could disagree with the server is worse than none). Each one returns no entry:
 *  - Wield type 9 IntStat, 10 BoolStat (Player_Inventory.cs:2629-2644, "unused in PY16"): compare the
 *    player's own PropertyInt / PropertyBool, which the viewer snapshot does not carry. Type 11 CreatureType
 *    (:2645-2652): player CreatureType is not in the snapshot. Type 12 HeritageType (:2653-2659) is marked only
 *    when `viewer.heritageGroup` is present.
 *  - Allegiance rank (Int 110, `activate:rank`): ACE never enforces it. `ItemAllegianceRankLimit` is read only by
 *    MarketAppraisal.cs:323 (display) and cleared by RecipeManager.cs:740; WorldObject_Use.cs CheckUseRequirements
 *    has no rank check. So the row is informational and gets no mark. The key stays in the type for the view model.
 *  - Heritage (Int 188, `activate:heritage`): marked only when `viewer.heritageGroup` is present
 *    (WorldObject_Use.cs:397-409). ACE exempts a Creature object from this check; popovers are for items.
 *  - Retired skill ids: ACE folds them with `ConvertToMoASkill` (WorldObject.cs:1212-1223): retired melee ->
 *    `GetHighestMeleeSkill` (Player_Combat.cs:106-120: Light, then Heavy, then Finesse, each replacing the best
 *    only when strictly higher by Current), retired missile -> Missile Weapons. Both are ported below; the melee
 *    fold needs all three melee skills in the snapshot, otherwise no mark.
 *  - A skill, attribute or vital id absent from the snapshot or outside ACE's tables (attributes 1-6; the only
 *    vitals keyed in Creature.cs:227-229 are MaxHealth 1, MaxStamina 3, MaxMana 5): no mark. ACE would throw or
 *    read a default there.
 *  - Vitae: ACE's vital MaxValue is scaled by vitae (CreatureVital.cs:185-188). The snapshot carries the max
 *    WITHOUT vitae plus `vitae`; with vitae active, a max already below the requirement is certainly unmet, and
 *    otherwise there is no mark (additives are not scaled, so the exact value is not derivable).
 *  - Level restriction (Int 86/87 `level:restriction`): ACE enforces MinLevel / MaxLevel only on portals
 *    (Portal.cs:254-262). Below MinLevel is unmet. Above MaxLevel is no mark, because it only blocks when the
 *    server setting `use_portal_max_level_requirement` is on, which the client cannot see.
 *  - Wield waivers the client cannot see. The ordinary equip path skips EVERY wield kind (level, skill, heritage,
 *    training) when the player is PvP-templated and the item is a marked issued kit item
 *    (Player_Inventory.cs:2018 `PvpTemplateWaivesWieldRequirements`, Player_PvpTemplate.cs:207 `IsPvpTemplated &&
 *    PvpTemplate.IsMarkedIssued(item)`); the mark is not in the appraisal. The caller sets `viewer.wieldWaived` while
 *    the player is templated, and then no `wield:*` unmet is reported (met stays true under a waiver). The facet
 *    restore path also waives the buff-dependent kinds (Player_Inventory.cs:2461-2463, 2515-2527, 2558-2559) and the
 *    Arcane Lore / item skill activation checks (WorldObject_Use.cs:310-329); those are not an ordinary equip or use
 *    and are ignored. The `use_wield_requirements` server switch (Player_Inventory.cs:2463) is not visible either:
 *    with it off every wield unmet would be wrong (known limit, default is on).
 *  - Rows the builder prints without a full set of ids (a wield block needs its type, skill and difficulty ids
 *    all present, as ItemAppraisalText.ts does): no mark.
 */

import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';

export type RequirementKey =
  | 'wield:1' | 'wield:2' | 'wield:3' | 'wield:4'
  | 'use:level' | 'use:skill' | 'use:spec'
  | 'activate:arcaneLore' | 'activate:rank' | 'activate:heritage' | 'activate:skill'
  | 'activate:attribute' | 'activate:vital'
  | 'level:restriction';

export type RequirementStatus = 'met' | 'unmet';

/** ACE SkillAdvancementClass: Inactive 0, Untrained 1, Trained 2, Specialized 3. */
export interface ViewerSkill {
  /** ACE CreatureSkill.Current (buffed, with vitae). */
  readonly current: number;
  /** ACE CreatureSkill.Base. */
  readonly base: number;
  readonly advancementClass: number;
}

export interface ViewerAttribute {
  /** ACE CreatureAttribute.Current (buffed). */
  readonly current: number;
  /** ACE CreatureAttribute.Base. */
  readonly base: number;
}

export interface ViewerVital {
  /** Enchanted maximum WITHOUT the vitae penalty (PlayerState.getVitalMaxNoVitae). */
  readonly max: number;
  /** Unenchanted maximum (PlayerState.getVitalBaseMax). */
  readonly base: number;
}

export interface ViewerSnapshot {
  /** Skill id (ACE Skill enum) -> values. */
  readonly skills: ReadonlyMap<number, ViewerSkill>;
  /** Attribute id 1..6 (Strength, Endurance, Coordination, Quickness, Focus, Self). */
  readonly attributes: ReadonlyMap<number, ViewerAttribute>;
  /** Vital id 1 (Health), 3 (Stamina), 5 (Mana), the ACE MaxHealth / MaxStamina / MaxMana keys. */
  readonly vitals: ReadonlyMap<number, ViewerVital>;
  readonly level: number;
  /** Vitae multiplier, 1 (or absent) when there is no penalty. */
  readonly vitae?: number;
  /** ACE HeritageGroup id; absent when unknown. */
  readonly heritageGroup?: number;
  /** True while the player is PvP-templated: ACE then skips every wield check on equip, so no wield unmet is shown. */
  readonly wieldWaived?: boolean;
}

export type RequirementData = Pick<IdentifyResponseData, 'propertiesInt'>;

export type RequirementStatuses = Partial<Record<RequirementKey, RequirementStatus>>;

const SKILL_ARCANE_LORE = 14;
const SKILL_LIGHT = 45;
const SKILL_HEAVY = 44;
const SKILL_FINESSE = 46;
const SKILL_MISSILE = 47;
/** SkillExtensions.RetiredMelee (Skill.cs:72-80). */
const RETIRED_MELEE = new Set([1, 4, 5, 9, 10, 11, 13]);
/** SkillExtensions.RetiredMissile (Skill.cs:83-89). */
const RETIRED_MISSILE = new Set([2, 3, 8, 12]);

const ADV_TRAINED = 2;
const ADV_SPECIALIZED = 3;

const WIELD_BLOCKS: ReadonlyArray<readonly [RequirementKey, number, number, number]> = [
  ['wield:1', 158, 159, 160],
  ['wield:2', 270, 271, 272],
  ['wield:3', 273, 274, 275],
  ['wield:4', 276, 277, 278],
];

type Tri = boolean | undefined;

const status = (ok: Tri): RequirementStatus | undefined => (ok === undefined ? undefined : ok ? 'met' : 'unmet');

/** ACE `ConvertToMoASkill` for a Player; undefined when the melee fold cannot be decided. */
function foldSkillId(id: number, viewer: ViewerSnapshot): number | undefined {
  if (RETIRED_MISSILE.has(id)) return SKILL_MISSILE;
  if (!RETIRED_MELEE.has(id)) return id;
  const light = viewer.skills.get(SKILL_LIGHT);
  const heavy = viewer.skills.get(SKILL_HEAVY);
  const finesse = viewer.skills.get(SKILL_FINESSE);
  if (!light || !heavy || !finesse) return undefined;
  let best = SKILL_LIGHT;
  let bestCur = light.current;
  if (heavy.current > bestCur) { best = SKILL_HEAVY; bestCur = heavy.current; }
  if (finesse.current > bestCur) best = SKILL_FINESSE;
  return best;
}

function skillOf(id: number, viewer: ViewerSnapshot): ViewerSkill | undefined {
  const folded = foldSkillId(id, viewer);
  return folded === undefined ? undefined : viewer.skills.get(folded);
}

/** Vital maximum >= difficulty, honouring vitae (see the file header). */
function vitalMaxAtLeast(v: ViewerVital, difficulty: number, vitae: number | undefined): Tri {
  if (vitae === undefined || vitae === 1) return v.max >= difficulty;
  return v.max < difficulty ? false : undefined;
}

function wieldStatus(type: number, id: number, diff: number, viewer: ViewerSnapshot): Tri {
  switch (type) {
    case 1: { const s = skillOf(id, viewer); return s && s.current >= diff; }
    case 2: { const s = skillOf(id, viewer); return s && s.base >= diff; }
    case 3: { const a = viewer.attributes.get(id); return a && a.current >= diff; }
    case 4: { const a = viewer.attributes.get(id); return a && a.base >= diff; }
    case 5: { const v = viewer.vitals.get(id); return v ? vitalMaxAtLeast(v, diff, viewer.vitae) : undefined; }
    case 6: { const v = viewer.vitals.get(id); return v && v.base >= diff; }
    case 7: return viewer.level >= diff;
    case 8: { const s = skillOf(id, viewer); return s && s.advancementClass >= diff; }
    case 12: return viewer.heritageGroup === undefined ? undefined : viewer.heritageGroup === diff;
    default: return undefined; // 9, 10, 11 and anything unknown: no mark
  }
}

/** Fold several checks into one mark: any certain failure is unmet; all certain passes are met; else no mark. */
function all(...checks: Tri[]): Tri {
  if (checks.some(c => c === false)) return false;
  if (checks.some(c => c === undefined)) return undefined;
  return true;
}

export function requirementStatuses(data: RequirementData, viewer: ViewerSnapshot): RequirementStatuses {
  const out: RequirementStatuses = {};
  const put = (key: RequirementKey, ok: Tri): void => {
    const s = status(ok);
    if (s) out[key] = s;
  };
  const pInt = (id: number): number | undefined => data.propertiesInt?.get(id);

  // Wield (Player_Inventory.cs:2556-2662); a block is read only when type, skill and difficulty are all present.
  for (const [key, rId, sId, dId] of WIELD_BLOCKS) {
    const type = pInt(rId);
    const id = pInt(sId);
    const diff = pInt(dId);
    if (type === undefined || id === undefined || diff === undefined) continue;
    const ok = wieldStatus(type, id, diff, viewer);
    if (ok === false && viewer.wieldWaived) continue;
    put(key, ok);
  }

  // Use requirements (WorldObject_Use.cs:331-378).
  const useLevel = pInt(369);
  if (useLevel !== undefined) put('use:level', viewer.level >= useLevel);

  const skillLevel = pInt(367);
  const useSkill = pInt(366);
  if (useSkill !== undefined) {
    const s = skillOf(useSkill, viewer);
    put('use:skill', s && all(
      s.advancementClass >= ADV_TRAINED,
      skillLevel === undefined ? true : s.current >= skillLevel));
  }
  const useSpec = pInt(368);
  if (useSpec !== undefined) {
    const s = skillOf(useSpec, viewer);
    put('use:spec', s && all(
      s.advancementClass >= ADV_SPECIALIZED,
      skillLevel === undefined ? true : s.current >= skillLevel));
  }

  // Activation (WorldObject_Use.cs:313-396).
  const arcane = pInt(109);
  if (arcane !== undefined) {
    const s = viewer.skills.get(SKILL_ARCANE_LORE);
    put('activate:arcaneLore', s && s.current >= arcane);
  }
  // 'activate:rank' (Int 110): never enforced by ACE, no mark (see header).
  const heritage = pInt(188);
  if (heritage !== undefined && heritage !== 0 && viewer.heritageGroup !== undefined) {
    put('activate:heritage', viewer.heritageGroup === heritage);
  }
  const itemSkill = pInt(176);
  const itemSkillLevel = pInt(115);
  if (itemSkill !== undefined && itemSkillLevel !== undefined) {
    const s = skillOf(itemSkill, viewer);
    put('activate:skill', s && s.current >= itemSkillLevel);
  }
  const attr = pInt(257);
  const attrLevel = pInt(258);
  if (attr !== undefined && attrLevel !== undefined) {
    const a = viewer.attributes.get(attr);
    put('activate:attribute', a && a.current >= attrLevel);
  }
  const vital = pInt(259);
  const vitalLevel = pInt(260);
  if (vital !== undefined && vitalLevel !== undefined) {
    const v = viewer.vitals.get(vital);
    put('activate:vital', v ? vitalMaxAtLeast(v, vitalLevel, viewer.vitae) : undefined);
  }

  // Level restriction (Portal.cs:254-262): see the header for the MaxLevel case.
  const min = pInt(86);
  const max = pInt(87);
  if ((min !== undefined && min >= 1) || (max !== undefined && max >= 1)) {
    if (min !== undefined && min >= 1 && viewer.level < min) out['level:restriction'] = 'unmet';
    else if (max !== undefined && max >= 1 && viewer.level > max) { /* setting-dependent: no mark */ }
    else out['level:restriction'] = 'met';
  }
  return out;
}
