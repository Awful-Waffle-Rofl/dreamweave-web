/**
 * DreamWeave fork, auto-play MVP task 3B: Auto Fight (dreamweave/autoplay/).
 *
 * - buildAutoProfile: VirindiTank's [Default] macro profile in memory, buffs and looting off, Monster Range the
 *   largest engage range the loadout can produce, navigation only with a patrol route.
 * - engageRange / createEngageFilter (owner rulings 2026-12-01, 2026-12-07): melee 8 m, otherwise 0.9 x the max range of the
 *   weapon or war/void spell in use (an unappraised launcher: 0.9 x the server's default velocity range; no spell: 8); a target needs an open line of fire (unknown is not open)
 *   and no pet owner. The filter is the engine's targetFilter, so the real macro never fights or walks toward
 *   anything it refuses.
 * - isPlayerTakeover: which movement sources are the player's own (every listed source classified).
 * - AutoPlayController: the races during the loadout gather, the Thread refusal (fail closed while unknown), the
 *   stop reasons and their one chat line, and the engine's warnings said once a run.
 *
 * Every engine test drives the real AgentApi and RoutineEngine on the FakeHost (tests/_harness/agentFake.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PropertyFloat, PropertyInt, SkillId } from '../packages/shared/src/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { NAV_IDLE_MS } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { generateLoadout, type LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { MOVEMENT_EVENT_SOURCES, type MovementEventSource } from '../packages/renderer/src/scene/CameraController.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import type { Route } from '../packages/shared/src/routines/index.ts';
import {
  MELEE_ENGAGE_M, MISSILE_DEFAULT_RANGE_M, RANGED_ENGAGE_FRACTION, agentRangeInput, attackSpellRangeM, createEngageFilter, currentEngageRangeM, engageRange, loadoutEngageMaxM,
} from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AUTO_PROFILE_NAME, buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { ALLEGIANCE_AVATAR_FIGHTER_WCID, isAutomationTarget } from '../packages/renderer/src/dreamweave/combat/friendlyFighter.ts';
import { isPlayerTakeover } from '../packages/renderer/src/dreamweave/autoplay/takeover.ts';
import { AUTO_COPY, AUTO_STATUS, engineReportCopy } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { AutoPlayController, PORTAL_LINE_WAIT_MS, type AutoPlayAssist, type AutoPlayDeps, type PatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import {
  BUFF_ASSIST, BUFF_ASSIST_WAND, LOOT_ASSIST, buffAssistSettings, lootAssistSettings, type BuffAssistStatus, type DisplacedGear, type LootAssistStatus,
} from '../packages/renderer/src/agent/macro/assist.ts';
import type { AutoGear } from '../packages/renderer/src/dreamweave/autoplay/weaponPick.ts';
import type { LootRule } from '../packages/shared/src/routines/index.ts';
import { AUTO_PLAY_ZONE_UPDATE, ThreadZoneFeed } from '../packages/renderer/src/dreamweave/autoplay/threadZone.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const BOW = 0x50000302;
const ARROWS = 0x50000303;
const WAND = 0x50000304;
const HEAVY = 44, MISSILE = 47, WAR = 34;
/** A bow whose appraised MaximumVelocity gives exactly 60 m (getMaxMissileRange: v^2 x 0.10204). */
const BOW_V = Math.sqrt(588);

const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
/** The macro plans nothing without the era's spell table (vtMacro decide: no families, no fight): a minimal one. */
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};
const withSpellTable = (host: FakeHost): void => { (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE; };

describe('engageRange (owner rulings 2026-12-01 and 2026-12-07)', () => {
  it('melee 8 m; missile and magic 0.9 x the max range; an unknown launcher range is the server default velocity\'s, an unknown spell range melee\'s', () => {
    expect(MELEE_ENGAGE_M).toBe(8);
    expect(RANGED_ENGAGE_FRACTION).toBe(0.9);
    expect(engageRange('melee', null)).toBe(8);
    expect(engageRange('melee', 60)).toBe(8);
    expect(engageRange('missile', 60)).toBeCloseTo(54, 9);
    expect(engageRange('magic', 50)).toBeCloseTo(45, 9);
    // 20 m/s (DEFAULT_MAX_VELOCITY) is a 40.8 m reach: an unappraised bow shoots at 0.9 x that, never at melee range.
    expect(MISSILE_DEFAULT_RANGE_M).toBeCloseTo(getMaxMissileRange(20), 9);
    expect(MISSILE_DEFAULT_RANGE_M).toBeCloseTo(40.8163, 3);
    expect(engageRange('missile', null)).toBeCloseTo(0.9 * MISSILE_DEFAULT_RANGE_M, 9);
    expect(engageRange('missile', 0)).toBeCloseTo(0.9 * MISSILE_DEFAULT_RANGE_M, 9);
    expect(engageRange('magic', null)).toBe(8);
  });

  it('the style in use comes from what is wielded: a launcher shoots, a caster casts, anything else is melee', () => {
    expect(getMaxMissileRange(BOW_V)).toBeCloseTo(60, 9);
    const spells = [
      { name: 'Flame Bolt I', school: 'War', projectile: true, range: 50 },
      { name: 'Frost Bolt I', school: 'War', projectile: true, range: 40 },
      { name: 'Heal Other I', school: 'Life', range: 70 },
      { name: 'Nether Bolt I', school: 'Void', projectile: true, self: true, range: 90 },
    ];
    expect(attackSpellRangeM(spells)).toBe(50);
    expect(attackSpellRangeM([{ school: 'Life', range: 30 }])).toBeNull();
    const launcher = (g: number) => (g === BOW ? 60 : null);
    const bowWielded = [{ guid: BOW, itemType: 0x100, where: 'equipped', slot: 'MissileWeapon' }, { guid: ARROWS, itemType: 0x100, where: 'equipped', slot: 'MissileAmmo' }];
    expect(currentEngageRangeM({ items: bowWielded, launcherMaxRangeM: launcher, spells })).toBeCloseTo(54, 9);
    // Ammunition alone in its slot is no launcher.
    expect(currentEngageRangeM({ items: [bowWielded[1]], launcherMaxRangeM: launcher, spells })).toBe(8);
    expect(currentEngageRangeM({ items: [{ guid: WAND, itemType: 0x8000, where: 'equipped' }], launcherMaxRangeM: launcher, spells })).toBeCloseTo(45, 9);
    expect(currentEngageRangeM({ items: [{ guid: SWORD, itemType: 0x1, where: 'equipped' }], launcherMaxRangeM: launcher, spells })).toBe(8);
    // A bow in the pack is not in use.
    expect(currentEngageRangeM({ items: [{ guid: BOW, itemType: 0x100, where: 'main pack' }], launcherMaxRangeM: launcher, spells })).toBe(8);
    // A launcher whose range is unknown (not appraised yet): the server's default velocity's range, not melee's.
    expect(currentEngageRangeM({ items: bowWielded, launcherMaxRangeM: () => null, spells })).toBeCloseTo(0.9 * MISSILE_DEFAULT_RANGE_M, 9);
  });

  it('the largest range the loadout can produce: each listed weapon by its own style', () => {
    const items = [
      { guid: SWORD, itemType: 0x1, where: 'main pack' }, { guid: BOW, itemType: 0x100, where: 'main pack' }, { guid: WAND, itemType: 0x8000, where: 'main pack' },
    ];
    const spells = [{ name: 'Flame Bolt I', school: 'War', projectile: true, range: 50 }];
    const launcher = (g: number) => (g === BOW ? 60 : null);
    expect(loadoutEngageMaxM({ ids: [SWORD], items, launcherMaxRangeM: launcher, spells })).toBe(8);
    expect(loadoutEngageMaxM({ ids: [SWORD, BOW], items, launcherMaxRangeM: launcher, spells })).toBeCloseTo(54, 9);
    expect(loadoutEngageMaxM({ ids: [SWORD, WAND], items, launcherMaxRangeM: launcher, spells })).toBeCloseTo(45, 9);
    expect(loadoutEngageMaxM({ ids: [], items, launcherMaxRangeM: launcher, spells })).toBe(8);
  });
});

describe('createEngageFilter', () => {
  it('in range, open line, no pet owner; unknown line is not engageable; answers cached 250 ms per guid', () => {
    let t = 0;
    let calls = 0;
    const lof = new Map<number, { blockedAt: number | null } | null>([[1, { blockedAt: null }], [2, { blockedAt: 3 }], [3, null], [4, { blockedAt: null }]]);
    const f = createEngageFilter({
      lineOfFire: (g) => { calls++; return lof.get(g) ?? null; }, petOwner: (g) => (g === 4 ? 0x5000 : 0), now: () => t, rangeM: () => 10,
    });
    expect(f({ guid: 1, dist: 9.9 })).toBe(true);
    expect(f({ guid: 1, dist: 10.1 })).toBe(false);
    expect(f({ guid: 2, dist: 5 })).toBe(false);
    expect(f({ guid: 3, dist: 5 })).toBe(false);
    expect(f({ guid: 4, dist: 5 })).toBe(false);
    const before = calls;
    lof.set(1, { blockedAt: 2 });
    t = 200;
    expect(f({ guid: 1, dist: 5 })).toBe(true); // cached
    expect(calls).toBe(before);
    t = 260;
    expect(f({ guid: 1, dist: 5 })).toBe(false);
  });
});

describe('buildAutoProfile', () => {
  const loadout = { items: [{ name: 'Yaoji', id: SWORD }], consumables: ['Healing Kit'], unexamined: [] };
  it('off unless asked for: the [Default] macro with buffs and looting off, Monster Range 8 for a melee loadout, no navigation', () => {
    const p = buildAutoProfile(loadout);
    expect(p.name).toBe(AUTO_PROFILE_NAME);
    expect(p.macro).toBe(true);
    expect(p.modules).toEqual({ buffs: false, vitals: true, combat: true, looting: false, navigation: false, inventory: false, service: false });
    expect(p.settings?.EnableBuffing).toBe(false);
    expect(p.settings?.EnableLooting).toBe(false);
    expect(p.settings?.AttackDistance).toBe(8);
    expect(p.settings?.EnableNav).toBe(false);
    // Fletching is auto-play's own (ammoCraftStep): VTank's AutoCraftItems stays off.
    expect(p.settings?.AutoCraftItems).toBe(false);
    expect(p.settings?.DreamWeaveAmmoCraft).toBe(true);
    expect(p.routes).toEqual([]);
    expect(p.navRoute).toBeUndefined();
    expect(p.vtank?.items).toEqual(loadout.items);
    expect(p.vtank?.consumables).toEqual(['Healing Kit']);
    expect(p.vtank?.monsters.length).toBeGreaterThan(0);
  });

  it('Monster Range follows the largest engage range of a loadout with a launcher or a caster', () => {
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: engageRange('missile', 60) }).settings?.AttackDistance).toBeCloseTo(54, 9);
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: engageRange('magic', 50) }).settings?.AttackDistance).toBeCloseTo(45, 9);
    // Never below the melee range.
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: 4 }).settings?.AttackDistance).toBe(8);
  });

  it('with a patrol route: navigation on, the route loaded', () => {
    const route: Route = { name: 'Patrol', mode: 'circular', points: ['42.1N, 33.6E', '42.2N, 33.6E'] };
    const p = buildAutoProfile(loadout, route);
    expect(p.modules.navigation).toBe(true);
    expect(p.settings?.EnableNav).toBe(true);
    expect(p.routes).toEqual([route]);
    expect(p.navRoute).toBe('Patrol');
  });
});

