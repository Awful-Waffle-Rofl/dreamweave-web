/**
 * DreamWeave fork, auto-play: the engage rule (owner rulings 2026-12-01, range by weapon 2026-12-07).
 *
 * A monster is a target only within the range of the fight style in use AND with a clear line of fire to it:
 *  - melee (and bare hands): 8 m;
 *  - missile: 0.9 x the wielded launcher's max range (ACE GetMaxMissileRange of its appraised MaximumVelocity); while the
 *    launcher is not appraised yet, 0.9 x the range of the server's default velocity (MISSILE_DEFAULT_RANGE_M), never the
 *    melee range, and the appraisal is asked for (agentRangeInput's `askAppraisal`);
 *  - magic: 0.9 x the range of the spell the planner would cast at THAT monster (AgentApi.attackSpellRange: the macro's own
 *    pick, combatPlan casterAttackSpell, the spell examine's Range); with no pick (spell table or monster table not loaded),
 *    0.9 x the SHORTEST of the war / void families' best castable spells (never declare a monster reachable that the
 *    plan may only reach by a refused cast); no ranged spell known: melee's 8 m. The macro's Monster Range (the look
 *    radius and the pool's bound) is the longest of those families (attackSpellRangeM).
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
  /** The straight bolt line to `guid` (null: the client cannot say). `blocker`: what the line hits first (an object's name, 'a wall', 'the floor or ground'), when known. */
  lineOfFire(guid: number): { blockedAt: number | null; blocker?: string } | null;
  /** The creature's PetOwner (0: none). */
  petOwner(guid: number): number;
  now(): number;
  /** The engage range of the style and weapon in use now (metres). */
  rangeM(): number;
  /**
   * The engage range for one monster (a caster's spell is picked per monster); unset: rangeM(). Asked only for a monster between
   * floorM() and rangeM(): inside the floor it is engaged whatever the pick, beyond rangeM() whatever the pick (the pick costs a planner run).
   */
  rangeFor?(guid: number): number;
  /** The shortest range any pick can have (a caster's shortest family); unset: every monster within rangeM() asks rangeFor. */
  floorM?(): number;
}

/** The engage filter: true when `o` is a target. `why(guid)`: what it last refused that monster for (null: it was not refused, or never asked). */
export type EngageFilter = ((o: { guid: number; dist: number }) => boolean) & { why(guid: number): string | null };

