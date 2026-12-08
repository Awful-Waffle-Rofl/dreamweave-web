/**
 * DreamWeave fork, auto-play: the engage rule (owner rulings 2026-12-01, range by weapon 2026-12-07).
 *
 * A monster is a target only within the range of the fight style in use AND with a clear line of fire to it:
 *  - melee (and bare hands): 8 m;
 *  - missile: 0.9 x the wielded launcher's max range (ACE GetMaxMissileRange of its appraised MaximumVelocity); while the
 *    launcher is not appraised yet, 0.9 x the range of the server's default velocity (MISSILE_DEFAULT_RANGE_M), never the
 *    melee range, and the appraisal is asked for (agentRangeInput's `askAppraisal`);
 *  - magic: 0.9 x the range of the war / void attack spell the character can cast (the spell examine's Range,
 *    AgentSpell.range; attackSpellRangeM), the longest of the families' best castable spells because the client cannot
 *    know which element the planner picks per monster; no ranged spell known: melee's 8 m.
 * Line of fire is the client's bolt path (ServerObjectManager.lineOfFire: walls, dungeon cells, outdoor statics and
 * terrain; creatures left out). An unknown line (null) is NOT engageable, and neither is anything with a pet owner.
 * The filter is the routine engine's targetFilter, so a refused monster is neither fought nor walked toward. It remembers
 * why it last refused each monster (`why`), for the status line (RoutineEngine.skipped).
 */
import { DEFAULT_MAX_VELOCITY, getMaxMissileRange } from '@ac/shared';

export const MELEE_ENGAGE_M = 8;
export const RANGED_ENGAGE_FRACTION = 0.9;
/**
 * A missile launcher's range before its appraisal has answered: the range of the server's own default velocity for a
 * missing one (ACE and this client's attacks assume DEFAULT_MAX_VELOCITY too, AgentApi.missileShotAt), so an unappraised
 * bow shoots at about what the server will allow rather than at melee range.
 */
export const MISSILE_DEFAULT_RANGE_M = getMaxMissileRange(DEFAULT_MAX_VELOCITY);
/** VirindiTank's SpellDiffExcessThreshold-Hunt default (shared vtankOptions): the planner casts only spells whose difficulty plus this is within the skill. */
export const SPELL_DIFF_EXCESS_HUNT = 25;
/** How long before a launcher's appraisal is asked for again while it has not answered (ms). */
export const APPRAISAL_RETRY_MS = 5000;
/** How long one guid's line-of-fire and pet-owner answer is reused. */
export const ENGAGE_CACHE_MS = 250;

export type FightStyle = 'melee' | 'missile' | 'magic';

export function engageRange(style: FightStyle, weaponMaxRangeM: number | null): number {
  if (style === 'melee') return MELEE_ENGAGE_M;
  if (weaponMaxRangeM === null || !Number.isFinite(weaponMaxRangeM) || weaponMaxRangeM <= 0) {
    return style === 'missile' ? RANGED_ENGAGE_FRACTION * MISSILE_DEFAULT_RANGE_M : MELEE_ENGAGE_M;
  }
  return RANGED_ENGAGE_FRACTION * weaponMaxRangeM;
}

export interface EngageFilterDeps {
  /** The straight bolt line to `guid` (null: the client cannot say). */
  lineOfFire(guid: number): { blockedAt: number | null } | null;
  /** The creature's PetOwner (0: none). */
  petOwner(guid: number): number;
  now(): number;
  /** The engage range of the style and weapon in use now (metres). */
  rangeM(): number;
}

/** The engage filter: true when `o` is a target. `why(guid)`: what it last refused that monster for (null: it was not refused, or never asked). */
export type EngageFilter = ((o: { guid: number; dist: number }) => boolean) & { why(guid: number): string | null };