describe('engineReportCopy (the engine reports auto-play says)', () => {
  it('only the combat-idle report maps to a line; the engine\'s other reports (as RoutineEngine words them) are dropped', () => {
    expect(engineReportCopy('Combat: Drudge Skulker is within Monster Range, but the macro has nothing it can attack with (no weapon, attack spell or ammunition it can use), or its Monsters tab row has no attack column (A, R or S) on')).toBe('nothingToAttack');
    expect(engineReportCopy('You died: stopped "DreamWeave Auto"')).toBeNull();
    expect(engineReportCopy('Stopped "DreamWeave Auto": it hit an error (boom). Check the profile in the VirindiTank window, then start it again.')).toBeNull();
    expect(engineReportCopy('No Ust in your inventory: items marked for salvage are kept until you carry one.')).toBeNull();
    expect(engineReportCopy('Navigation: no walk reaches the points of "Patrol" (blocked)')).toBeNull();
  });
});

describe('isPlayerTakeover', () => {
  // Every listed source, classified: a new upstream source fails here until it is.
  const TABLE: Record<MovementEventSource, boolean> = {
    key_down: true, key_up: false, autorun: true, stop_moving: true, mouse_left: true, mouse_turn: false, mouse_look: false,
    agent_key_down: false, agent_key_up: false, mouse_stop_moving: true, ui_stop_moving: true, agent_stop_moving: false,
    synthetic_stop_moving: false, synthetic_key_down: false, synthetic_key_up: false, synthetic_autorun: false,
    mouse_button_down: true, mouse_button_up: false,
  };
  it('covers exactly the listed sources', () => {
    expect(Object.keys(TABLE).sort()).toEqual([...MOVEMENT_EVENT_SOURCES].sort());
  });
  it.each([...MOVEMENT_EVENT_SOURCES])('%s', (s) => {
    expect(isPlayerTakeover(s)).toBe(TABLE[s]);
  });
});

describe('a dispel item with no record (Use Dispel Items) is examined again', () => {
  it('asked for at most once every 30 s, for as long as the vulnerability stays on you', () => {
    let t = 0;
    const asks: number[] = [];
    const levels = [1, 2, 3, 4, 5, 6, 7];
    const vt = new VtMacro({
      spellTableData: () => ({ spells: new Map(levels.map((l) => [l, { power: l }])) }),
      activeSpellsNow: () => [{ name: 'Fire Vulnerability Other VII', category: 5, power: 7 }],
      inventory: () => [{ guid: 0x50000a40, name: 'Dispel Gem', type: 'Gem', where: 'main pack' }],
      itemData: () => null,
      appraise: async () => { asks.push(t); return { ok: true, message: '' }; },
    } as unknown as AgentApi, () => t);
    const dispel = vt as unknown as { dispelStep(fam: unknown, settings: Record<string, boolean>, spells: unknown[], skills: unknown[]): unknown };
    for (; t <= 90_000; t += 100) dispel.dispelStep({ combat: { vuln: { fire: { category: 5, ids: new Set(levels) } } } }, { UseDispelItems: true }, [], []);
    expect(asks).toEqual([0, 30_000, 60_000, 90_000]);
  });
});

