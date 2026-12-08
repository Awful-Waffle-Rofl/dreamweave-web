/**
 * Auto-play ammo fletching planner (docs/superpowers/specs/2026-12-02-autoplay-fletching-design.md).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanSkill } from '../packages/shared/src/index.ts';
import { FLETCHING_SKILL, indexRecipes, type CraftRow } from '../packages/renderer/src/agent/macro/craftPlan.ts';
import EOL from '../packages/renderer/src/agent/macro/crafts/eol.ts';
import { AMMO_TYPE_BY_NAME, AMMO_WIELD_BY_NAME } from '../packages/renderer/src/dreamweave/autoplay/ammoTypes.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ALL_MODULES_OFF, emptyVtankData } from '../packages/shared/src/routines/index.ts';
import type { RoutineProfile } from '../packages/shared/src/index.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { ammoCraftFor, canWieldAmmo as canWield, carriedAmmo, fletchChance, planAmmoCraft, type AmmoCraftItem } from '../packages/renderer/src/dreamweave/autoplay/ammoCraft.ts';

const rows = JSON.parse(EOL) as CraftRow[];
const recipes = indexRecipes(rows);
const bow: AmmoCraftItem = { guid: 1, name: 'Yew Longbow', where: 'equipped', itemType: 0x100, ammoType: 1 };
const crossbow: AmmoCraftItem = { ...bow, name: 'Crossbow', ammoType: 2 };
const item = (guid: number, name: string, stack?: number): AmmoCraftItem => ({ guid, name, where: 'main pack', ...(stack ? { stack } : {}) });
const fletcher = (buffed: number, training: PlanSkill['training'] = 'trained'): PlanSkill[] => [{ id: FLETCHING_SKILL, name: 'Fletching', training, base: buffed, buffed }];
const plan = (items: AmmoCraftItem[], skills: PlanSkill[]) => planAmmoCraft({ recipes, items, skills });

describe('planAmmoCraft (auto-play fletching, owner rules 2026-12-02)', () => {
  it('table matches the world data', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/dreamweave-ammo-types-eol.json', import.meta.url), 'utf8')) as Record<string, number>;
    const want = new Map(Object.entries(fixture).map(([k, v]) => [k.toLowerCase(), v]));
    expect(AMMO_TYPE_BY_NAME).toEqual(want);
    // The table holds the ammo results only (the world query); other fletching results (oil-wrapped heads, tooth picks,
    // puzzles) are absent and read as 0 = not ammo. Ammo is recognised by recipe shape, not result name: the final step
    // puts a head on a shaft, so a shaft ingredient whose result is neither a bundle nor another shaft is ammo.
    // Spiketail recipes (63 rows; their Spike results are AmmoType 0) sit outside this loop on purpose: no shaft ingredient.
    const shaftIngredient = /(arrow|quarrel)shafts?\b|dart ?shafts?\b/i;
    const shaftOrBundle = /^(wrapped )?bundle of |shaft$/i;
    const ammoRows = rows.filter((r) => r[4] === FLETCHING_SKILL && (shaftIngredient.test(r[0]) || shaftIngredient.test(r[1])) && !shaftOrBundle.test(r[2]));
    expect(ammoRows.length).toBeGreaterThan(100);
    for (const r of ammoRows) expect(AMMO_TYPE_BY_NAME.has(r[2].toLowerCase()), r[2]).toBe(true);
  });

  it('wield table matches the world data', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/dreamweave-ammo-wield-eol.json', import.meta.url), 'utf8')) as Record<string, { requirement: number; skill: number; difficulty: number }>;
    expect(AMMO_WIELD_BY_NAME).toEqual(new Map(Object.entries(fixture).map(([k, v]) => [k.toLowerCase(), v])));
  });

  it('75% boundary', () => {
    expect(fletchChance(100, 63)).toBeGreaterThanOrEqual(0.75);
    expect(fletchChance(100, 64)).toBeLessThan(0.75);
    // The planner applies it: Arrow is difficulty 5, so skill 41 (36 over, 74.6%) makes nothing and 42 (37 over) does.
    const parts = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(parts, fletcher(41))).toBeNull();
    expect(plan(parts, fletcher(42))).toMatchObject({ result: 'Arrow' });
  });

  it('highest difficulty wins', () => {
    const items = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Greater Arrowheads'), item(4, 'Bundle of Arrowshafts')];
    expect(plan(items, fletcher(157))).toMatchObject({ result: 'Greater Arrow', for: 'Greater Arrow' });
    expect(plan(items, fletcher(156))).toMatchObject({ result: 'Arrow' });
    expect(plan(items, fletcher(157))?.why).toMatch(/^fletching Greater Arrow \(Bundle of Greater Arrowheads on Bundle of Arrowshafts\), \d+% chance$/);
  });

  it('launcher filter', () => {
    const base = [crossbow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(base, fletcher(400))).toBeNull();
    expect(plan([...base, item(4, 'Bundle of Quarrelshafts')], fletcher(400))).toMatchObject({ result: 'Quarrel' });
  });

  it('special launcher', () => {
    const parts = [item(2, 'Bundle of Chorizite Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan([bow, ...parts], fletcher(400))).toBeNull();
    expect(plan([{ ...bow, ammoType: 64 }, ...parts], fletcher(400))).toMatchObject({ result: 'Chorizite Arrow' });
  });

  const MISSILE = 47;
  const missile = (base: number, buffed = base): PlanSkill => ({ id: MISSILE, name: 'Missile Weapons', training: 'trained', base, buffed });

  it('special ammo the profile will not fire is not crafted and not counted', () => {
    const parts = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts'), item(4, 'Wrapped Bundle of Raider Lightning Arrowheads'), item(5, 'Wrapped Bundle of Arrowshafts')];
    expect(plan(parts, [...fletcher(400), missile(300)])).toMatchObject({ result: 'Raider Lightning Arrow' });
    const noRaider = (n: string) => /^raider/i.test(n);
    expect(planAmmoCraft({ recipes, items: parts, skills: [...fletcher(400), missile(300)], unusable: noRaider })).toMatchObject({ result: 'Arrow' });
    // 300 carried unusable arrows do not hold the restock off.
    const have = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts'), { ...item(6, 'Raider Lightning Arrow', 300), fits: 'MissileAmmo' }];
    expect(plan(have, [...fletcher(400), missile(300)])).toBeNull();
    expect(planAmmoCraft({ recipes, items: have, skills: [...fletcher(400), missile(300)], unusable: noRaider })).toMatchObject({ result: 'Arrow' });
  });

  it('ammoCraftFor: fails closed until the special-ammo table is loaded; UseSpecialAmmo 0 refuses Raider, 1 allows it', () => {
    const items = [bow, item(2, 'Wrapped Bundle of Raider Lightning Arrowheads'), item(3, 'Wrapped Bundle of Arrowshafts')];
    const h = { settings: {}, recipes, skills: [...fletcher(400), missile(300)], inventory: items };
    expect(ammoCraftFor({ ...h, specialAmmo: null })).toBeNull();
    const table = new Map([['raider lightning arrow', 1]]);
    expect(ammoCraftFor({ ...h, specialAmmo: table })).toBeNull();
    expect(ammoCraftFor({ ...h, settings: { UseSpecialAmmo: 1 }, specialAmmo: table })).toMatchObject({ result: 'Raider Lightning Arrow' });
    expect(ammoCraftFor({ ...h, settings: { UseSpecialAmmo: 2 }, specialAmmo: table })).toBeNull();
  });

  it('a name pair with two recipes is held to the harder one (floor on the highest difficulty)', () => {
    const two = indexRecipes([
      ['Heads', 'Shafts', 'Arrow', 100, FLETCHING_SKILL, 5, 1],
      ['Heads', 'Shafts', 'Barbed Arrow', 100, FLETCHING_SKILL, 300, 2],
    ]);
    const items = [bow, item(2, 'Heads'), item(3, 'Shafts')];
    expect(planAmmoCraft({ recipes: two, items, skills: fletcher(100) })).toBeNull(); // Arrow alone would be 98%
    expect(planAmmoCraft({ recipes: two, items, skills: fletcher(400) })).toMatchObject({ result: 'Barbed Arrow' });
  });

  it('wield requirements: ammo the character cannot wield is not crafted', () => {
    const items = [bow, item(2, 'Bundle of Deadly Arrowheads'), item(3, 'Bundle of Greater Arrowheads'), item(4, 'Bundle of Arrowshafts')];
    expect(plan(items, [...fletcher(190), missile(200)])).toMatchObject({ result: 'Greater Arrow' });
    expect(plan(items, [...fletcher(190), missile(270)])).toMatchObject({ result: 'Deadly Arrow' });
    // Raw skill is the BASE value: buffed 300 over a base of 200 still cannot wield Deadly (270).
    expect(plan(items, [...fletcher(190), missile(200, 300)])).toMatchObject({ result: 'Greater Arrow' });
    // Prismatic needs Fletching 250 (base): 190 cannot.
    const pris = [bow, item(2, 'Bundle of Prismatic Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(pris, fletcher(190))).toBeNull();
    // Deadly Prismatic wants Fletching trained to specialized (Training, 3).
    expect(canWield('Deadly Prismatic Arrow', fletcher(400, 'trained'))).toBe(false);
    expect(canWield('Deadly Prismatic Arrow', fletcher(400, 'specialized'))).toBe(true);
  });

  it('100 unwieldable Deadly Arrows carried do not count toward 200', () => {
    const base = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    const deadly = { ...item(9, 'Deadly Arrow', 100), fits: 'MissileAmmo' };
    const arrows = { ...item(8, 'Arrow', 150), fits: 'MissileAmmo' };
    expect(plan([...base, arrows, deadly], [...fletcher(190), missile(200)])).toMatchObject({ result: 'Arrow' });
    expect(plan([...base, arrows, deadly], [...fletcher(190), missile(270)])).toBeNull();
  });

  it('tie-break at equal difficulty: larger count first, then name ascending', () => {
    const rowsT = indexRecipes([
      ['Heads A', 'Shafts', 'Barbed Arrow', 10, FLETCHING_SKILL, 5, 1],
      ['Heads B', 'Shafts', 'Arrow', 100, FLETCHING_SKILL, 5, 2],
      ['Heads C', 'Shafts', 'Acid Arrow', 100, FLETCHING_SKILL, 5, 3],
    ]);
    const all = [bow, item(2, 'Heads A'), item(3, 'Heads B'), item(4, 'Heads C'), item(5, 'Shafts')];
    expect(planAmmoCraft({ recipes: rowsT, items: all, skills: fletcher(200) })?.result).toBe('Acid Arrow'); // count 100 beats 10; Acid < Arrow
    expect(planAmmoCraft({ recipes: rowsT, items: all.filter((i) => i.guid !== 4), skills: fletcher(200) })?.result).toBe('Arrow'); // count beats name
  });

  it('carriedAmmo: by-name fallback without an ammoType; other-type ammo does not count', () => {
    const named = { ...item(2, 'Arrow', 120), fits: 'MissileAmmo' };
    expect(carriedAmmo([bow, named], 1)).toBe(120);
    const typed = { ...item(3, 'Quarrel', 500), fits: 'MissileAmmo', ammoType: 2 };
    expect(carriedAmmo([bow, named, typed], 1)).toBe(120);
    expect(carriedAmmo([bow, named, typed], 2)).toBe(500);
  });

  it('head upgrades never run', () => {
    expect(plan([bow, item(2, 'Fire Oil'), item(3, 'Bundle of Arrowheads')], fletcher(400))).toBeNull();
  });

  it('untrained makes nothing', () => {
    const items = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(items, fletcher(300, 'untrained'))).toBeNull();
    expect(plan(items, [])).toBeNull();
  });

  it('restock threshold', () => {
    const parts = [item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    const ammo = (stack: number, where = 'main pack'): AmmoCraftItem => ({ guid: 9, name: 'Arrow', stack, where, fits: 'MissileAmmo', ammoType: 1 });
    expect(plan([bow, ...parts, ammo(199)], fletcher(300))).not.toBeNull();
    expect(plan([bow, ...parts, ammo(200)], fletcher(300))).toBeNull();
    expect(plan([bow, ...parts, ammo(150, 'equipped'), { ...ammo(50), guid: 10 }], fletcher(300))).toBeNull();
  });

  it('equipped ammo is not an ingredient', () => {
    expect(plan([bow, { ...item(2, 'Bundle of Arrowheads'), where: 'equipped' }, item(3, 'Bundle of Arrowshafts')], fletcher(300))).toBeNull();
  });

  it('no launcher / unexamined launcher', () => {
    const parts = [item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(parts, fletcher(300))).toBeNull();
    const { ammoType: _a, ...unexamined } = bow;
    expect(() => plan([unexamined, ...parts], fletcher(300))).not.toThrow();
    expect(plan([unexamined, ...parts], fletcher(300))).toBeNull();
  });
});

describe('auto-play crafts ammo (vtMacro, through the agent API)', () => {
  let host: FakeHost;
  let api: AgentApi;
  const HEADS = 0x50000a10, SHAFTS = 0x50000a11;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    (host as unknown as { craftTable: () => Promise<CraftRow[]> }).craftTable = async () => rows;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => fletcher(120);
    (host as unknown as Record<string, unknown>).spellTableData = () => ({ spells: new Map() });
    host.inv = [
      { guid: 0x50000a01, name: 'Yew Longbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: HEADS, name: 'Bundle of Arrowheads', where: 'main pack', stack: 1 },
      { guid: SHAFTS, name: 'Bundle of Arrowshafts', where: 'main pack', stack: 1 },
    ] as never;
    // The success confirmation the server pops after the use: the macro answers Yes.
    const use = host.useWithTarget.bind(host);
    host.useWithTarget = (a: number, b: number) => { const r = use(a, b); host.dialogList.push({ text: 'You have a 90 percent chance of using Bundle of Arrowheads on Bundle of Arrowshafts.', buttons: ['Yes', 'No'] }); return r; };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const loadout = { items: [], consumables: [], unexamined: [] };
  const usewith = () => host.sent.filter((x) => x.startsWith('usewith'));

  it('crafts between fights and answers the success dialog', async () => {
    api.routine.start(buildAutoProfile(loadout));
    await step(3000);
    expect(host.sent).toContain(`usewith ${HEADS.toString(16)} ${SHAFTS.toString(16)}`);
    expect(host.dialogList).toEqual([]);
  });

  it('never mid-fight: a monster within Monster Range holds the craft', async () => {
    host.lineOfFire = () => ({ dist: 0, blockedAt: 3 }); // a monster in range the macro cannot shoot: combat has nothing to do, step 8 is reached
    host.add({ guid: 0x80001001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 27.5 });
    api.routine.start(buildAutoProfile(loadout));
    await step(6000);
    expect(usewith()).toEqual([]);
  });

  it('full pack: no craft', async () => {
    host.freeSlots = 0;
    api.routine.start(buildAutoProfile(loadout));
    await step(3000);
    expect(usewith()).toEqual([]);
  });

  it('3 s gate: with the ingredients left in place, no second craft within 2900 ms', async () => {
    api.routine.start(buildAutoProfile(loadout));
    for (let i = 0; i < 60 && !usewith().length; i++) await step(100);
    expect(usewith()).toHaveLength(1);
    host.sent.length = 0;
    await step(2800);
    expect(usewith()).toEqual([]);
    await step(1500);
    expect(usewith().length).toBeGreaterThanOrEqual(1); // positive control: the gate opens again
  });

  it('other profiles unchanged: the same inventory under a VTank profile with no consumables does not craft', async () => {
    const data = emptyVtankData();
    const other = { name: 'Other', modules: { ...ALL_MODULES_OFF, combat: true, buffs: true, vitals: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, settings: { EnableBuffing: false }, vtank: data } as RoutineProfile;
    api.routine.start(other);
    await step(3000);
    expect(usewith()).toEqual([]);
  });
});