export function createEngageFilter(deps: EngageFilterDeps): EngageFilter {
  const cache = new Map<number, { at: number; open: boolean; why: string | null }>();
  const reasons = new Map<number, string | null>();
  const filter = (o: { guid: number; dist: number }): boolean => {
    const range = deps.rangeM();
    if (!(o.dist <= range)) { reasons.set(o.guid, `out of range (${o.dist.toFixed(0)} m, reach ${range.toFixed(0)} m)`); return false; }
    const t = deps.now();
    let hit = cache.get(o.guid);
    if (!hit || t - hit.at >= ENGAGE_CACHE_MS || t < hit.at) {
      if (cache.size > 256) for (const [g, e] of cache) if (t - e.at >= ENGAGE_CACHE_MS) cache.delete(g);
      const line = deps.lineOfFire(o.guid);
      const pet = deps.petOwner(o.guid) !== 0;
      const why = pet ? 'another player\'s pet'
        : line === null ? 'no line of fire known'
          : line.blockedAt !== null ? `no line of fire (blocked ${line.blockedAt.toFixed(0)} m along it)` : null;
      hit = { at: t, open: why === null, why };
      cache.set(o.guid, hit);
    }
    reasons.set(o.guid, hit.why);
    if (reasons.size > 512) reasons.clear();
    return hit.open;
  };
  return Object.assign(filter, { why: (guid: number): string | null => reasons.get(guid) ?? null });
}

/** What the range helpers read of a carried or wielded object (AgentItem fields). */
export interface EngageItem { guid: number; itemType?: number; where?: string; slot?: string }
/** What they read of a known spell (AgentSpell fields). */
export interface EngageSpell { name?: string; school: string; category?: number; power?: number; schoolSkill?: number; projectile?: boolean; self?: boolean; range?: number }

const IT_MISSILE = 0x100, IT_CASTER = 0x8000;
const isLauncher = (i: EngageItem): boolean => ((i.itemType ?? 0) & IT_MISSILE) !== 0 && !/ammo/i.test(i.slot ?? '');
const isCaster = (i: EngageItem): boolean => ((i.itemType ?? 0) & IT_CASTER) !== 0;

/**
 * The war / void attack spells' reach: the planner (combatPlan bestSpell) casts, per family (the spell table's category:
 * one element's bolt, arc, streak ...), the highest-difficulty spell the character's skill allows, so the reach is the
 * longest of those spells' ranges, not of every spell known (a level VII the skill cannot cast does not count). The macro
 * picks the family per monster (combatPlan planCombat); the client does not expose that pick, so this is the reach of the
 * longest-reaching family it could pick. A spell whose power or school skill the host cannot say counts as castable. Null: none known with a range.
 */
export function attackSpellRangeM(spells: Iterable<EngageSpell>): number | null {
  const bestByFamily = new Map<string, EngageSpell>();
  for (const s of spells) {
    if (!s.projectile || s.self || !/^(war|void)/i.test(s.school)) continue;
    if (s.range === undefined || !(s.range > 0)) continue;
    // The planner's rule (combatPlan bestSpell): difficulty + SpellDiffExcessThreshold-Hunt within the buffed school skill.
    if (s.power !== undefined && s.schoolSkill !== undefined && s.power + SPELL_DIFF_EXCESS_HUNT > s.schoolSkill) continue;
    const key = s.category === undefined ? `${s.school}:${s.name ?? ''}` : `${s.school}:${s.category}`;
    const had = bestByFamily.get(key);
    if (!had || (s.power ?? 0) > (had.power ?? 0)) bestByFamily.set(key, s);
  }
  let best: number | null = null;
  for (const s of bestByFamily.values()) if (best === null || s.range! > best) best = s.range!;
  return best;
}

export interface EngageRangeInput {
  items: Iterable<EngageItem>;
  /** A launcher's max range (metres) from its appraisal; null when not known. */
  launcherMaxRangeM(guid: number): number | null;
  spells: Iterable<EngageSpell>;
}

/** The engage range of what is wielded now: a launcher shoots, a caster casts, anything else (or nothing) is melee. */
export function currentEngageRangeM(input: EngageRangeInput): number {
  const wielded = [...input.items].filter((i) => i.where === 'equipped');
  const launcher = wielded.find(isLauncher);
  if (launcher) return engageRange('missile', input.launcherMaxRangeM(launcher.guid));
  if (wielded.some(isCaster)) return engageRange('magic', attackSpellRangeM(input.spells));
  return engageRange('melee', null);
}