describe('Auto Fight on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;
  let owners: Map<number, number>;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let rangeM: () => number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lof = new Map();
    owners = new Map();
    said = [];
    zone = 'outside';
    withSpellTable(host);
    host.lineOfFire = (g) => (lof.has(g) ? lof.get(g)! : { dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(MISSILE, 'Missile Weapons')];
    rangeM = () => currentEngageRangeM({
      items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells(),
    });
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: (g) => owners.get(g) ?? 0, now: () => host.now(), rangeM: () => rangeM() });
  const input = (): LoadoutInput => ({
    items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })),
    skills: api.skillList(),
  });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone, engage: engage(), engageRangeM: () => rangeM(), say: (l) => { said.push(l); },
    ...over,
  });
  const melee = () => {
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  };
  const bow = () => {
    host.inv = [
      { guid: BOW, name: 'Yew Longbow', where: 'equipped', type: 'Missile Weapon', slot: 'MissileWeapon', itemType: 0x100 },
      { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', fits: 'MissileAmmo', stack: 500, itemType: 0x100 },
    ] as never;
    host.appraisalDatas.set(BOW, { int: { 48: MISSILE, 50: 1 }, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: BOW_V });
    host.appraisalDatas.set(ARROWS, { int: { 50: 1, 44: 9, 45: 0x1 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(BOW, ARROWS);
  };
  const monster = (guid: number, y: number, over: Record<string, unknown> = {}) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y, ...over });
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));

  it('heals through VTank recharge below 75% health (kit at 74%, none at 76%)', async () => {
    melee();
    const KIT = 0x50000a30;
    host.inv = [...host.inv, { guid: KIT, name: 'Healing Kit', where: 'main pack', stack: 3 }] as never;
    host.appraisalDatas.set(KIT, {
      int: { [PropertyInt.BoosterEnum]: 2, [PropertyInt.BoostValue]: 100, [PropertyInt.ItemUseable]: 2228232, [PropertyInt.Structure]: 50 },
      float: { [PropertyFloat.HealkitMod]: 1.6 }, string: {}, bool: {}, did: {}, spells: [],
    });
    host.appraised.push(KIT);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), { ...skill(SkillId.Healing, 'Healing'), base: 400, buffed: 400 }];
    host.me.health = { current: 37, max: 50 }; // 74 %
    api.routine.start(buildAutoProfile({ items: [], consumables: ['Healing Kit'], unexamined: [] }));
    await step(3000);
    expect(host.sent.some((x) => x.startsWith(`usewith ${KIT.toString(16)} `) || x === `use ${KIT.toString(16)}`), api.routine.history().join('\n')).toBe(true);
    api.routine.stop();
    host.sent.length = 0;
    host.me.health = { current: 38, max: 50 }; // 76 %
    api.routine.start(buildAutoProfile({ items: [], consumables: ['Healing Kit'], unexamined: [] }));
    await step(3000);
    expect(host.sent.filter((x) => x.startsWith('use'))).toEqual([]);
  });

  describe('a carried item with no record is examined again', () => {
    const KIT = 0x50000a32;
    const RECORD = {
      int: { [PropertyInt.BoosterEnum]: 2, [PropertyInt.BoostValue]: 100, [PropertyInt.ItemUseable]: 2228232, [PropertyInt.Structure]: 50 },
      float: { [PropertyFloat.HealkitMod]: 1.6 }, string: {}, bool: {}, did: {}, spells: [],
    };
    /** A run with a Healing Kit in the pack that has no record yet. `asks`: when each examination of it was sent. */
    const start = () => {
      melee();
      host.inv = [...host.inv, { guid: KIT, name: 'Healing Kit', where: 'main pack', stack: 3 }] as never;
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), { ...skill(SkillId.Healing, 'Healing'), base: 400, buffed: 400 }];
      const asks: number[] = [];
      const appraise = host.appraise;
      host.appraise = (g: number, quiet?: boolean) => { if (g === KIT) asks.push(host.t); appraise(g, quiet); };
      api.routine.start(buildAutoProfile({ items: [], consumables: ['Healing Kit'], unexamined: [] }));
      return asks;
    };
    const kitUsed = () => host.sent.some((x) => x.startsWith(`usewith ${KIT.toString(16)} `) || x === `use ${KIT.toString(16)}`);

    it('a kit whose record goes missing in the middle of a run is asked for again, and used when health is low', async () => {
      host.appraisalDatas.set(KIT, RECORD);
      const asks = start();
      await step(60_000);
      expect(asks).toHaveLength(1);
      // The client no longer holds the record.
      host.appraised = host.appraised.filter((g) => g !== KIT);
      host.me.health = { current: 37, max: 50 }; // 74 %
      await step(5000);
      expect(asks.length, api.routine.history().join('\n')).toBe(2);
      expect(kitUsed(), api.routine.history().join('\n')).toBe(true);
    });

    it('a kit the server never answers for is asked for again, at most once every 30 s', async () => {
      const asks = start();
      await step(300_000);
      expect(asks.length, asks.join(' ')).toBeGreaterThanOrEqual(9);
      expect(asks.length, asks.join(' ')).toBeLessThanOrEqual(11);
      expect(Math.min(...asks.slice(1).map((at, i) => at - asks[i])), asks.join(' ')).toBeGreaterThanOrEqual(30_000);
    });
  });

  describe('health under the mark and no stamina for the kits (a kit costs 1 stamina per 5 restored)', () => {
    const KIT = 0x50000a31, FOE = 0x80001021;
    /** A Healing Kit in the pack, found by auto-play's own gather (ObjectDescriptionFlags.Healer); 60 % health, no stamina. */
    const start = async () => {
      melee();
      host.inv = [...host.inv, { guid: KIT, name: 'Healing Kit', where: 'main pack', stack: 3 }] as never;
      host.appraisalDatas.set(KIT, {
        int: { [PropertyInt.BoosterEnum]: 2, [PropertyInt.BoostValue]: 100, [PropertyInt.ItemUseable]: 2228232, [PropertyInt.Structure]: 100 },
        float: { [PropertyFloat.HealkitMod]: 1.6 }, string: {}, bool: {}, did: {}, spells: [],
      });
      host.appraised.push(KIT);
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), { ...skill(SkillId.Healing, 'Healing'), base: 400, buffed: 400 }];
      host.me.health = { current: 150, max: 250 };
      host.me.stamina = { current: 0, max: 80 };
      monster(FOE, 22);
      const c = controller({ loadout: async () => { const l = input(); return { ...l, items: l.items.map((i) => (i.guid === KIT ? { ...i, flags: 0x10000 } : i)) }; } });
      await c.setFight(true);
      expect(api.routine.loadedProfile?.vtank?.consumables).toEqual(['Healing Kit']);
    };
    const kitUses = () => host.sent.filter((x) => x.startsWith(`usewith ${KIT.toString(16)} `) || x === `use ${KIT.toString(16)}`).length;

    it('attacks and uses no kit for 60 s; once the stamina is back, the kit is used again', async () => {
      await start();
      await step(60_000);
      expect(kitUses(), api.routine.history().join('\n')).toBe(0);
      expect(attacked(FOE), api.routine.history().join('\n')).toBe(true);
      host.me.stamina = { current: 80, max: 80 };
      await step(12_000);
      expect(kitUses(), api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('stamina that comes back during a swing is not waited out: the kit is used at once', async () => {
      await start();
      // 3 s into the swing's 10 s wait.
      await step(3000);
      expect(attacked(FOE)).toBe(true);
      expect(kitUses()).toBe(0);
      host.me.stamina = { current: 80, max: 80 };
      await step(1500);
      expect(kitUses(), api.routine.history().join('\n')).toBeGreaterThan(0);
    });

    it('the swing is waited on: nothing to heal with cuts no wait short, so a target whose line closes is still broken off', async () => {
      await start();
      await step(3000);
      expect(attacked(FOE)).toBe(true);
      expect(host.sent).not.toContain('cancel');
      lof.set(FOE, { dist: 2, blockedAt: 1 });
      await step(3000);
      expect(host.sent, api.routine.history().join('\n')).toContain('cancel');
    });
  });

  it('melee: a monster at 7.5 m with an open line is attacked', async () => {
    melee();
    monster(0x80001001, 27.5);
    // A bow in the pack would make Monster Range 54: the filter's melee 8 m is what holds the line.
    const c = controller({ maxEngageM: () => 54 });
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    expect(api.routine.loadedProfile?.settings?.AttackDistance).toBe(54);
    await step(3000);
    expect(attacked(0x80001001), api.routine.history().join('\n')).toBe(true);
  });

  it('melee: a monster at 8.5 m is not attacked, though within Monster Range', async () => {
    melee();
    monster(0x80001002, 28.5);
    const c = controller({ maxEngageM: () => 54 });
    await c.setFight(true);
    await step(3000);
    expect(attacked(0x80001002)).toBe(false);
  });

  it('the Allegiance Avatar fighting beside the player is never attacked, and the monster behind it is', async () => {
    // As main.ts wires the real host: the server sends the Avatar with the Attackable flag and no pet owner (so it can be healed).
    host.isAttackable = (g) => { const o = host.objs.get(g); return !!o && isAutomationTarget({ ...o, weenieClassId: o.wcid ?? 0 }); };
    melee();
    const AVATAR = 0x80001010, FOE = 0x80001011;
    monster(AVATAR, 23, { name: 'Allegiance Avatar', wcid: ALLEGIANCE_AVATAR_FIGHTER_WCID });
    await controller().setFight(true);
    await step(3000);
    expect(attacked(AVATAR), api.routine.history().join('\n')).toBe(false);
    monster(FOE, 27, { wcid: 7 });
    await step(3000);
    expect(attacked(FOE), api.routine.history().join('\n')).toBe(true);
    expect(attacked(AVATAR), api.routine.history().join('\n')).toBe(false);
  });

  it('isAutomationTarget: isObjectAttackable, minus the fighting Avatar, even for a free-PK player', () => {
    const o = { itemType: 0x10, objectDescFlags: 0x10 };
    expect(ALLEGIANCE_AVATAR_FIGHTER_WCID).toBe(1008504);
    expect(isAutomationTarget({ ...o, weenieClassId: 7 })).toBe(true);
    expect(isAutomationTarget({ ...o, weenieClassId: 0 })).toBe(true);
    expect(isAutomationTarget({ ...o, weenieClassId: 7, petOwner: 0x50000001 })).toBe(false);
    expect(isAutomationTarget({ ...o, weenieClassId: 1008504 })).toBe(false);
    expect(isAutomationTarget({ ...o, weenieClassId: 1008504 }, 0x200000)).toBe(false);
  });

  it('bow (max range 60): a monster at 50 m with an open line is attacked', async () => {
    bow();
    monster(0x80001003, 70);
    // Monster Range past the bow's engage range: the filter's 54 m is what holds the line.
    await controller({ maxEngageM: () => 70 }).setFight(true);
    await step(4000);
    expect(attacked(0x80001003), api.routine.history().join('\n')).toBe(true);
  });

  it('bow (max range 60): a monster at 56 m is not attacked, though within Monster Range', async () => {
    bow();
    monster(0x80001004, 76);
    await controller({ maxEngageM: () => 70 }).setFight(true);
    await step(4000);
    expect(attacked(0x80001004), api.routine.history().join('\n')).toBe(false);
  });

  it('a monster at 6 m behind a wall (blockedAt 3) is never attacked, and the character never walks toward it', async () => {
    melee();
    monster(0x80001005, 26);
    lof.set(0x80001005, { dist: 6, blockedAt: 3 });
    const c = controller();
    await c.setFight(true);
    const at = { x: host.me.x, y: host.me.y };
    await step(5000);
    expect(attacked(0x80001005)).toBe(false);
    expect({ x: host.me.x, y: host.me.y }).toEqual(at);
    expect(host.keys.has('KeyW')).toBe(false);
  });

  it('a monster refused by the filter is not "within Monster Range" either: no false nothing-to-attack-with warning', async () => {
    melee();
    monster(0x8000100a, 26);
    lof.set(0x8000100a, { dist: 6, blockedAt: 3 });
    const c = controller();
    await c.setFight(true);
    await step(NAV_IDLE_MS + 3000);
    c.tick({ teleporting: false });
    expect(said).toEqual([]);
    expect(api.routine.history().some((h) => /nothing it can attack with/.test(h))).toBe(false);
  });

  it('a caster with no attack spell and a monster in range: one nothing-to-attack line, not repeated; no other engine report is said', async () => {
    host.inv = [{ guid: WAND, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(WAND);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(WAR, 'War Magic')];
    host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    monster(0x8000100b, 26);
    const c = controller();
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    for (let t = 0; t < 2 * (NAV_IDLE_MS + 3000); t += 500) { await step(500); c.tick({ teleporting: false }); }
    expect(host.sent.some((x) => x.startsWith('cast ') || x.startsWith('attack ')), host.sent.join(',')).toBe(false);
    expect(said, api.routine.history().join('\n')).toEqual([AUTO_COPY.nothingToAttack]);
  });

  it('an unknown line (lineOfFire null) is not attacked', async () => {
    melee();
    monster(0x80001006, 26);
    lof.set(0x80001006, null);
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x80001006)).toBe(false);
  });

  it('another player\'s pet (pet owner 0x5000) is not attacked', async () => {
    melee();
    monster(0x80001007, 26);
    owners.set(0x80001007, 0x5000);
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x80001007)).toBe(false);
  });

  it('a player is never attacked', async () => {
    melee();
    monster(0x50000999, 26, { objectDescFlags: 0x8 | 0x10, name: 'Some Player' });
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x50000999)).toBe(false);
  });

  it('a target whose line closes mid-fight is dropped within 1 s', async () => {
    melee();
    const g = 0x80001008;
    monster(g, 26);
    const times: number[] = [];
    const attack = host.attack;
    host.attack = (guid, p, h) => { if (guid === g) times.push(host.t); attack(guid, p, h); };
    await controller().setFight(true);
    // The server answers each swing: done, so the macro swings again.
    const fight = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
    await fight(3000);
    expect(times.length, api.routine.history().join('\n')).toBeGreaterThan(1);
    const closed = host.t;
    lof.set(g, { dist: 6, blockedAt: 2 });
    await fight(4000);
    expect(times.filter((t) => t > closed + 1000), `${closed} ${api.routine.history().join('\n')}`).toEqual([]);
  });

  it('a 5 s fight moves only through the agent\'s own inputs, which never count as taking over', async () => {
    melee();
    monster(0x80001009, 27);
    const c = controller();
    const sources: MovementEventSource[] = [];
    const record = (s: MovementEventSource) => { sources.push(s); c.onMovementSource(s); };
    // main.ts's host: key -> simulateKeyDown(code, 'agent') (agent_key_*), stopMovingAction -> agent_stop_moving; press -> synthetic_*.
    const key = host.key;
    host.key = (code, down) => { record(down ? 'agent_key_down' : 'agent_key_up'); key(code, down); };
    (host as unknown as { stopMovingAction: () => void }).stopMovingAction = () => { record('agent_stop_moving'); };
    const press = host.press;
    host.press = (k) => { record('synthetic_key_down'); return press(k); };
    await c.setFight(true);
    await step(5000);
    expect(c.state.fight).toBe(true);
    expect(attacked(0x80001009)).toBe(true);
    c.stop('player');
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((s) => s.startsWith('agent_'))).toBe(true);
    expect(sources.some(isPlayerTakeover)).toBe(false);
    expect(host.pressed).toEqual([]);
  });
});

