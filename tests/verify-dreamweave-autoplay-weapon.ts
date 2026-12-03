/**
 * DreamWeave fork, auto-play: what Auto Fight fights with, and its status lines in the auto-play menu (owner request 2026-12-03).
 *
 * - pickPrimary: the main-hand weapon wielded at turn-on, when trained (a caster: any magic school); an offhand
 *   (Shield-slot) weapon, a pack weapon or an untrained one is no primary.
 * - pickWand: the first usable caster in quick-bar slot order that is carried, else the first usable carried; unusable =
 *   no magic school, not appraised, or a wield requirement unmet.
 * - chooseWeapons: the wand only with no primary, or a launcher with no ammunition and nothing to fletch.
 * - buildStatusLines: each optional line.
 * - AutoPlayController on the real engine (tests/_harness/agentFake.ts): no hopping to a better-laddered pack weapon, the
 *   quiet switch to the wand when the arrows run out (its status lines refreshed), and the lines of every run it starts
 *   ([] when off).
 * - AutoPlayHud status section: collapsed at first, a header click expands and collapses it, never focused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanSkill } from '../packages/shared/src/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { indexRecipes, type CraftRow } from '../packages/renderer/src/agent/macro/craftPlan.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { AUTO_COPY, AUTO_STATUS } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { AMMO_WATCH_MS, AutoPlayController, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { createAutoGear } from '../packages/renderer/src/dreamweave/autoplay/gear.ts';
import { gatherLoadout, type LoadoutGame } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { fletchingStock } from '../packages/renderer/src/dreamweave/autoplay/ammoCraft.ts';
import {
  buildStatusLines, chooseWeapons, isUsableCaster, launcherOutOfAmmo, pickOffhand, pickPrimary, pickWand, type AutoGear, type GearItem,
} from '../packages/renderer/src/dreamweave/autoplay/weaponPick.ts';
import { AUTO_USE_SPECIAL_AMMO, buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.ts';
import { loadDomWindow } from './_harness/dom.js';
import { FakeHost, run } from './_harness/agentFake.ts';

const HEAVY = 44, MISSILE = 47, WAR = 34, FLETCHING = 37;
const skill = (id: number, name: string, training: PlanSkill['training'] = 'trained', buffed = 200): PlanSkill => ({ id, name, training, base: buffed, buffed });
const MELEE_SKILLS = [skill(HEAVY, 'Heavy Weapons')];
const MAGE_SKILLS = [skill(HEAVY, 'Heavy Weapons'), skill(WAR, 'War Magic')];

const SWORD = 0x50000401, SPEAR = 0x50000402, BOW = 0x50000403, ARROWS = 0x50000404;
const WAND_A = 0x50000405, WAND_B = 0x50000406, WAND_C = 0x50000407, KIT = 0x50000408, TAPER = 0x50000409, SHIELD = 0x5000040a, AXE = 0x5000040b;

const sword = (over: Partial<GearItem> = {}): GearItem => ({ guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1, ints: { 48: HEAVY }, appraised: true, ...over });
const wand = (guid: number, name: string, over: Partial<GearItem> = {}): GearItem => ({ guid, name, where: 'pack', itemType: 0x8000, appraised: true, ...over });
const bow = (over: Partial<GearItem> = {}): GearItem => ({ guid: BOW, name: 'Yew Longbow', where: 'equipped', slot: 'MissileWeapon', mask: 0x400000, itemType: 0x100, ammoType: 1, ints: { 48: MISSILE, 50: 1 }, appraised: true, ...over });
const arrows = (stack: number): GearItem => ({ guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', mask: 0x800000, fits: 'MissileAmmo', itemType: 0x100, ammoType: 1, stack });
const gearOf = (items: GearItem[], quickBar: number[] = [], recipes: Map<string, CraftRow[]> | null = null): AutoGear => ({ items, quickBar, recipes });

const RECIPES = indexRecipes([
  ['Bundle of Arrowheads', 'Bundle of Arrowshafts', 'Arrow', 100, FLETCHING, 5, 323],
  ['Bundle of Deadly Fire Arrowheads', 'Bundle of Arrowshafts', 'Deadly Fire Arrow', 100, FLETCHING, 225, 2654],
  ['Bundle of Arrowheads', 'Bundle of Quarrelshafts', 'Quarrel', 100, FLETCHING, 5, 324],
]);
const heads = (stack: number, name = 'Bundle of Arrowheads', guid = 0x50000410): GearItem => ({ guid, name, where: 'pack', stack });
const shafts = (stack: number, name = 'Bundle of Arrowshafts', guid = 0x50000411): GearItem => ({ guid, name, where: 'pack', stack });

describe('pickPrimary', () => {
  it('the wielded, trained main-hand weapon', () => {
    expect(pickPrimary([sword()], MELEE_SKILLS)?.guid).toBe(SWORD);
    // Known by its slot names when no mask came.
    expect(pickPrimary([sword({ mask: undefined })], MELEE_SKILLS)?.guid).toBe(SWORD);
  });
  it('untrained in its skill: none', () => {
    expect(pickPrimary([sword()], [skill(HEAVY, 'Heavy Weapons', 'untrained')])).toBeNull();
    expect(pickPrimary([sword()], [])).toBeNull();
    // Not examined after the gather: its skill is unknown, so it is not used.
    expect(pickPrimary([sword({ ints: undefined })], MELEE_SKILLS)).toBeNull();
  });
  it('nothing wielded (a trained weapon in the pack), or only an offhand weapon: none', () => {
    expect(pickPrimary([sword({ where: 'pack', slot: undefined, mask: undefined })], MELEE_SKILLS)).toBeNull();
    expect(pickPrimary([sword({ slot: 'Shield', mask: 0x200000 })], MELEE_SKILLS)).toBeNull();
    // Ammunition in its slot is no weapon.
    expect(pickPrimary([arrows(50)], [skill(MISSILE, 'Missile Weapons')])).toBeNull();
  });
  it('dual wield: the main-hand weapon, not the offhand one', () => {
    const off = sword({ guid: SPEAR, name: 'Spear', slot: 'Shield', mask: 0x200000 });
    expect(pickPrimary([off, sword()], MELEE_SKILLS)?.guid).toBe(SWORD);
  });
  it('a wielded caster with a magic school trained', () => {
    const held = wand(WAND_A, 'Staff', { where: 'equipped', slot: 'Held', mask: 0x1000000 });
    expect(pickPrimary([held], MAGE_SKILLS)?.guid).toBe(WAND_A);
    expect(pickPrimary([held], MELEE_SKILLS)).toBeNull();
  });
});

describe('pickWand', () => {
  const a = wand(WAND_A, 'Wand A'), b = wand(WAND_B, 'Wand B'), c = wand(WAND_C, 'Wand C');
  it('quick-bar slot order beats pack order', () => {
    // Pack order A, B, C; quick bar slot 6 holds C, slot 8 holds B: C (the lowest slot).
    const bar = [0, 0, 0, 0, 0, WAND_C, 0, WAND_B, 0];
    expect(pickWand(gearOf([a, b, c], bar), MAGE_SKILLS)?.guid).toBe(WAND_C);
    expect(pickWand(gearOf([a, b, c], [0, WAND_B, WAND_C]), MAGE_SKILLS)?.guid).toBe(WAND_B);
  });
  it('none on the quick bar: the first usable one in the pack', () => {
    expect(pickWand(gearOf([a, b, c], []), MAGE_SKILLS)?.guid).toBe(WAND_A);
    expect(pickWand(gearOf([a, b, c], [0, 0, SWORD]), MAGE_SKILLS)?.guid).toBe(WAND_A);
  });
  it('carried only: a quick-bar wand no longer carried is passed over', () => {
    expect(pickWand(gearOf([a, b], [0x50000999, WAND_B]), MAGE_SKILLS)?.guid).toBe(WAND_B);
  });
  it('unusable casters are skipped, on the bar and in the pack', () => {
    const unmet = wand(WAND_C, 'Wand C', { wieldReqs: [{ met: true }, { met: false }] });
    const unexamined = wand(WAND_B, 'Wand B', { appraised: false });
    expect(pickWand(gearOf([unmet, unexamined, a], [WAND_C, WAND_B]), MAGE_SKILLS)?.guid).toBe(WAND_A);
    expect(pickWand(gearOf([unmet, unexamined], [WAND_C, WAND_B]), MAGE_SKILLS)).toBeNull();
    // A requirement the sheet cannot judge (met unknown) does not make it unusable.
    expect(isUsableCaster(wand(WAND_A, 'Wand A', { wieldReqs: [{}] }), MAGE_SKILLS)).toBe(true);
    // No magic school trained: no wand at all.
    expect(pickWand(gearOf([a, b], [WAND_B]), MELEE_SKILLS)).toBeNull();
  });
});

describe('chooseWeapons', () => {
  const bowSkills = [skill(MISSILE, 'Missile Weapons'), skill(WAR, 'War Magic'), skill(FLETCHING, 'Fletching', 'trained', 100)];
  it('fights with the primary while it works; the wand is found but not used', () => {
    const c = chooseWeapons(gearOf([sword(), wand(WAND_A, 'Wand A')]), MAGE_SKILLS);
    expect([c.primary?.guid, c.wand?.guid, c.fightWith?.guid, c.reason]).toEqual([SWORD, WAND_A, SWORD, 'primary']);
  });
  it('no primary: the wand; neither: nothing', () => {
    const c = chooseWeapons(gearOf([sword({ where: 'pack', slot: undefined, mask: undefined }), wand(WAND_A, 'Wand A')]), MAGE_SKILLS);
    expect([c.primary, c.fightWith?.guid, c.reason]).toEqual([null, WAND_A, 'no-primary']);
    const none = chooseWeapons(gearOf([sword({ ints: { 48: MISSILE } })]), MELEE_SKILLS);
    expect([none.fightWith, none.reason]).toEqual([null, 'none']);
  });
  it('a caster primary is its own wand', () => {
    const held = wand(WAND_A, 'Staff', { where: 'equipped', slot: 'Held', mask: 0x1000000 });
    const c = chooseWeapons(gearOf([held, wand(WAND_B, 'Wand B')], [WAND_B]), MAGE_SKILLS);
    expect([c.primary?.guid, c.wand?.guid, c.fightWith?.guid]).toEqual([WAND_A, WAND_A, WAND_A]);
  });
  it('a launcher: its arrows, else fletchable heads and shafts, keep it; with neither, the wand', () => {
    const w = wand(WAND_A, 'Wand A');
    expect(chooseWeapons(gearOf([bow(), arrows(40), w], [], RECIPES), bowSkills).fightWith?.guid).toBe(BOW);
    expect(chooseWeapons(gearOf([bow(), heads(5), shafts(5), w], [], RECIPES), bowSkills).fightWith?.guid).toBe(BOW);
    const out = chooseWeapons(gearOf([bow(), w], [], RECIPES), bowSkills);
    expect([out.fightWith?.guid, out.reason]).toEqual([WAND_A, 'no-ammo']);
    // Only quarrel shafts: no arrow can be made.
    expect(chooseWeapons(gearOf([bow(), heads(5), shafts(5, 'Bundle of Quarrelshafts'), w], [], RECIPES), bowSkills).fightWith?.guid).toBe(WAND_A);
    // Out, and no wand: the launcher stays (nothing better).
    expect(chooseWeapons(gearOf([bow()], [], RECIPES), bowSkills).fightWith?.guid).toBe(BOW);
  });
});

describe('fletchingStock', () => {
  it('counts packed heads and shafts the usable arrow recipes take (75%+ only), stacks summed', () => {
    const items = [heads(120), heads(30, 'Bundle of Arrowheads', 0x50000412), heads(9, 'Bundle of Deadly Fire Arrowheads', 0x50000413),
      shafts(200), shafts(70, 'Bundle of Quarrelshafts', 0x50000414)].map((i) => ({ ...i }));
    const skills = [skill(FLETCHING, 'Fletching', 'trained', 100)];
    expect(fletchingStock({ recipes: RECIPES, items, skills, ammoType: 1 })).toEqual({ heads: 150, shafts: 200 });
    expect(fletchingStock({ recipes: RECIPES, items, skills: [skill(FLETCHING, 'Fletching', 'untrained', 100)], ammoType: 1 })).toEqual({ heads: 0, shafts: 0 });
  });
});

describe('buildStatusLines', () => {
  const kit = (stack?: number, guid = KIT): GearItem => ({ guid, name: 'Healing Kit', where: 'pack', objectDescFlags: 0x10000, ...(stack !== undefined ? { stack } : {}) });
  const taper = (stack: number, guid = TAPER): GearItem => ({ guid, name: 'Prismatic Taper', where: 'pack', stack });
  const statusOf = (items: GearItem[], skills: PlanSkill[], o: { patrol?: boolean; bar?: number[]; recipes?: Map<string, CraftRow[]> } = {}) => {
    const gear = gearOf(items, o.bar ?? [], o.recipes ?? null);
    return buildStatusLines({ patrol: !!o.patrol, choice: chooseWeapons(gear, skills), gear, skills });
  };
  it('the bare minimum: what it fights with and the tapers (0 shown)', () => {
    expect(statusOf([sword()], MELEE_SKILLS)).toEqual([AUTO_STATUS.fighting('Olthoi Voidclaw Sword'), AUTO_STATUS.tapers(0)]);
    expect(statusOf([sword()], MELEE_SKILLS)).toEqual(['Fighting with Olthoi Voidclaw Sword', 'Tapers: 0']);
  });
  it('Patrol, a wand, healing kits and tapers', () => {
    const lines = statusOf([sword(), wand(WAND_A, 'Wand A'), kit(), kit(1, KIT + 0x100), taper(40), taper(12, TAPER + 0x100)], MAGE_SKILLS, { patrol: true });
    expect(lines).toEqual(['Patrolling with Olthoi Voidclaw Sword', 'Primary Wand: Wand A', 'Healing kits: 2', 'Tapers: 52']);
  });
  it('no primary: it fights with the wand, named once', () => {
    expect(statusOf([wand(WAND_A, 'Wand A')], MAGE_SKILLS)).toEqual(['Fighting with Wand A', 'Tapers: 0']);
  });
  it('a caster primary: no wand line', () => {
    expect(statusOf([wand(WAND_A, 'Staff', { where: 'equipped', slot: 'Held', mask: 0x1000000 }), wand(WAND_B, 'Wand B')], MAGE_SKILLS)).toEqual(['Fighting with Staff', 'Tapers: 0']);
  });
  it('a launcher: its ammunition and the fletching stock', () => {
    const skills = [skill(MISSILE, 'Missile Weapons'), skill(FLETCHING, 'Fletching', 'trained', 100)];
    expect(statusOf([bow(), arrows(250), heads(300), shafts(200)], skills, { recipes: RECIPES }))
      .toEqual(['Fighting with Yew Longbow', 'Arrows and fletching: Arrow, 300 heads, 200 shafts', 'Tapers: 0']);
    // Nothing in the quiver: the carried stack of its type with the most.
    const packed = [{ ...arrows(10), where: 'pack', slot: undefined, mask: undefined }, { ...arrows(90), guid: 0x50000420, name: 'Broadhead Arrow', where: 'pack', slot: undefined, mask: undefined }];
    expect(statusOf([bow(), ...packed], skills, { recipes: RECIPES })[1]).toBe('Arrows and fletching: Broadhead Arrow, 0 heads, 0 shafts');
    // Out of everything, with a wand: it fights with the wand and still reports the launcher's stock.
    expect(statusOf([bow(), wand(WAND_A, 'Wand A')], [...skills, skill(WAR, 'War Magic')], { recipes: RECIPES }))
      .toEqual(['Fighting with Wand A', 'Arrows and fletching: none, 0 heads, 0 shafts', 'Tapers: 0']);
  });
  it('nothing to fight with: no lines', () => {
    expect(statusOf([], MELEE_SKILLS)).toEqual([]);
  });
});

describe('the primary set: main hand and offhand (owner ruling 2026-12-03)', () => {
  const shield = (over: Partial<GearItem> = {}): GearItem => ({ guid: SHIELD, name: 'Kite Shield', where: 'equipped', slot: 'Shield', mask: 0x200000, itemType: 0x2, ...over });
  const offSpear = (over: Partial<GearItem> = {}): GearItem => sword({ guid: SPEAR, name: 'Spear', slot: 'Shield', mask: 0x200000, ...over });
  const twoHander = (): GearItem => sword({ guid: AXE, name: 'Greataxe', slot: 'TwoHanded', mask: 0x2000000 });
  const lines = (items: GearItem[], skills: PlanSkill[], patrol = false) => {
    const gear = gearOf(items);
    return buildStatusLines({ patrol, choice: chooseWeapons(gear, skills), gear, skills });
  };
  it('main hand and shield: the shield is the offhand; both are named', () => {
    expect(pickOffhand([sword(), shield()], MELEE_SKILLS, sword())?.guid).toBe(SHIELD);
    expect(chooseWeapons(gearOf([shield(), sword()]), MELEE_SKILLS).offhand?.guid).toBe(SHIELD);
    expect(lines([sword(), shield()], MELEE_SKILLS)).toEqual(['Fighting with Olthoi Voidclaw Sword and Kite Shield', 'Tapers: 0']);
    expect(lines([sword(), shield()], MELEE_SKILLS, true)[0]).toBe('Patrolling with Olthoi Voidclaw Sword and Kite Shield');
    // Known by its slot names when no mask came.
    expect(pickOffhand([sword(), shield({ mask: undefined })], MELEE_SKILLS, sword())?.guid).toBe(SHIELD);
  });
  it('dual wield: the second weapon when trained; an untrained one is no part of the set', () => {
    expect(chooseWeapons(gearOf([sword(), offSpear()]), MELEE_SKILLS).offhand?.guid).toBe(SPEAR);
    expect(lines([sword(), offSpear()], MELEE_SKILLS)[0]).toBe('Fighting with Olthoi Voidclaw Sword and Spear');
    expect(chooseWeapons(gearOf([sword(), offSpear({ ints: { 48: MISSILE } })]), MELEE_SKILLS).offhand).toBeNull();
  });
  it('a launcher that fires ammunition has no offhand (review N2)', () => {
    expect(pickOffhand([bow(), shield()], [skill(MISSILE, 'Missile Weapons')], bow())).toBeNull();
    expect(chooseWeapons(gearOf([bow(), shield(), arrows(50)]), [skill(MISSILE, 'Missile Weapons')]).offhand).toBeNull();
  });
  it('the auto profile fires no special ammunition, the value weaponPick counts by (review N3)', () => {
    expect(AUTO_USE_SPECIAL_AMMO).toBe(0);
    expect(buildAutoProfile({ items: [], consumables: [], unexamined: [] }).settings?.UseSpecialAmmo).toBe(AUTO_USE_SPECIAL_AMMO);
  });
  it('a two-handed main hand has no offhand', () => {
    expect(chooseWeapons(gearOf([twoHander(), shield()]), MELEE_SKILLS).offhand).toBeNull();
    expect(lines([twoHander()], MELEE_SKILLS)).toEqual(['Fighting with Greataxe', 'Tapers: 0']);
  });
  it('no primary: no offhand, and the wand line names the wand alone', () => {
    const c = chooseWeapons(gearOf([shield(), wand(WAND_A, 'Wand A')]), MAGE_SKILLS);
    expect([c.primary, c.offhand, c.fightWith?.guid]).toEqual([null, null, WAND_A]);
    expect(lines([shield(), wand(WAND_A, 'Wand A')], MAGE_SKILLS)[0]).toBe('Fighting with Wand A');
  });
});

describe('launcherOutOfAmmo and the arrows line (review F3, F4)', () => {
  const bowSkills = [skill(MISSILE, 'Missile Weapons'), skill(WAR, 'War Magic'), skill(FLETCHING, 'Fletching', 'trained', 100)];
  it('ammunition you cannot wield, or special ammunition, does not count', () => {
    const acid: GearItem = { ...arrows(80), name: 'Olthoi Acid Arrow' };
    expect(launcherOutOfAmmo(bow(), gearOf([bow(), acid]), bowSkills)).toBe(true);
    expect(launcherOutOfAmmo(bow(), gearOf([bow(), acid]), [{ ...skill(MISSILE, 'Missile Weapons'), base: 300, buffed: 300 }])).toBe(false);
    const special = { ...gearOf([bow(), arrows(80)]), specialAmmo: new Map([['arrow', 1]]) };
    expect(launcherOutOfAmmo(bow(), special, bowSkills)).toBe(true);
    expect(launcherOutOfAmmo(bow(), gearOf([bow(), arrows(80)]), bowSkills)).toBe(false);
  });
  it('a launcher whose AmmoType is known only from its examination: fletching still counts', () => {
    const examinedOnly = bow({ ammoType: undefined });
    expect(launcherOutOfAmmo(examinedOnly, gearOf([examinedOnly, heads(5), shafts(5)], [], RECIPES), bowSkills)).toBe(false);
    expect(launcherOutOfAmmo(examinedOnly, gearOf([examinedOnly], [], RECIPES), bowSkills)).toBe(true);
  });
  it('a thrown weapon (no AmmoType): never out of ammunition, and no arrows line', () => {
    const thrown = bow({ guid: AXE, name: 'Throwing Axe', ammoType: undefined, ints: { 48: MISSILE } });
    const gear = gearOf([thrown, wand(WAND_A, 'Wand A')], [], RECIPES);
    expect(launcherOutOfAmmo(thrown, gear, bowSkills)).toBe(false);
    const c = chooseWeapons(gear, bowSkills);
    expect(c.fightWith?.guid).toBe(AXE);
    expect(buildStatusLines({ patrol: false, choice: c, gear, skills: bowSkills })).toEqual(['Fighting with Throwing Axe', 'Primary Wand: Wand A', 'Tapers: 0']);
  });
});

describe('createAutoGear (review F1, F5)', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('with the real gatherLoadout: a wielded sword examined 300 ms late is still the primary', async () => {
    vi.useFakeTimers();
    const ints = new Map<number, Record<number, number>>();
    const rows = [{ guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1 }];
    const game: LoadoutGame = {
      inventory: () => rows, examined: (g) => ints.get(g) ?? null,
      examine: (g) => { setTimeout(() => ints.set(g, { 48: HEAVY }), 300); },
      skills: () => MELEE_SKILLS, mastery: () => undefined, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
    const gear = createAutoGear({
      game, rows: () => rows.map((r) => ({ ...r, appraised: ints.has(r.guid) })), quickBar: () => [], recipes: async () => null,
    });
    const both = Promise.all([gatherLoadout(game), gear.gather()]);
    await vi.advanceTimersByTimeAsync(2000);
    const [input, g] = await both;
    expect(input.items[0]?.ints).toEqual({ 48: HEAVY });
    expect(chooseWeapons(g, input.skills).fightWith?.guid).toBe(SWORD);
  });
  it('a recipe or special-ammunition table that never answers does not hold the gather past its time', async () => {
    vi.useFakeTimers();
    const never = new Promise<null>(() => {});
    const gear = createAutoGear({
      game: { examined: () => null, examine: () => {}, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
      rows: () => [], quickBar: () => [], recipes: () => never, specialAmmo: () => never,
    });
    let done = false;
    const p = gear.gather(1000).then((g) => { done = true; return g; });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
    expect((await p).recipes).toBeNull();
  });
});

// --- the controller on the real engine ---

const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};

describe('AutoPlayController: the weapon it fights with', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let statuses: string[][];
  let bar: number[];
  let t: number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    statuses = [];
    bar = [];
    t = 0;
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const setSkills = (s: PlanSkill[]) => { (host as unknown as { skillList: () => unknown[] }).skillList = () => s; };
  const appraise = (guid: number, int: Record<number, number>) => {
    host.appraisalDatas.set(guid, { int, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(guid);
  };
  const input = (): LoadoutInput => ({
    items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })),
    skills: api.skillList(),
  });
  const gear = () => createAutoGear({
    game: { examined: (g) => api.itemData(g)?.int ?? null, examine: () => {}, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
    rows: () => api.inventory(), quickBar: () => bar, recipes: async () => null,
  });
  const controller = (over: Partial<AutoPlayDeps> = {}) => {
    const g = gear();
    return new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside', engage: () => true,
      say: (l) => { said.push(l); }, now: () => t, gear: () => g.gather(), gearNow: () => g.now(), status: (lines) => { statuses.push(lines); },
      ...over,
    });
  };
  const step = async (ms: number) => { for (let i = 0; i < ms; i += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const monster = (guid: number, y: number) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y });
  const wielded = (g: number) => host.sent.includes(`wield ${g.toString(16)}`);
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));

  /** A slashing sword wielded and a piercing spear in the pack, both Heavy Weapons: VTank's ladder prefers the spear (pierce first for an unlisted monster). */
  const twoMelee = () => {
    host.inv = [
      { guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1 },
      { guid: SPEAR, name: 'Spear', where: 'main pack', itemType: 0x1 },
    ] as never;
    appraise(SWORD, { 48: HEAVY, 45: 0x1 });
    appraise(SPEAR, { 48: HEAVY, 45: 0x2 });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
  };

  it('control: without the weapon pick (no gear), the <AUTO> ladder hops to the pack spear', async () => {
    twoMelee();
    monster(0x80002001, 29);
    await controller({ gear: undefined, gearNow: undefined }).setFight(true);
    await step(3000);
    expect(wielded(SPEAR), host.sent.join(',')).toBe(true);
  });

  it('no hopping: two trained melee weapons carried, it fights with the wielded one only', async () => {
    twoMelee();
    monster(0x80002002, 29);
    const c = controller();
    await c.setFight(true);
    const p = api.routine.loadedProfile!;
    expect(p.vtank?.items).toEqual([{ name: 'Olthoi Voidclaw Sword', id: SWORD }]);
    expect(p.vtank?.monsters[0]).toMatchObject({ name: '<DEFAULT>', weapon: 'Olthoi Voidclaw Sword', weaponId: SWORD });
    await step(3000);
    expect(attacked(0x80002002), api.routine.history().join('\n')).toBe(true);
    expect(host.sent.some((x) => x.startsWith('wield ')), host.sent.join(',')).toBe(false);
    expect(statuses).toEqual([['Fighting with Olthoi Voidclaw Sword', 'Tapers: 0']]);
  });

  it('nothing wielded, nothing usable: the no-weapon stop and its line; the status is off', async () => {
    host.inv = [{ guid: SPEAR, name: 'Spear', where: 'main pack', itemType: 0x1 }] as never;
    appraise(SPEAR, { 48: HEAVY });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
    const c = controller();
    await c.setFight(true);
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.noWeapon]);
    expect(statuses).toEqual([[]]);
  });

  /** A bow wielded with a quiver of arrows; two wands in the pack, the second one on the quick bar. */
  const archer = () => {
    host.inv = [
      { guid: BOW, name: 'Yew Longbow', where: 'equipped', slot: 'MissileWeapon', mask: 0x400000, itemType: 0x100, ammoType: 1 },
      { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', mask: 0x800000, fits: 'MissileAmmo', stack: 500, itemType: 0x100, ammoType: 1 },
      { guid: WAND_A, name: 'Wand A', where: 'main pack', itemType: 0x8000 },
      { guid: WAND_B, name: 'Wand B', where: 'main pack', itemType: 0x8000 },
    ] as never;
    appraise(BOW, { 48: MISSILE, 50: 1 });
    appraise(ARROWS, { 50: 1, 44: 9, 45: 0x2 });
    appraise(WAND_A, { 45: 0x10 });
    appraise(WAND_B, { 45: 0x10 });
    setSkills([skill(MISSILE, 'Missile Weapons'), skill(WAR, 'War Magic')]);
    bar = [0, 0, 0, 0, 0, WAND_B];
  };

  it('the arrows run out: restarted quietly with the quick-bar wand, which it then wields; no line; the status lines refreshed', async () => {
    archer();
    const c = controller();
    await c.setFight(true);
    expect(api.routine.loadedProfile?.vtank?.monsters[0]).toMatchObject({ weaponId: BOW });
    expect(statuses).toEqual([['Fighting with Yew Longbow', 'Primary Wand: Wand B', 'Arrows and fletching: Arrow, 0 heads, 0 shafts', 'Tapers: 0']]);
    c.tick({ teleporting: false });
    expect(api.routine.loadedProfile?.vtank?.monsters[0]).toMatchObject({ weaponId: BOW });
    // The quiver empties.
    host.inv = host.inv.filter((i) => i.guid !== ARROWS);
    t += AMMO_WATCH_MS - 1;
    c.tick({ teleporting: false });
    expect(api.routine.loadedProfile?.vtank?.monsters[0]).toMatchObject({ weaponId: BOW });
    t += 1;
    c.tick({ teleporting: false });
    const p = api.routine.loadedProfile!;
    expect(p.vtank?.items).toEqual([{ name: 'Wand B', id: WAND_B }]);
    expect(p.vtank?.monsters[0]).toMatchObject({ weapon: 'Wand B', weaponId: WAND_B });
    expect(c.state.fight).toBe(true);
    monster(0x80002003, 28);
    await step(3000);
    c.tick({ teleporting: false });
    expect(wielded(WAND_B), host.sent.join(',')).toBe(true);
    expect(said).toEqual([]);
    expect(statuses).toEqual([
      ['Fighting with Yew Longbow', 'Primary Wand: Wand B', 'Arrows and fletching: Arrow, 0 heads, 0 shafts', 'Tapers: 0'],
      ['Fighting with Wand B', 'Arrows and fletching: none, 0 heads, 0 shafts', 'Tapers: 0'],
    ]);
  });

  it('the engine says it has nothing to attack with during a launcher run: the wand instead of the line', async () => {
    archer();
    const c = controller({ gearNow: undefined });
    await c.setFight(true);
    api.routine.onReport?.('Combat: Drudge Skulker is within Monster Range, but the macro has nothing it can attack with (no weapon, attack spell or ammunition it can use), or its Monsters tab row has no attack column (A, R or S) on', 'Warnings');
    c.tick({ teleporting: false });
    expect(api.routine.loadedProfile?.vtank?.monsters[0]).toMatchObject({ weaponId: WAND_B });
    expect(said).toEqual([]);
  });

  it('turned on with an empty quiver and no wand: the bow stays (fletching or a refill may still come)', async () => {
    archer();
    host.inv = host.inv.filter((i) => i.guid === BOW);
    await controller().setFight(true);
    expect(api.routine.loadedProfile?.vtank?.monsters[0]).toMatchObject({ weaponId: BOW });
  });

  it('the status lines of every run it starts: Fight, Patrol on, Patrol off; [] when turned off', async () => {
    twoMelee();
    const c = controller({ patrolPlan: async () => ({ route: { name: 'Patrol', mode: 'circular', points: ['42.1N, 33.6E', '42.2N, 33.6E'] }, hold: null }) });
    await c.setFight(true);
    await c.setPatrol(true);
    await c.setPatrol(false);
    await c.setFight(false);
    await c.setPatrol(true);
    expect(statuses.map((l) => l[0])).toEqual([
      'Fighting with Olthoi Voidclaw Sword', 'Patrolling with Olthoi Voidclaw Sword', 'Fighting with Olthoi Voidclaw Sword', undefined,
      'Patrolling with Olthoi Voidclaw Sword',
    ]);
    expect(statuses[3]).toEqual([]);
    expect(said).toEqual([]);
  });

  /** The run's Monsters-tab <DEFAULT> row. */
  const row = () => api.routine.loadedProfile?.vtank?.monsters[0];
  const touched = (...gs: number[]) => host.sent.filter((x) => !x.startsWith('attack ') && gs.some((g) => x.includes(g.toString(16))));
  /**
   * Wields as the client does: a slot-less wield of a melee weapon (AutoWield) goes into the main hand and puts what was
   * there in the pack; wieldAt puts it in the slot asked for (the paperdoll drag).
   */
  const honourSlots = () => {
    const place = (g: number, mask: number) => {
      host.inv = host.inv.map((i) => {
        if (i.guid === g) return { ...i, where: 'equipped', mask, slot: mask === 0x200000 ? 'Shield' : 'MeleeWeapon' };
        if (i.where === 'equipped' && ((i.mask ?? 0) & mask)) return { ...i, where: 'main pack', mask: undefined, slot: undefined };
        return i;
      }) as never;
    };
    host.wield = (g: number) => { host.sent.push(`wield ${g.toString(16)}`); place(g, 0x100000); return true; };
    (host as unknown as { wieldAt: (g: number, m: number) => boolean }).wieldAt = (g, m) => { host.sent.push(`wieldAt ${g.toString(16)} ${m.toString(16)}`); place(g, m); return true; };
  };

  it('main hand and shield: both pinned; the shield stays worn through a fight, and goes back on if it comes off', async () => {
    host.inv = [
      { guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1 },
      { guid: SHIELD, name: 'Kite Shield', where: 'equipped', slot: 'Shield', mask: 0x200000, itemType: 0x2 },
    ] as never;
    appraise(SWORD, { 48: HEAVY });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
    honourSlots();
    monster(0x80002010, 28);
    const c = controller();
    await c.setFight(true);
    expect(row()).toMatchObject({ weapon: 'Olthoi Voidclaw Sword', weaponId: SWORD, offhand: 'Kite Shield', offhandId: SHIELD });
    expect(statuses[0]?.[0]).toBe('Fighting with Olthoi Voidclaw Sword and Kite Shield');
    await step(4000);
    expect(attacked(0x80002010), api.routine.history().join('\n')).toBe(true);
    expect(touched(SWORD, SHIELD), host.sent.join(',')).toEqual([]);
    // The shield comes off (into the pack): the macro puts it back.
    host.inv = host.inv.map((i) => (i.guid === SHIELD ? { ...i, where: 'main pack', slot: undefined, mask: undefined } : i)) as never;
    await step(3000);
    expect(host.sent.filter((x) => x.includes(SHIELD.toString(16))), host.sent.join(',')).toEqual([`wieldAt ${SHIELD.toString(16)} 200000`]);
    expect(host.inv.find((i) => i.guid === SWORD)?.where).toBe('equipped');
  });

  it('dual wield, the offhand weapon comes off: put back once, in the shield slot; the main hand is never touched (review N1)', async () => {
    host.inv = [
      { guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1 },
      { guid: SPEAR, name: 'Spear', where: 'equipped', slot: 'Shield', mask: 0x200000, itemType: 0x1 },
    ] as never;
    appraise(SWORD, { 48: HEAVY, 45: 0x1 });
    appraise(SPEAR, { 48: HEAVY, 45: 0x2 });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
    honourSlots();
    monster(0x80002012, 28);
    const c = controller();
    await c.setFight(true);
    await step(2000);
    host.inv = host.inv.map((i) => (i.guid === SPEAR ? { ...i, where: 'main pack', slot: undefined, mask: undefined } : i)) as never;
    await step(10_000);
    expect(host.sent.filter((x) => x.includes(SPEAR.toString(16)) && !x.startsWith('attack ')), host.sent.join(',')).toEqual([`wieldAt ${SPEAR.toString(16)} 200000`]);
    expect(touched(SWORD), host.sent.join(',')).toEqual([]);
    expect(host.inv.filter((i) => i.where === 'equipped').map((i) => [i.guid, i.mask])).toEqual([[SWORD, 0x100000], [SPEAR, 0x200000]]);
    expect(attacked(0x80002012)).toBe(true);
  });

  it('dual wield: both weapons pinned; no unwield or re-equip over many decisions', async () => {
    host.inv = [
      { guid: SWORD, name: 'Olthoi Voidclaw Sword', where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000, itemType: 0x1 },
      { guid: SPEAR, name: 'Spear', where: 'equipped', slot: 'Shield', mask: 0x200000, itemType: 0x1 },
    ] as never;
    appraise(SWORD, { 48: HEAVY, 45: 0x1 });
    appraise(SPEAR, { 48: HEAVY, 45: 0x2 });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
    monster(0x80002011, 28);
    const c = controller();
    await c.setFight(true);
    expect(row()).toMatchObject({ weaponId: SWORD, offhand: 'Spear', offhandId: SPEAR });
    expect(statuses[0]?.[0]).toBe('Fighting with Olthoi Voidclaw Sword and Spear');
    await step(8000);
    expect(attacked(0x80002011), api.routine.history().join('\n')).toBe(true);
    expect(touched(SWORD, SPEAR), host.sent.join(',')).toEqual([]);
  });

  it('a two-handed main hand: no offhand pinned', async () => {
    host.inv = [{ guid: AXE, name: 'Greataxe', where: 'equipped', slot: 'TwoHanded', mask: 0x2000000, itemType: 0x1 }] as never;
    appraise(AXE, { 48: HEAVY });
    setSkills([skill(HEAVY, 'Heavy Weapons')]);
    await controller().setFight(true);
    expect(row()).toMatchObject({ weaponId: AXE, offhand: null });
    expect(row()?.offhandId).toBeUndefined();
    expect(statuses[0]).toEqual(['Fighting with Greataxe', 'Tapers: 0']);
  });

  /** Runs the archer and switches it to the wand (the quiver emptied, the watch fired). */
  const switched = async (c: AutoPlayController) => {
    await c.setFight(true);
    host.inv = host.inv.filter((i) => i.guid !== ARROWS);
    t += AMMO_WATCH_MS;
    c.tick({ teleporting: false });
    expect(row()).toMatchObject({ weaponId: WAND_B });
  };
  const ROUTE = { name: 'Patrol', mode: 'circular' as const, points: ['42.1N, 33.6E', '42.2N, 33.6E'] };
  const HOLD = { x: 1, y: 2, meters: 30 };

  it('Patrol on after the wand switch: the route and hold are passed again, and the run keeps the wand (no new pick)', async () => {
    archer();
    const hold = vi.spyOn(api.routine, 'setHold');
    const c = controller({ patrolPlan: async () => ({ route: ROUTE, hold: HOLD }) });
    await switched(c);
    // The arrows come back and the bow is still in hand: picking again would choose the bow.
    host.inv = [...host.inv, { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', mask: 0x800000, fits: 'MissileAmmo', stack: 500, itemType: 0x100, ammoType: 1 }] as never;
    await c.setPatrol(true);
    const p = api.routine.loadedProfile!;
    expect(p.routes).toEqual([ROUTE]);
    expect(p.navRoute).toBe('Patrol');
    expect(hold).toHaveBeenLastCalledWith(HOLD);
    expect(row()).toMatchObject({ weaponId: WAND_B });
    expect(statuses.at(-1)?.[0]).toBe('Patrolling with Wand B');
    // Patrol off again: still the wand, fighting.
    await c.setPatrol(false);
    expect(row()).toMatchObject({ weaponId: WAND_B });
    expect(api.routine.loadedProfile?.routes).toEqual([]);
    expect(statuses.at(-1)?.[0]).toBe('Fighting with Wand B');
  });

  it('Patrol toggled mid-run keeps the primary set too (no new pick from what is in hand now)', async () => {
    twoMelee();
    const c = controller({ patrolPlan: async () => ({ route: ROUTE, hold: null }) });
    await c.setFight(true);
    // The spear is in hand now (the player swapped): the kept choice is still the sword.
    host.inv = host.inv.map((i) => (i.guid === SPEAR ? { ...i, where: 'equipped', slot: 'MeleeWeapon', mask: 0x100000 } : { ...i, where: 'main pack', slot: undefined, mask: undefined })) as never;
    await c.setPatrol(true);
    expect(row()).toMatchObject({ weaponId: SWORD });
  });

  it('a Patrol plan in flight holds the wand switch; the run it starts names Patrol only when it walks a route', async () => {
    archer();
    let release!: (p: { route: typeof ROUTE; hold: null }) => void;
    const c = controller({ patrolPlan: () => new Promise((r) => { release = r; }) });
    await c.setFight(true);
    const on = c.setPatrol(true);
    // The quiver empties while the plan is awaited: no switch restarts the old run.
    host.inv = host.inv.filter((i) => i.guid !== ARROWS);
    t += AMMO_WATCH_MS;
    c.tick({ teleporting: false });
    expect(row()).toMatchObject({ weaponId: BOW });
    expect(api.routine.loadedProfile?.routes).toEqual([]);
    expect(statuses.map((l) => l[0])).toEqual(['Fighting with Yew Longbow']);
    release({ route: ROUTE, hold: null });
    await on;
    expect(api.routine.loadedProfile?.routes).toEqual([ROUTE]);
    expect(statuses.at(-1)?.[0]).toBe('Patrolling with Yew Longbow');
    // Now the switch: with the route kept, and said as Patrolling.
    t += AMMO_WATCH_MS;
    c.tick({ teleporting: false });
    expect(row()).toMatchObject({ weaponId: WAND_B });
    expect(api.routine.loadedProfile?.routes).toEqual([ROUTE]);
    expect(statuses.at(-1)?.[0]).toBe('Patrolling with Wand B');
  });

  it('a takeover right after the switch: off, its one line, the status off', async () => {
    archer();
    const c = controller();
    await switched(c);
    c.onMovementSource('key_down');
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual([AUTO_COPY.takeover]);
    expect(statuses.at(-1)).toEqual([]);
  });

  it('a Thread right after the switch: off, the Thread line', async () => {
    archer();
    const c = controller();
    await switched(c);
    c.onThreadState('inside');
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual([AUTO_COPY.thread]);
  });
});

describe('AutoPlayHud status section', () => {
  it('under the toggles, collapsed at first; a header click expands and collapses it; it never takes focus', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const doc = win.document as Document;
    const hud = createAutoPlayHud(doc, doc.body, { setFight: () => {}, setPatrol: () => {} });
    hud.setVisible(true);
    const root = doc.getElementById(AUTO_HUD_ROOT_ID) as HTMLElement;
    const trayIn = root.querySelector('.dwap-tray-in') as HTMLElement;
    const status = trayIn.querySelector('.dwap-status') as HTMLElement;
    const head = status.querySelector('.dwap-status-head') as HTMLButtonElement;
    const body = status.querySelector('.dwap-status-body') as HTMLElement;
    const lines = () => [...body.querySelectorAll('.dwap-status-line')].map((d) => d.textContent);
    // Below the Fight and Patrol toggles, in the same menu.
    expect([...trayIn.children].map((e) => e.className)).toEqual(['dwap-toggles', 'dwap-status']);
    expect(trayIn.querySelector('.dwap-toggles .dwap-fight')).not.toBeNull();
    expect(head.textContent).toContain(AUTO_STATUS.header);
    // Collapsed, and off.
    expect(body.hidden).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(lines()).toEqual([AUTO_STATUS.off]);
    hud.setStatus(['Patrolling with Olthoi Voidclaw Sword', 'Tapers: 3']);
    expect(lines()).toEqual(['Patrolling with Olthoi Voidclaw Sword', 'Tapers: 3']);
    expect(body.hidden).toBe(true);
    // A press on the header takes no focus (its default is prevented), and the click leaves none behind.
    const down = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    head.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    head.click();
    expect(body.hidden).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(doc.activeElement).not.toBe(head);
    head.click();
    expect(body.hidden).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    // Off again: the off line.
    hud.setStatus([]);
    expect(lines()).toEqual([AUTO_STATUS.off]);
    hud.dispose();
  });
});