/** The largest engage range the loadout's listed items (`ids`) can produce, each by its own style; at least melee's. */
export function loadoutEngageMaxM(input: EngageRangeInput & { ids: Iterable<number> }): number {
  const byGuid = new Map([...input.items].map((i) => [i.guid >>> 0, i]));
  let best = MELEE_ENGAGE_M;
  for (const id of input.ids) {
    const it = byGuid.get(id >>> 0);
    if (!it) continue;
    const r = isLauncher(it) ? engageRange('missile', input.launcherMaxRangeM(it.guid))
      : isCaster(it) ? engageRange('magic', attackSpellRangeM(input.spells)) : MELEE_ENGAGE_M;
    if (r > best) best = r;
  }
  return best;
}

/**
 * The range inputs as the agent API reads them (main.ts): carried and wielded items; a launcher's max range from its
 * appraised MaximumVelocity (AgentHost.appraisalData maxVelocity, ACE GetMaxMissileRange), null while not appraised;
 * the known spells with their examine Range (AgentSpell.range).
 *
 * `askAppraisal(guid)`: asked (quietly, at most once per APPRAISAL_RETRY_MS per launcher, by `asked`, which the caller keeps
 * between calls) for a launcher whose range is asked for while it has no appraisal, so the range follows the weapon after a
 * swap and a lost answer is asked again.
 */
export function agentRangeInput(a: {
  inventory(): EngageItem[];
  itemData(guid: number): { maxVelocity?: number } | null;
  spells(filter?: string, max?: number): EngageSpell[];
}, askAppraisal?: (guid: number) => void, now: () => number = () => Date.now(), asked: Map<number, number> = new Map()): EngageRangeInput {
  return {
    items: a.inventory(),
    launcherMaxRangeM: (guid) => {
      const v = a.itemData(guid)?.maxVelocity;
      if (v !== undefined) return getMaxMissileRange(v);
      if (askAppraisal) {
        const t = now();
        const last = asked.get(guid >>> 0);
        if (last === undefined || t - last >= APPRAISAL_RETRY_MS || t < last) { asked.set(guid >>> 0, t); try { askAppraisal(guid); } catch { /* a refused look is asked again later */ } }
      }
      return null;
    },
    spells: a.spells('', 1000),
  };
}

/** What the engage range reads of the agent runtime (main.ts: autoPlayRuntime.agent): its range inputs plus the quiet appraisal. */
export interface EngageAgent {
  inventory(): EngageItem[];
  itemData(guid: number): { maxVelocity?: number } | null;
  spells(filter?: string, max?: number): EngageSpell[];
  /** AgentApi.backgroundAppraise: a quiet look at an item, where the host allows one. */
  backgroundAppraise(guid: number): boolean;
}

/**
 * The engage range the auto-play controller and filter use (main.ts): of what is wielded now, cached ENGAGE_CACHE_MS
 * (`rangeM`), and the largest the listed loadout items can produce (`loadoutMaxM`, the profile's starting Monster Range).
 * Both read the runtime live and ask for the appraisal of an unappraised launcher (backgroundAppraise, so the host's own
 * allowance applies), at most once per APPRAISAL_RETRY_MS per launcher. No runtime: melee's range.
 */
export function createEngageRange(agent: () => EngageAgent | null, now: () => number): { rangeM: () => number; loadoutMaxM: (ids: Iterable<number>) => number } {
  const asked = new Map<number, number>();
  const input = (): EngageRangeInput | null => {
    const a = agent();
    return a ? agentRangeInput(a, (guid) => { a.backgroundAppraise(guid); }, now, asked) : null;
  };
  return {
    rangeM: cachedFor(ENGAGE_CACHE_MS, now, () => { const i = input(); return i ? currentEngageRangeM(i) : MELEE_ENGAGE_M; }),
    loadoutMaxM: (ids) => { const i = input(); return i ? loadoutEngageMaxM({ ...i, ids }) : MELEE_ENGAGE_M; },
  };
}

/** `fn`'s answer, reused for `ms` (the range of the style in use is asked once per monster per step). */
export function cachedFor<T>(ms: number, now: () => number, fn: () => T): () => T {
  let at = -Infinity;
  let value: T;
  return () => {
    const t = now();
    if (t - at >= ms || t < at) { value = fn(); at = t; }
    return value;
  };
}