describe('AutoPlayController', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let runtimeStarts: number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    zone = 'outside';
    runtimeStarts = 0;
    withSpellTable(host);
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const swordInput = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => { runtimeStarts++; }, routine: () => api.routine, loadout: async () => swordInput(), threadState: () => zone,
    engage: () => true, say: (l) => { said.push(l); }, ...over,
  });
  const deferred = () => {
    let resolve!: (v: LoadoutInput) => void;
    const p = new Promise<LoadoutInput>((r) => { resolve = r; });
    return { p, resolve };
  };
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };

  it('starts the runtime, runs the auto profile as the player, the filter installed', async () => {
    const changes: Array<{ fight: boolean; patrol: boolean }> = [];
    const c = controller();
    c.onChange = (s) => { changes.push(s); };
    await c.setFight(true);
    expect(runtimeStarts).toBe(1);
    expect(api.routine.loadedProfile?.name).toBe(AUTO_PROFILE_NAME);
    expect(api.routine.targetFilter).not.toBeNull();
    expect(c.state).toEqual({ fight: true, patrol: false });
    await c.setFight(false);
    expect(api.routine.loadedProfile).toBeNull();
    expect(api.routine.targetFilter).toBeNull();
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(changes).toEqual([{ fight: true, patrol: false }, { fight: false, patrol: false }]);
    // Turned off by the player: no line.
    expect(said).toEqual([]);
  });

  it('setFight(false) before the loadout resolves: the routine is never started', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    await c.setFight(false);
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([]);
  });

  it('a takeover during the gather: never started, one takeover line', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    c.onMovementSource('key_down');
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.takeover]);
  });

  it('a portal during the gather: never started, one teleport line once the arrival is outside', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    c.tick({ teleporting: true });
    c.tick({ teleporting: true });
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([]);
    c.onThreadState('outside');
    expect(said).toEqual([AUTO_COPY.teleport]);
  });

  it('Thread state unknown: refused (fail closed), the runtime not even started', async () => {
    zone = 'unknown';
    const start = vi.spyOn(api.routine, 'start');
    const c = controller();
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(runtimeStarts).toBe(0);
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.zoneUnknown]);
  });

  it('inside a Thread: refused with the Thread line', async () => {
    zone = 'inside';
    const start = vi.spyOn(api.routine, 'start');
    const c = controller();
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('entering a Thread during the gather: never started, one Thread line', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    zone = 'inside';
    c.onThreadState('inside');
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('running, then the server says inside a Thread: stopped, exactly one Thread line', async () => {
    const c = controller();
    await c.setFight(true);
    expect(api.routine.loadedProfile).not.toBeNull();
    zone = 'inside';
    c.onThreadState('inside');
    c.onThreadState('inside');
    expect(api.routine.loadedProfile).toBeNull();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('nothing to fight with (no loadout items): refused with the no-weapon line', async () => {
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: async () => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: [] }) });
    expect(generateLoadout({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: [] }).items).toEqual([]);
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.noWeapon]);
  });

  it('the engine stops on death: off, one died line (the engine\'s own death report is not repeated)', async () => {
    const c = controller();
    await c.setFight(true);
    host.me.dead = true;
    await step(1000);
    c.tick({ teleporting: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.died]);
  });

  it('an engine fault: off, one fault line; a logout: off, no line', async () => {
    const c = controller();
    await c.setFight(true);
    api.routine.stop('boom', 'fault');
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.fault]);
    await c.setFight(true);
    api.routine.loggedOut();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.fault]);
  });

  it('chains the lifecycle listener it found (telemetry keeps its events)', async () => {
    const seen: string[] = [];
    api.routine.onLifecycle = (e) => { seen.push(e.type); };
    const c = controller();
    await c.setFight(true);
    await c.setFight(false);
    expect(seen).toEqual(['start', 'stop']);
  });

  it('a takeover while running: off, one line; turning mouse and agent input never stop it', async () => {
    const c = controller();
    await c.setFight(true);
    c.onMovementSource('mouse_turn');
    c.onMovementSource('agent_key_down');
    c.onMovementSource('key_up');
    expect(c.state.fight).toBe(true);
    c.onMovementSource('autorun');
    c.onMovementSource('key_down');
    expect(c.state.fight).toBe(false);
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual([AUTO_COPY.takeover]);
  });

  it('a portal while running: stopped on the rising edge only', async () => {
    const c = controller();
    c.tick({ teleporting: false });
    await c.setFight(true);
    c.tick({ teleporting: false });
    expect(c.state.fight).toBe(true);
    c.tick({ teleporting: true });
    expect(c.state.fight).toBe(false);
    // The line waits for the arrival's zone (Minor 2): outside, the portal line.
    expect(said).toEqual([]);
    c.onThreadState('unknown');
    expect(said).toEqual([]);
    c.onThreadState('outside');
    c.onThreadState('outside');
    expect(said).toEqual([AUTO_COPY.teleport]);
  });

  // Final review Minor 2: a portal into a Thread says the Thread line, not the portal line (design: one line saying why).
  describe('the portal line waits for the arrival\'s zone', () => {
    let clock: number;
    beforeEach(() => { clock = 1000; });
    const timed = (over: Partial<AutoPlayDeps> = {}) => controller({ now: () => clock, ...over });

    it('portal stop, then the inside update within the wait: only the Thread line', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      expect(c.state.fight).toBe(false);
      expect(said).toEqual([]);
      clock += PORTAL_LINE_WAIT_MS - 1;
      c.tick({ teleporting: true });
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.thread]);
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      expect(said).toEqual([AUTO_COPY.thread]);
    });

    it('the inside update first (a Thread stop), then the portal edge: only the Thread line', async () => {
      const c = timed();
      await c.setFight(true);
      c.onThreadState('inside');
      c.tick({ teleporting: true });
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      c.onThreadState('outside');
      expect(said).toEqual([AUTO_COPY.thread]);
    });

    it('no update within the wait: the portal line at PORTAL_LINE_WAIT_MS; a late inside update says nothing more', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      clock += PORTAL_LINE_WAIT_MS - 1;
      c.tick({ teleporting: false });
      expect(said).toEqual([]);
      clock += 1;
      c.tick({ teleporting: false });
      expect(said).toEqual([AUTO_COPY.teleport]);
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.teleport]);
    });

    it('a turn-on while the line waits says it first, then the zone refusal', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      zone = 'unknown';
      await c.setFight(true);
      expect(said).toEqual([AUTO_COPY.teleport, AUTO_COPY.zoneUnknown]);
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.teleport, AUTO_COPY.zoneUnknown]);
    });

    it('the session ends while the line waits (a logout fade is a portal edge): nothing is said', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      c.sessionEnded();
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      c.onThreadState('outside');
      expect(said).toEqual([]);
    });
  });

  // Final review Important 2: the zone said before a portal is stale until the arrival's update.
  it('every portal edge, on or off, calls teleported; with the real feed a turn-on before the arrival\'s update is refused as unknown', async () => {
    const feedSent: Uint8Array[] = [];
    const feed = new ThreadZoneFeed({ send: (b) => { feedSent.push(b); }, log: () => {} });
    const update = (flags: number) => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setUint32(0, 1, true);
      new DataView(b.buffer).setUint32(4, flags, true);
      return { type: 'message', data: { type: 'direct', opcode: AUTO_PLAY_ZONE_UPDATE, payload: b } };
    };
    let edges = 0;
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ threadState: () => feed.state, teleported: () => { edges++; feed.invalidate(); } });
    feed.onChange = (st) => c.onThreadState(st);
    feed.subscribeOnce();
    feed.onConnectionEvent(update(0));
    expect(feed.state).toBe('outside');
    // Off: the portal still invalidates.
    c.tick({ teleporting: false });
    c.tick({ teleporting: true });
    c.tick({ teleporting: true });
    expect(edges).toBe(1);
    expect(feed.state).toBe('unknown');
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.zoneUnknown]);
    // The arrival's update: outside again, and Fight turns on. The subscription was kept (no second subscribe).
    c.tick({ teleporting: false });
    feed.onConnectionEvent(update(0));
    expect(feed.state).toBe('outside');
    expect(feedSent).toHaveLength(1);
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    // On: the next portal stops it and invalidates again.
    c.tick({ teleporting: true });
    expect(edges).toBe(2);
    expect(feed.state).toBe('unknown');
    expect(c.state.fight).toBe(false);
  });
});