export function createEngageFilter(deps: EngageFilterDeps): EngageFilter {
  const cache = new Map<number, { at: number; open: boolean; why: string | null }>();
  const reasons = new Map<number, string | null>();
  const filter = (o: { guid: number; dist: number }): boolean => {
    let range = deps.rangeM();
    if (deps.rangeFor && o.dist <= range) { const floor = deps.floorM?.(); range = floor !== undefined && o.dist <= floor ? floor : deps.rangeFor(o.guid); }
    if (!(o.dist <= range)) { reasons.set(o.guid, `out of range (${o.dist.toFixed(0)} m, reach ${range.toFixed(0)} m)`); return false; }
    const t = deps.now();
    let hit = cache.get(o.guid);
    if (!hit || t - hit.at >= ENGAGE_CACHE_MS || t < hit.at) {
      if (cache.size > 256) for (const [g, e] of cache) if (t - e.at >= ENGAGE_CACHE_MS) cache.delete(g);
      const line = deps.lineOfFire(o.guid);
      const pet = deps.petOwner(o.guid) !== 0;
      const why = pet ? 'another player\'s pet'
        : line === null ? 'no line of fire known'
          : line.blockedAt !== null ? `no line of fire (blocked ${line.blockedAt.toFixed(0)} m along it${line.blocker ? ` by ${line.blocker}` : ''})` : null;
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
 * longest (`mode` 'shortest': the shortest) of those spells' ranges, not of every spell known (a level VII the skill cannot cast does not count). The macro
 * picks the family per monster (combatPlan planCombat); the client does not expose that pick, so this is the reach of the
 * longest-reaching family it could pick. A spell whose power or school skill the host cannot say counts as castable. Null: none known with a range.
 */
export function attackSpellRangeM(spells: Iterable<EngageSpell>, mode: 'longest' | 'shortest' = 'longest'): number | null {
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
  for (const s of bestByFamily.values()) if (best === null || (mode === 'longest' ? s.range! > best : s.range! < best)) best = s.range!;
  return best;
}

export interface EngageRangeInput {
  items: Iterable<EngageItem>;
  /** A launcher's max range (metres) from its appraisal; null when not known. */
  launcherMaxRangeM(guid: number): number | null;
  /** The known spells; a function is called only when a caster's range is wanted (the list costs a pass over the spellbook). */
  spells: Iterable<EngageSpell> | (() => Iterable<EngageSpell>);
}
const spellsOf = (i: EngageRangeInput): Iterable<EngageSpell> => (typeof i.spells === 'function' ? i.spells() : i.spells);

/** The engage range of what is wielded now: a launcher shoots, a caster casts (`caster`: the longest or shortest family), anything else (or nothing) is melee. */
export function currentEngageRangeM(input: EngageRangeInput, caster: 'longest' | 'shortest' = 'longest'): number {
  const wielded = [...input.items].filter((i) => i.where === 'equipped');
  const launcher = wielded.find(isLauncher);
  if (launcher) return engageRange('missile', input.launcherMaxRangeM(launcher.guid));
  if (wielded.some(isCaster)) return engageRange('magic', attackSpellRangeM(spellsOf(input), caster));
  return engageRange('melee', null);
}

/** A caster is wielded and no launcher: the fight style is magic (a spell is picked per monster). */
export function wieldsCaster(items: Iterable<EngageItem>): boolean {
  const wielded = [...items].filter((i) => i.where === 'equipped');
  return !wielded.some(isLauncher) && wielded.some(isCaster);
}

/** The largest engage range the loadout's listed items (`ids`) can produce, each by its own style; at least melee's. */
export function loadoutEngageMaxM(input: EngageRangeInput & { ids: Iterable<number> }): number {
  const byGuid = new Map([...input.items].map((i) => [i.guid >>> 0, i]));
  let best = MELEE_ENGAGE_M;
  for (const id of input.ids) {
    const it = byGuid.get(id >>> 0);
    if (!it) continue;
    const r = isLauncher(it) ? engageRange('missile', input.launcherMaxRangeM(it.guid))
      : isCaster(it) ? engageRange('magic', attackSpellRangeM(spellsOf(input))) : MELEE_ENGAGE_M;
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
    spells: () => a.spells('', 1000),
  };
}

/** What the engage range reads of the agent runtime (main.ts: autoPlayRuntime.agent): its range inputs plus the quiet appraisal. */
export interface EngageAgent {
  inventory(): EngageItem[];
  itemData(guid: number): { maxVelocity?: number } | null;
  spells(filter?: string, max?: number): EngageSpell[];
  /** AgentApi.backgroundAppraise: a quiet look at an item, where the host allows one. */
  backgroundAppraise(guid: number): boolean;
  /** AgentApi.attackSpellRange: the reach of the spell a caster would cast at this monster; null: none picked. */
  attackSpellRange?(guid: number): number | null;
}

/** The spell list (a pass over the whole spellbook with each spell's cast chance) is reused this long (ms): it changes with a level-up, a new spell or a buff. */
export const SPELL_LIST_CACHE_MS = 3000;
/** A caster's per-monster spell pick is reused this long (ms). */
export const SPELL_PICK_CACHE_MS = 1000;
/** At most this many monsters with no pick yet get one (a planner run each) within one PICK_BUCKET_MS; the rest wait for the next bucket, on the shortest family's range. */
export const MAX_PICKS_PER_BUCKET = 3;
/** ...and at most this many expired picks are renewed within one bucket. */
export const MAX_RENEWALS_PER_BUCKET = 1;
export const PICK_BUCKET_MS = 250;

/**
 * The engage range the auto-play controller and filter use (main.ts): of what is wielded now, cached ENGAGE_CACHE_MS
 * (`rangeM`: the macro's Monster Range, a caster's longest family), for one monster (`rangeForM`: a caster's own pick for it,
 * else the shortest family's reach, else rangeM), and the largest the listed loadout items can produce (`loadoutMaxM`, the
 * profile's starting Monster Range). All read the runtime live and ask for the appraisal of an unappraised launcher
 * (backgroundAppraise, so the host's own allowance applies), at most once per APPRAISAL_RETRY_MS per launcher. The spell
 * list is built only when a caster is wielded, and at most every SPELL_LIST_CACHE_MS. No runtime: melee's range.
 */
export function createEngageRange(agent: () => EngageAgent | null, now: () => number): {
  rangeM: () => number; rangeForM: (guid: number) => number; floorM: () => number; loadoutMaxM: (ids: Iterable<number>) => number;
} {
  const asked = new Map<number, number>();
  let spellList: { at: number; list: EngageSpell[] } | null = null;
  const cachedSpells = (a: EngageAgent): EngageSpell[] => {
    const t = now();
    if (!spellList || t - spellList.at >= SPELL_LIST_CACHE_MS || t < spellList.at) spellList = { at: t, list: a.spells('', 1000) };
    return spellList.list;
  };
  const input = (): { i: EngageRangeInput; a: EngageAgent } | null => {
    const a = agent();
    return a ? { a, i: agentRangeInput({ inventory: () => a.inventory(), itemData: (g) => a.itemData(g), spells: () => cachedSpells(a) }, (guid) => { a.backgroundAppraise(guid); }, now, asked) } : null;
  };
  const snap = cachedFor(ENGAGE_CACHE_MS, now, () => {
    const x = input();
    if (!x) return { bound: MELEE_ENGAGE_M, floor: MELEE_ENGAGE_M, caster: false, a: null as EngageAgent | null };
    const caster = wieldsCaster(x.i.items);
    return { bound: currentEngageRangeM(x.i), floor: caster ? currentEngageRangeM(x.i, 'shortest') : currentEngageRangeM(x.i), caster, a: x.a };
  });
  const picks = new Map<number, { at: number; range: number | null }>();
  let pickBucket = -1, newInBucket = 0, renewedInBucket = 0;
  return {
    rangeM: () => snap().bound,
    floorM: () => snap().floor,
    rangeForM: (guid) => {
      const s = snap();
      if (!s.caster || !s.a?.attackSpellRange) return s.bound;
      const t = now();
      let hit = picks.get(guid);
      if (!hit || t - hit.at >= SPELL_PICK_CACHE_MS || t < hit.at) {
        // A crowd's picks would all expire in one tick: a few per bucket, the others keep their old pick (or the floor) until their turn.
        // A monster with no pick yet comes first (MAX_PICKS_PER_BUCKET); an expired pick is renewed MAX_RENEWALS_PER_BUCKET at a time,
        // so renewals never starve the new ones however the monsters are ordered.
        const b = Math.floor(t / PICK_BUCKET_MS);
        if (b !== pickBucket) { pickBucket = b; newInBucket = 0; renewedInBucket = 0; }
        if (hit ? renewedInBucket >= MAX_RENEWALS_PER_BUCKET : newInBucket >= MAX_PICKS_PER_BUCKET) return hit && hit.range !== null ? RANGED_ENGAGE_FRACTION * hit.range : s.floor;
        if (hit) renewedInBucket++; else newInBucket++;
        if (picks.size > 256) picks.clear();
        let r: number | null = null;
        try { r = s.a.attackSpellRange(guid); } catch { r = null; }
        hit = { at: t, range: r };
        picks.set(guid, hit);
      }
      return hit.range !== null ? RANGED_ENGAGE_FRACTION * hit.range : s.floor;
    },
    loadoutMaxM: (ids) => { const x = input(); return x ? loadoutEngageMaxM({ ...x.i, ids }) : MELEE_ENGAGE_M; },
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