describe('auto-play Loot and Buff: the profile', () => {
  const loadout = { items: [{ name: 'Yaoji', id: SWORD }], consumables: [], unexamined: [] };
  const rules: LootRule[] = [{ label: 'all', action: 'keep', match: {} }];

  it('with both: modules on, the assist settings and the rules given', () => {
    const p = buildAutoProfile(loadout, undefined, { assist: { buff: true, loot: rules }, buffWandId: WAND });
    expect(p.modules.buffs).toBe(true);
    expect(p.modules.looting).toBe(true);
    expect(p.settings).toMatchObject({ ...buffAssistSettings(true, WAND), ...lootAssistSettings(true) });
    expect(p.loot).toEqual(rules);
  });

  it('each switch alone', () => {
    const buff = buildAutoProfile(loadout, undefined, { assist: { buff: true, loot: null } });
    expect([buff.modules.buffs, buff.modules.looting, buff.settings?.EnableBuffing, buff.settings?.EnableLooting]).toEqual([true, false, true, false]);
    expect(buff.settings?.[BUFF_ASSIST_WAND]).toBe(0);
    const loot = buildAutoProfile(loadout, undefined, { assist: { buff: false, loot: rules } });
    expect([loot.modules.buffs, loot.modules.looting, loot.settings?.EnableBuffing, loot.settings?.EnableLooting]).toEqual([false, true, false, true]);
  });

  it('Nav only (combat off): buff on, looting off', () => {
    const p = buildAutoProfile(loadout, undefined, { combat: false, assist: { buff: true, loot: rules } });
    expect([p.modules.buffs, p.modules.looting, p.settings?.EnableBuffing, p.settings?.EnableLooting]).toEqual([true, false, true, false]);
    expect(p.settings?.[LOOT_ASSIST]).toBeUndefined();
    expect(p.loot).toEqual([]);
  });
});

describe('auto-play Loot and Buff: the controller', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let statuses: string[][];
  let zone: 'unknown' | 'outside' | 'inside';
  let t: number;
  let events: string[];
  let displaced: DisplacedGear | null;
  /** The engine's wield of the wand is out: it judges nothing from the hands meanwhile. */
  let wielding: boolean;
  let inHand: number[];
  let buffNow: BuffAssistStatus | null;
  let lootNow: LootAssistStatus | null;

  const OFF_HAND = 0x50000305;
  const WAND2 = 0x50000306;
  const RULES: LootRule[] = [{ label: 'all', action: 'keep', match: {} }];
  const OTHER: LootRule[] = [{ label: 'coin', action: 'keep', match: { name: 'Pyreal' } }];
  const BOTH: AutoPlayAssist = { buff: true, loot: RULES };
  const ROUTE: Route = { name: 'Patrol', mode: 'circular', points: ['42.1N, 33.6E', '42.2N, 33.6E', '42.2N, 33.7E'] };
  const HOLD = { x: 100, y: 200, meters: 40 };

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    statuses = [];
    zone = 'outside';
    t = 0;
    events = [];
    displaced = null;
    wielding = false;
    inHand = [];
    buffNow = null;
    lootNow = null;
    withSpellTable(host);
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(MISSILE, 'Missile Weapons'), skill(WAR, 'War Magic')];
    // The engine's side of the contract, answered by the test.
    // As the engine judges its record (buffRound.ts): what is back in hand drops out of it, and it ends with nothing owed.
    api.routine.displacedGear = () => {
      if (!displaced || wielding) return displaced;
      const owed = (g: number | null): number | null => (g === null || inHand.includes(g) ? null : g);
      const weapon = owed(displaced.weapon), offhand = owed(displaced.offhand);
      if (weapon === null && offhand === null) displaced = null;
      else displaced = { weapon, offhand, caster: displaced.caster };
      return displaced;
    };
    api.routine.buffAssist = () => buffNow;
    api.routine.lootAssist = () => lootNow;
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const swordInput = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const gearItems = (): AutoGear => ({
    items: [
      { guid: SWORD, name: 'Yaoji', where: inHand.includes(SWORD) ? 'equipped' : 'main pack', slot: 'MeleeWeapon', mask: 0x00100000, itemType: 0x1, ints: { 48: HEAVY }, appraised: true },
      { guid: WAND, name: 'Training Wand', where: inHand.includes(WAND) ? 'equipped' : 'main pack', slot: 'Held', mask: 0x01000000, itemType: 0x8000, appraised: true },
      { guid: OFF_HAND, name: 'Buckler', where: inHand.includes(OFF_HAND) ? 'equipped' : 'main pack', slot: 'Shield', mask: 0x00200000, itemType: 0x2, appraised: true },
      { guid: WAND2, name: 'Other Wand', where: inHand.includes(WAND2) ? 'equipped' : 'main pack', slot: 'Held', mask: 0x01000000, itemType: 0x8000, appraised: true },
    ], quickBar: [], recipes: null,
  });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => swordInput(), threadState: () => zone,
    engage: () => true, say: (l) => { said.push(l); }, now: () => t, status: (lines) => { statuses.push(lines); },
    equip: async (guid, slot) => {
      events.push(slot ? `equip ${guid} ${slot}` : `equip ${guid}`);
      inHand = slot ? [...inHand, guid] : [guid];
    },
    unequip: async (guid) => { events.push(`unequip ${guid}`); inHand = inHand.filter((g) => g !== guid); },
    ...over,
  });
  const withGear = (over: Partial<AutoPlayDeps> = {}) => {
    inHand = [SWORD];
    return controller({ gear: async () => { events.push('gear'); return gearItems(); }, gearNow: () => gearItems(), ...over });
  };
  const plan = (hold: PatrolPlan['hold']): PatrolPlan => ({ route: ROUTE, hold });
  const setting = (name: string) => api.routine.setting(name);

  it('setRun without an assist: both off', async () => {
    const c = controller();
    await c.setRun(true, false);
    expect(api.routine.current()?.modules).toMatchObject({ buffs: false, looting: false });
    expect(setting('EnableBuffing')).toBe(false);
    expect(setting('EnableLooting')).toBe(false);
    expect(api.routine.lootReach).toBeNull();
  });

  it('setRun with both: the run has them, the wand is the run\'s own, the rules are the ones given', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true });
    expect(setting(BUFF_ASSIST)).toBe(true);
    expect(setting(BUFF_ASSIST_WAND)).toBe(WAND);
    expect(setting(LOOT_ASSIST)).toBe(true);
    expect(api.routine.current()?.loot).toEqual(RULES);
  });

  it('the three reaches; a Nav-only run and Loot off have none; a stop clears it', async () => {
    const attack = controller();
    await attack.setRun(true, false, undefined, BOTH);
    expect(api.routine.lootReach).toEqual({ kind: 'range', meters: 9.144 });
    attack.stop('player');
    expect(api.routine.lootReach).toBeNull();

    const held = controller({ patrolPlan: async () => plan(HOLD) });
    await held.setRun(true, true, undefined, BOTH);
    expect(api.routine.lootReach).toEqual({ kind: 'area', ...HOLD });
    held.stop('player');

    const tour = controller({ patrolPlan: async () => plan(null) });
    await tour.setRun(true, true, undefined, BOTH);
    expect(api.routine.lootReach).toEqual({ kind: 'walk', meters: 25 });
    // Nav only after it: none, and looting off with buffs on.
    await tour.setRun(false, true, undefined, BOTH);
    expect(api.routine.lootReach).toBeNull();
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: false, combat: false });
    tour.stop('player');

    const noLoot = controller({ patrolPlan: async () => plan(HOLD) });
    await noLoot.setRun(true, true, undefined, { buff: true, loot: null });
    expect(api.routine.lootReach).toBeNull();
  });

  it('setAssist mid-run changes module, settings and rules without a new start; the loadout and the route point stay', async () => {
    const c = withGear({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(true, true);
    // Walked on to the last point: a route loaded afresh would be back at the nearest one.
    (api.routine as unknown as { nav: { i: number } }).nav.i = 2;
    const point = api.routine.status().nav?.point;
    expect(point).toBe(2);
    const items = api.routine.current()?.vtank?.items;
    const monsters = api.routine.current()?.vtank?.monsters;
    const start = vi.spyOn(api.routine, 'start');
    c.setAssist(BOTH);
    expect(start).not.toHaveBeenCalled();
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true, navigation: true, combat: true });
    expect(setting(BUFF_ASSIST)).toBe(true);
    expect(setting(BUFF_ASSIST_WAND)).toBe(WAND);
    expect(setting('EnableBuffing')).toBe(true);
    expect(setting(LOOT_ASSIST)).toBe(true);
    expect(setting('EnableLooting')).toBe(true);
    expect(api.routine.current()?.loot).toEqual(RULES);
    expect(api.routine.lootReach).toEqual({ kind: 'area', ...HOLD });
    expect(api.routine.current()?.vtank?.items).toEqual(items);
    expect(api.routine.current()?.vtank?.monsters).toEqual(monsters);
    expect(api.routine.status().nav?.point).toBe(point);
    c.setAssist({ buff: false, loot: null });
    expect(api.routine.current()?.modules).toMatchObject({ buffs: false, looting: false });
    expect(setting(BUFF_ASSIST)).toBe(false);
    expect(setting(LOOT_ASSIST)).toBe(false);
    expect(setting('EnableBuffing')).toBe(false);
    expect(setting('EnableLooting')).toBe(false);
    expect(api.routine.lootReach).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('a filter change alone keeps the kills owed', async () => {
    const c = controller();
    await c.setRun(true, false, undefined, BOTH);
    const kills = (api.routine as unknown as { kills: Array<{ name: string; at: number }> }).kills;
    kills.push({ name: 'Drudge', at: 1234 });
    c.setAssist({ buff: true, loot: OTHER });
    expect(api.routine.current()?.loot).toEqual(OTHER);
    expect(api.routine.lastKillAt()).toBe(1234);
  });

  it('setAssist during the gather: the run starts with it', async () => {
    const c = controller();
    const on = c.setRun(true, false);
    c.setAssist(BOTH);
    await on;
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true });
  });

  it('setRun(true, false) with no assist (RynthLink, the playtest bridge) turns both off mid-run', async () => {
    const c = controller();
    await c.setRun(true, false, undefined, BOTH);
    const start = vi.spyOn(api.routine, 'start');
    await c.setRun(true, false);
    expect(start).not.toHaveBeenCalled();
    expect(api.routine.current()?.modules).toMatchObject({ buffs: false, looting: false });
    expect(setting(BUFF_ASSIST)).toBe(false);
    expect(setting(LOOT_ASSIST)).toBe(false);
  });

  it('Nav toggled mid-run, and Attack after Nav only: the assist carries over', async () => {
    const c = controller({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(true, false, undefined, BOTH);
    await c.setRun(true, true, undefined, BOTH);
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true, navigation: true });
    expect(api.routine.lootReach).toEqual({ kind: 'area', ...HOLD });
    await c.setPatrol(false);
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true, navigation: false });
    expect(api.routine.lootReach).toEqual({ kind: 'range', meters: 9.144 });
  });

  it('the ammunition switch to the wand carries the assist', async () => {
    const bowGear: AutoGear = {
      items: [
        { guid: BOW, name: 'Yew Longbow', where: 'equipped', slot: 'MissileWeapon', mask: 0x00400000, itemType: 0x100, ammoType: 1, ints: { 48: MISSILE }, appraised: true },
        { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', fits: 'MissileAmmo', stack: 5, itemType: 0x100, ammoType: 1, appraised: true },
        { guid: WAND, name: 'Training Wand', where: 'main pack', itemType: 0x8000, appraised: true },
      ], quickBar: [], recipes: null,
    };
    host.inv = [{ guid: BOW, name: 'Yew Longbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100 }] as never;
    const c = controller({ loadout: async () => ({ items: [{ guid: BOW, name: 'Yew Longbow', itemType: 0x100, ints: { 48: MISSILE } }], skills: api.skillList() }), gear: async () => bowGear });
    await c.setRun(true, false, undefined, BOTH);
    expect(api.routine.current()?.vtank?.items[0]?.id).toBe(BOW);
    api.routine.onReport?.('Combat: Drudge is within Monster Range, but the macro has nothing it can attack with', undefined);
    c.tick({ teleporting: false });
    expect(api.routine.current()?.vtank?.items[0]?.id).toBe(WAND);
    expect(api.routine.current()?.modules).toMatchObject({ buffs: true, looting: true });
    expect(setting(BUFF_ASSIST_WAND)).toBe(WAND);
    expect(api.routine.current()?.loot).toEqual(RULES);
    expect(api.routine.lootReach).toEqual({ kind: 'range', meters: 9.144 });
  });

  const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };
  /** A buff round has the wand out, with the sword (and buckler) owed. */
  const midRound = (offhand: number | null = OFF_HAND, weapon: number | null = SWORD): void => {
    displaced = { weapon, offhand, caster: WAND };
    wielding = false;
    inHand = [WAND];
  };
  /** The wield of the wand is still on its way: the record is kept, the sword is still in hand. */
  const queued = (): void => { displaced = { weapon: SWORD, offhand: null, caster: WAND }; wielding = true; inHand = [SWORD]; };
  /** Between the two steps of the engine's put-back: the sword is in hand, the shield still owed. */
  const halfway = (): void => { displaced = { weapon: null, offhand: OFF_HAND, caster: WAND }; wielding = false; inHand = [SWORD]; };
  const tick = async (c: AutoPlayController, at: number, teleporting = false): Promise<void> => { t = at; c.tick({ teleporting }); await flush(); };

  const stopWith = async (stop: (c: AutoPlayController) => void): Promise<string[]> => {
    zone = 'outside';
    host.me.dead = false;
    displaced = null;
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound();
    stop(c);
    await flush();
    c.stop('player');
    await flush();
    expect(c.state.fight).toBe(false);
    displaced = null;
    return events;
  };

  it('stopped by the player or a takeover mid-round: the weapon, then the offhand into the shield slot, once', async () => {
    const want = [`equip ${SWORD}`, `equip ${OFF_HAND} shield`];
    expect(await stopWith((c) => c.stop('player'))).toEqual(want);
    expect(await stopWith((c) => c.onMovementSource('key_down'))).toEqual(want);
    expect(await stopWith((c) => { void c.setRun(false, false); })).toEqual(want);
  });

  it('stopped by death, a portal, a logout or a Thread: nothing is sent', async () => {
    expect(await stopWith((c) => c.stop('died'))).toEqual([]);
    expect(await stopWith((c) => c.tick({ teleporting: true }))).toEqual([]);
    expect(await stopWith((c) => c.sessionEnded())).toEqual([]);
    expect(await stopWith((c) => { zone = 'inside'; c.onThreadState('inside'); })).toEqual([]);
    expect(await stopWith(() => api.routine.stop('boom', 'fault'))).toEqual([]);
  });

  it('only the offhand owed with the caster still in hand: the caster comes off first', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound(OFF_HAND, null);
    c.stop('player');
    await flush();
    expect(events).toEqual([`unequip ${WAND}`, `equip ${OFF_HAND} shield`]);
  });

  it('the caster will not come off: no shield is asked for beside it', async () => {
    const c = withGear({ unequip: async (guid) => { events.push(`unequip ${guid}`); return { ok: false, message: 'busy' }; } });
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound(OFF_HAND, null);
    c.stop('player');
    await flush();
    expect(events).toEqual([`unequip ${WAND}`]);
  });

  const stoppedWhileQueued = async (over: Partial<AutoPlayDeps> = {}): Promise<AutoPlayController> => {
    const c = withGear(over);
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    queued();
    c.stop('player');
    await flush();
    expect(events).toEqual([]);
    return c;
  };

  it('stopped while the wand wield is still on its way: the put-back waits for the wand, once', async () => {
    const c = await stoppedWhileQueued();
    await tick(c, 1000);
    expect(events).toEqual([]);
    inHand = [];
    await tick(c, 2000);
    inHand = [WAND];
    await tick(c, 3000);
    expect(events).toEqual([`equip ${SWORD}`]);
    inHand = [WAND];
    await tick(c, 4000);
    expect(events).toEqual([`equip ${SWORD}`]);
  });

  it('the wait ends after 10 s, at a new start, at a session end, on a portal or a Thread, and when the player takes something else', async () => {
    const late = async (between: (c: AutoPlayController) => Promise<void> | void, at = 3000): Promise<string[]> => {
      zone = 'outside';
      t = 0;
      displaced = null;
      const c = await stoppedWhileQueued();
      await between(c);
      events = events.filter((e) => e !== 'gear');
      inHand = [WAND];
      await tick(c, at);
      c.stop('player');
      return events.filter((e) => e !== 'gear');
    };
    expect(await late(() => {}, 9999)).toEqual([`equip ${SWORD}`]);
    expect(await late(() => {}, 10_001)).toEqual([]);
    expect(await late(async (c) => { displaced = null; inHand = [SWORD]; await c.setRun(true, false, undefined, BOTH); })).toEqual([]);
    expect(await late((c) => c.sessionEnded())).toEqual([]);
    expect(await late((c) => tick(c, 100, true))).toEqual([]);
    expect(await late((c) => { zone = 'inside'; c.onThreadState('inside'); })).toEqual([]);
    expect(await late(async (c) => { inHand = [WAND2]; await tick(c, 100); })).toEqual([]);
  });

  it('a wand the player chose is never replaced, at a stop or at Buff-off', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    displaced = { weapon: SWORD, offhand: null, caster: WAND };
    inHand = [WAND2];
    c.setAssist({ buff: false, loot: RULES });
    await flush();
    c.stop('player');
    await flush();
    inHand = [WAND];
    await tick(c, 2000);
    expect(events).toEqual([]);
  });

  it('nothing is put back while something else drives the character (blocked)', async () => {
    let block: string | null = null;
    const c = withGear({ blocked: () => block });
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound();
    block = 'Rynth is connected';
    await c.setRun(false, false);
    await flush();
    expect(events).toEqual([]);
    block = null;
    const d = await stoppedWhileQueued({ blocked: () => block });
    block = 'Rynth is connected';
    inHand = [WAND];
    await tick(d, 1000);
    expect(events).toEqual([]);
  });

  describe('a switch whose new run is refused ends the old run mid-round: the weapon goes back', () => {
    const noPlan = async (): Promise<{ refused: string }> => ({ refused: 'No room to patrol.' });
    const refusing = () => {
      let refuse = false;
      return { turn: () => { refuse = true; }, patrolPlan: async () => (refuse ? noPlan() : plan(HOLD)) };
    };

    it('Attack to Nav only with no patrol plan', async () => {
      const c = withGear({ patrolPlan: noPlan });
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      midRound(null);
      await c.setRun(false, true, undefined, BOTH);
      await flush();
      expect(c.state).toEqual({ fight: false, patrol: false });
      expect(events.filter((e) => e !== 'gear')).toEqual([`equip ${SWORD}`]);
    });

    it('Nav only to Attack and Nav with no patrol plan', async () => {
      const r = refusing();
      const c = withGear({ patrolPlan: r.patrolPlan });
      await c.setRun(false, true, undefined, BOTH);
      events = [];
      midRound(null);
      r.turn();
      await c.setRun(true, true, undefined, BOTH);
      await flush();
      expect(c.state).toEqual({ fight: false, patrol: false });
      expect(events).toEqual([`equip ${SWORD}`]);
    });

    it('from the panel, Nav only to Attack and Nav with no patrol plan: the weapon back first, then it fights with it', async () => {
      const r = refusing();
      const c = withGear({ patrolPlan: r.patrolPlan });
      await c.runFromPanel({ attack: false, nav: true }, BOTH);
      events = [];
      midRound(null);
      r.turn();
      await c.runFromPanel({ attack: true, nav: true }, BOTH);
      await flush();
      expect(c.state).toEqual({ fight: true, patrol: false });
      expect(events).toEqual([`equip ${SWORD}`, 'gear']);
      const p = api.routine.loadedProfile!;
      expect(p.navRoute).toBeUndefined();
      expect(p.vtank!.monsters.find((m) => m.name === '<DEFAULT>')!.weaponId).toBe(SWORD);
    });

    it('Attack to Nav only with the zone unknown', async () => {
      const c = withGear({ patrolPlan: async () => plan(HOLD) });
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      midRound(null);
      zone = 'unknown';
      await c.setRun(false, true, undefined, BOTH);
      await flush();
      expect(events).toEqual([`equip ${SWORD}`]);
    });

    it('a Nav switch whose plan lands with the zone unknown', async () => {
      const c = withGear({ patrolPlan: async () => { zone = 'unknown'; return plan(HOLD); } });
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      midRound(null);
      await c.setRun(true, true, undefined, BOTH);
      await flush();
      expect(c.state).toEqual({ fight: false, patrol: false });
      expect(events).toEqual([`equip ${SWORD}`]);
    });

    it('Nav only to Attack with nothing to fight with, the wand still on its way', async () => {
      const c = controller({
        patrolPlan: async () => plan(HOLD), gearNow: () => gearItems(),
        loadout: async () => ({ items: [], skills: api.skillList() }),
      });
      await c.setRun(false, true, undefined, BOTH);
      events = [];
      queued();
      await c.setRun(true, false, undefined, BOTH);
      expect(c.state.fight).toBe(false);
      expect(said).toContain(AUTO_COPY.noWeapon);
      expect(events).toEqual([]);
      inHand = [WAND];
      await tick(c, 1000);
      expect(events).toEqual([`equip ${SWORD}`]);
    });

    it('the player stops while the new run is still being gathered', async () => {
      let release!: (p: PatrolPlan) => void;
      let slow = false;
      const c = withGear({ patrolPlan: async () => (slow ? new Promise<PatrolPlan>((r) => { release = r; }) : plan(HOLD)) });
      await c.setRun(false, true, undefined, BOTH);
      events = [];
      midRound(null);
      slow = true;
      const on = c.setRun(true, true, undefined, BOTH);
      c.stop('player');
      await flush();
      release(plan(HOLD));
      await on;
      expect(events).toEqual([`equip ${SWORD}`]);
    });

    it('a refusal that leaves the run going sends nothing', async () => {
      const c = withGear({ patrolPlan: noPlan });
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      midRound(null);
      await c.setRun(true, true, undefined, BOTH);
      await flush();
      expect(c.state).toEqual({ fight: true, patrol: false });
      expect(events).toEqual([]);
    });

    it('refused because a Thread was entered: nothing is sent', async () => {
      const c = withGear({ patrolPlan: async () => { zone = 'inside'; return plan(HOLD); } });
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      midRound(null);
      await c.setRun(true, true, undefined, BOTH);
      await flush();
      expect(events).toEqual([]);
    });
  });

  it('Nav only to Attack mid-round: the weapon is put back before the gather', async () => {
    const c = withGear({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(false, true, undefined, BOTH);
    events = [];
    midRound(null);
    await c.setRun(true, true, undefined, BOTH);
    expect(events).toEqual([`equip ${SWORD}`, 'gear']);
  });

  it('a restart that keeps the weapon pick sends nothing: the engine puts the weapon back itself', async () => {
    const c = withGear({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound(null);
    await c.setRun(true, true, undefined, BOTH);
    await c.setRun(false, true, undefined, BOTH);
    expect(events).toEqual([]);
  });

  it('turned on with gear displaced and its caster in hand: the weapon goes back before the weapon pick, and the run fights with it', async () => {
    const c = withGear();
    midRound(null);
    await c.setRun(true, false, undefined, BOTH);
    expect(events).toEqual([`equip ${SWORD}`, 'gear']);
    expect(api.routine.current()?.vtank?.items[0]?.id).toBe(SWORD);
  });

  it('turned on with gear displaced but its caster not in hand: the player changed weapons, nothing is sent', async () => {
    const c = withGear();
    inHand = [WAND2];
    displaced = { weapon: SWORD, offhand: null, caster: WAND };
    await c.setRun(true, false, undefined, BOTH);
    expect(events).toEqual(['gear']);
  });

  it('turned on while the put-back of the last stop is still out: it is waited for, not sent twice', async () => {
    let release!: () => void;
    const c = withGear({
      equip: (guid) => { events.push(`equip ${guid}`); return new Promise<void>((r) => { release = () => { inHand = [guid]; r(); }; }); },
    });
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound(null);
    c.stop('player');
    const on = c.setRun(true, false, undefined, BOTH);
    await flush();
    expect(events).toEqual([`equip ${SWORD}`]);
    release();
    await on;
    expect(events).toEqual([`equip ${SWORD}`, 'gear']);
    expect(c.state.fight).toBe(true);
  });

  it('Buff switched off mid-run with gear displaced: the weapon goes back, then or when the wand arrives', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    midRound(null);
    c.setAssist({ buff: true, loot: OTHER });
    await flush();
    expect(events).toEqual([]);
    c.setAssist({ buff: false, loot: OTHER });
    await flush();
    expect(events).toEqual([`equip ${SWORD}`]);
    events = [];
    c.setAssist(BOTH);
    queued();
    c.setAssist({ buff: false, loot: RULES });
    await flush();
    expect(events).toEqual([]);
    inHand = [WAND];
    await tick(c, 1000);
    expect(events).toEqual([`equip ${SWORD}`]);
  });

  it('Buff switched on again drops a put-back still waiting: the round is the engine\'s', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    queued();
    c.setAssist({ buff: false, loot: RULES });
    c.setAssist(BOTH);
    inHand = [WAND];
    await tick(c, 1000);
    expect(events).toEqual([]);
  });

  it('halfway through the engine\'s put-back, a stop, a takeover and Buff-off each put the shield back, once', async () => {
    const cuts: Array<(c: AutoPlayController) => void> = [
      (c) => c.stop('player'), (c) => c.onMovementSource('key_down'), (c) => c.setAssist({ buff: false, loot: RULES }),
    ];
    for (const cut of cuts) {
      zone = 'outside';
      t = 0;
      const c = withGear();
      await c.setRun(true, false, undefined, BOTH);
      events = [];
      halfway();
      cut(c);
      await flush();
      await tick(c, 1000);
      expect(events).toEqual([`equip ${OFF_HAND} shield`]);
      c.stop('player');
    }
  });

  it('halfway through the engine\'s put-back, a new start has the shield back before the weapon pick, and keeps it', async () => {
    const c = withGear();
    halfway();
    await c.setRun(true, false, undefined, BOTH);
    expect(events).toEqual([`equip ${OFF_HAND} shield`, 'gear']);
    expect(api.routine.current()?.vtank?.monsters.find((m) => m.name === '<DEFAULT>')?.offhandId).toBe(OFF_HAND);
  });

  it('a gear already back is not owed again by a later takeover: the wand the player then wields stays', async () => {
    let release!: () => void;
    let slow = false;
    const c = withGear({
      patrolPlan: async () => plan(HOLD),
      gear: async () => { events.push('gear'); if (slow) await new Promise<void>((r) => { release = r; }); return gearItems(); },
    });
    await c.setRun(false, true, undefined, BOTH);
    events = [];
    midRound(null);
    slow = true;
    const on = c.setRun(true, false, undefined, BOTH);
    await flush();
    expect(events).toEqual([`equip ${SWORD}`, 'gear']);
    c.onMovementSource('key_down');
    release();
    await on;
    inHand = [WAND];
    await tick(c, 3000);
    expect(events).toEqual([`equip ${SWORD}`, 'gear']);
  });

  it('a refused new start keeps waiting for a wand still on its way', async () => {
    const noPlan = await stoppedWhileQueued({ patrolPlan: async () => ({ refused: 'No room to patrol.' }) });
    await noPlan.setRun(true, true, undefined, BOTH);
    expect(noPlan.state.fight).toBe(false);
    inHand = [WAND];
    await tick(noPlan, 1000);
    expect(events.filter((e) => e !== 'gear')).toEqual([`equip ${SWORD}`]);

    let none = false;
    displaced = null;
    t = 0;
    const noWeapon = await stoppedWhileQueued({ gear: async () => (none ? { items: [], quickBar: [], recipes: null } : gearItems()) });
    none = true;
    await noWeapon.setRun(true, false, undefined, BOTH);
    expect(noWeapon.state.fight).toBe(false);
    inHand = [WAND];
    await tick(noWeapon, 1000);
    expect(events.filter((e) => e !== 'gear')).toEqual([`equip ${SWORD}`]);
  });

  it('a restart of the run going keeps a wait begun by Buff-off', async () => {
    const c = withGear({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(true, false, undefined, BOTH);
    events = [];
    queued();
    c.setAssist({ buff: false, loot: RULES });
    await c.setRun(true, true, undefined, { buff: false, loot: RULES });
    inHand = [WAND];
    await tick(c, 1000);
    expect(events).toEqual([`equip ${SWORD}`]);
  });

  const tickAt = (c: AutoPlayController, at: number): string[] => { t = at; c.tick({ teleporting: false }); return statuses[statuses.length - 1] ?? []; };
  const buff = (over: Partial<BuffAssistStatus> = {}): BuffAssistStatus => ({ phase: 'idle', heldFor: null, up: 24, nextInS: 2460, toCast: 0, skippedForComponents: 0, problem: null, ...over });

  it('status lines from the assists, at most once a second, never in chat', async () => {
    const c = withGear();
    await c.setRun(true, false, undefined, BOTH);
    const base = statuses[statuses.length - 1];
    expect(base[0]).toBe('Fighting with Yaoji');
    const add = (at: number): string[] => tickAt(c, at).slice(base.length);
    buffNow = buff();
    lootNow = { taken: 18, freeSlots: 9, stopped: null };
    expect(add(1000)).toEqual(['Buffs: 24 up, next in 41 min', 'Loot: 18 taken, 9 slots free']);
    buffNow = buff({ phase: 'casting' });
    expect(add(1999)).toEqual(['Buffs: 24 up, next in 41 min', 'Loot: 18 taken, 9 slots free']);
    expect(add(2000)).toEqual(['Buffing', 'Loot: 18 taken, 9 slots free']);
    buffNow = buff({ phase: 'held', heldFor: 'fight' });
    lootNow = { taken: 18, freeSlots: 2, stopped: 'pack' };
    expect(add(3000)).toEqual(['Buffs: waiting for the fight to end', 'Not looting: pack is full']);
    buffNow = buff({ phase: 'held', heldFor: 'mana' });
    expect(add(3500)).toEqual(['Buffs: waiting for the fight to end', 'Not looting: pack is full']);
    expect(add(4000)).toEqual(['Buffs: waiting for mana', 'Not looting: pack is full']);
    buffNow = buff({ phase: 'held', heldFor: 'retry' });
    expect(add(5000)).toEqual(['Buffs: not landing, trying again later', 'Not looting: pack is full']);
    buffNow = buff({ problem: 'no-wand' });
    lootNow = { taken: 18, freeSlots: 9, stopped: 'burden' };
    expect(add(6000)).toEqual(['No buffs: no wand you can use', 'Not looting: carrying too much']);
    buffNow = buff({ problem: 'no-skill' });
    lootNow = null;
    expect(add(7000)).toEqual(['No buffs: no buff magic trained']);
    buffNow = buff({ skippedForComponents: 3, nextInS: null });
    lootNow = { taken: 1, freeSlots: null, stopped: null };
    expect(add(8000)).toEqual(['Buffs: 24 up', '3 buffs skipped: not enough components', 'Loot: 1 taken']);
    buffNow = buff({ up: 1, nextInS: 0, skippedForComponents: 1 });
    lootNow = { taken: 0, freeSlots: 1, stopped: null };
    expect(add(9000)).toEqual(['Buffs: 1 up, next in 1 min', '1 buff skipped: not enough components', 'Loot: 0 taken, 1 slot free']);
    const n = statuses.length;
    expect(add(10_000)).toHaveLength(3);
    expect(statuses.length, 'unchanged lines are not sent again').toBe(n);
    expect(said).toEqual([]);
    c.stop('player');
    expect(statuses[statuses.length - 1]).toEqual([]);
  });

  it('problems(): why Buff and Loot are not doing their part, with no status listener; nothing while all is well or nothing runs', async () => {
    const c = withGear({ status: undefined, patrolPlan: async () => plan(HOLD) });
    const fine = { buff: [], loot: [] };
    buffNow = buff({ problem: 'no-wand' });
    lootNow = { taken: 3, freeSlots: 2, stopped: 'pack' };
    expect(c.problems(), 'nothing runs').toEqual(fine);
    await c.setRun(true, false, undefined, BOTH);
    expect(c.problems()).toEqual({ buff: [AUTO_STATUS.noWand], loot: [AUTO_STATUS.lootPackFull] });
    buffNow = buff({ problem: 'no-skill' });
    lootNow = { taken: 3, freeSlots: 9, stopped: 'burden' };
    expect(c.problems()).toEqual({ buff: [AUTO_STATUS.noBuffMagic], loot: [AUTO_STATUS.lootBurdened] });
    buffNow = buff({ phase: 'held', heldFor: 'mana', skippedForComponents: 2 });
    lootNow = { taken: 3, freeSlots: 9, stopped: null };
    expect(c.problems()).toEqual({ buff: [AUTO_STATUS.buffsHeldMana, '2 buffs skipped: not enough components'], loot: [] });
    buffNow = buff({ phase: 'held', heldFor: 'fight' });
    expect(c.problems().buff).toEqual([AUTO_STATUS.buffsHeld]);
    buffNow = buff({ phase: 'casting', toCast: 4 });
    expect(c.problems()).toEqual(fine);
    lootNow = null;
    await c.setRun(false, true, undefined, BOTH);
    expect(c.problems()).toEqual({ buff: [], loot: [AUTO_STATUS.navOnlyLoot] });
    c.setAssist({ buff: true, loot: null });
    expect(c.problems()).toEqual(fine);
    c.stop('player');
    buffNow = buff({ problem: 'no-wand' });
    expect(c.problems()).toEqual(fine);
  });

  it('a Nav-only run keeps its one line, reports its buffs, and says Loot waits for Attack', async () => {
    const noLoot = 'Not looting: Attack is off';
    const c = controller({ patrolPlan: async () => plan(HOLD) });
    await c.setRun(false, true);
    expect(statuses[statuses.length - 1]).toEqual([AUTO_STATUS.navOnly]);
    c.setAssist({ buff: true, loot: RULES });
    expect(statuses[statuses.length - 1]).toEqual([AUTO_STATUS.navOnly, noLoot]);
    buffNow = buff({ phase: 'casting' });
    expect(tickAt(c, 1000)).toEqual([AUTO_STATUS.navOnly, noLoot, 'Buffing']);
    c.setAssist({ buff: true, loot: null });
    expect(tickAt(c, 1001)).toEqual([AUTO_STATUS.navOnly, 'Buffing']);
    c.stop('player');
    await c.setRun(false, true, undefined, BOTH);
    expect(statuses[statuses.length - 1]).toEqual([AUTO_STATUS.navOnly, noLoot]);
  });
});
