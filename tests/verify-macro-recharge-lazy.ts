/**
 * Auto-play first-tick hitch: the recharge families (buildRechargeFamilies over the whole spell table, about 9-12 ms at 4x CPU
 * throttle in the first `decide`) are built when planRecharge needs them, not on every first decide.
 *
 * planRecharge reads them only to rank a spell you know or a caster item (bestSpell / bestItem): when a vital is below its level
 * and no kit or food row answers first, or when a fellow needs help. VtMacro handed them over as an eager property; it now hands
 * a getter, so a decide with every vital above its level builds nothing. What the macro does may not change:
 *   - the actions the real routine sends over a grid of vitals, casters and stances are pinned below from origin/main a044a692,
 *     over a small synthetic table made of real rows (runs everywhere) and over the real table (DATs needed);
 *   - the table is built only when a vital is low, once per table object, from the table in use; a different table object rebuilds.
 * The builder is wrapped (not replaced) to count what it was called with.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { PropertyFloat, PropertyInt, SkillId, type PlanItem, type PlanSkill, type PlanSpell } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { planRecharge, type RechargeFamilies, type RechargeInput } from '../packages/renderer/src/agent/macro/rechargePlan.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { CAPTURE, SCHOOLS, SKILLS, SMALL, haveDat, loadRealTable, type Table } from './_harness/firstTickTables.ts';

const calls = vi.hoisted(() => ({ recharge: [] as unknown[][] }));
vi.mock('../packages/renderer/src/agent/macro/rechargePlan.ts', async (orig) => {
  const m = await orig<typeof import('../packages/renderer/src/agent/macro/rechargePlan.ts')>();
  return { ...m, buildRechargeFamilies: (...a: Parameters<typeof m.buildRechargeFamilies>) => { calls.recharge.push(a); return m.buildRechargeFamilies(...a); } };
});


interface GridGolden { sent: Record<string, string[]> }

const VITALS_GRID: Array<[number, number, number]> = [
  [100, 100, 100], [76, 60, 60], [75, 50, 50], [74, 100, 100], [40, 100, 100], [14, 100, 100], [100, 49, 100], [100, 100, 49], [100, 20, 20], [10, 90, 90], [30, 30, 30],
];
const label = (vit: number[], caster: boolean, mode: string): string => `${vit.join('/')} ${caster ? 'caster' : 'none'} ${mode}`;
const RECHARGE_SPELLS = ['Heal Self I', 'Heal Self II', 'Revitalize Self I', 'Stamina to Health Self I', 'Mana to Health Self I', 'Stamina to Mana Self I', 'Strength Self I', 'Flame Bolt I'];

function defineGrid(getTable: () => Table, golden: GridGolden): void {
  let host: FakeHost;
  let api: AgentApi;
  let table: Table;
  /** A new host, api and macro (the macro keeps a table built for the table object it last saw, so a count per case needs a new one). */
  const setup = (): void => {
    calls.recharge.length = 0;
    table = getTable();
    host = new FakeHost();
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => SKILLS;
    api = new AgentApi(host);
  };
  beforeEach(() => { vi.useFakeTimers(); setup(); });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const profile = (): RoutineProfile => ({
    name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 30, EnableBuffing: false, EnableLooting: false }, vtank: emptyVtankData(),
  });
  const knownSpells = (): void => {
    const id = (name: string): number => { const e = [...table.spells].find(([, s]) => s.name === name); if (!e) throw new Error(`no spell ${name}`); return e[0]; };
    const known = RECHARGE_SPELLS.map(id);
    host.spells = () => known.map((k) => { const s = table.spells.get(k)!; return { id: k, name: s.name, school: SCHOOLS[s.school] ?? '', level: 1, category: s.category, power: s.power, duration: s.duration ?? 0, self: !!(s.bitfield & 0x8), buff: !!(s.bitfield & 0x4) && (s.duration ?? 0) !== 0 } as never; });
  };
  const play = async (vit: [number, number, number], caster: boolean, mode: 'peace' | 'magic'): Promise<string[]> => {
    host.me.health = { current: vit[0], max: 100 };
    host.me.stamina = { current: vit[1], max: 100 };
    host.me.mana = { current: vit[2], max: 100 };
    host.me.combatMode = mode;
    if (caster) knownSpells(); else host.spells = () => [];
    api.routine.start(profile());
    for (let t = 0; t < 1500; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } // the actions are async: let each settle
    api.routine.stop();
    return host.sent.splice(0);
  };

  it('the real routine sends the actions it sent with the eager table, over a grid of vitals, casters and stances (pinned from origin/main a044a692)', async () => {
    const got: Record<string, string[]> = {};
    for (const vit of VITALS_GRID) for (const caster of [true, false]) for (const mode of ['peace', 'magic'] as const) {
      host.sent.length = 0;
      got[label(vit, caster, mode)] = await play(vit, caster, mode);
    }
    if (CAPTURE) console.info(`CAPTURE grid ${JSON.stringify({ sent: got })}`);
    expect({ sent: got }).toEqual(golden);
  });

  it('the recharge table is built only when a vital is below its level, and once per table', async () => {
    const low = (v: [number, number, number]): boolean => v[0] < 75 || v[1] < 50 || v[2] < 50;
    for (const vit of VITALS_GRID) {
      api.routine.stop();
      setup();
      await play(vit, true, 'magic');
      expect(calls.recharge.length, `vitals ${vit.join('/')}`).toBe(low(vit) ? 1 : 0);
      if (low(vit)) expect(calls.recharge[0][0]).toBe(table);
    }
  });

  it('a different table object builds its own recharge table when it is next needed', async () => {
    const first = table;
    await play([40, 100, 100], true, 'magic');
    expect(calls.recharge.map((c) => c[0])).toEqual([first]);
    const second: Table = { spells: new Map(first.spells) }; // equal content, another object
    table = second;
    await play([100, 100, 100], true, 'magic');
    expect(calls.recharge.map((c) => c[0])).toEqual([first]); // nothing low: not built yet
    await play([40, 100, 100], true, 'magic');
    expect(calls.recharge.map((c) => c[0])).toEqual([first, second]);
  });
}

/** What planRecharge reads of its families, whatever builds them: the getter counts reads. */
describe('planRecharge reads its families only when it ranks a spell or a caster item', () => {
  const FAMS: RechargeFamilies = { bySpell: new Map() };
  const spell = (id: number, name: string, power: number): PlanSpell => ({ id, name, school: 'Life', category: 67, power, self: true, buff: false, duration: 0 });
  const SK: PlanSkill[] = [{ id: 33, name: 'Life Magic', training: 'trained', base: 100, buffed: 100 }];
  const make = (over: Partial<RechargeInput> = {}): { input: RechargeInput; reads: () => number } => {
    let n = 0;
    const input = {
      vitals: { health: { cur: 100, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } },
      stance: 'magic', hasTarget: false, settings: {}, spells: [spell(6, 'Heal Self I', 1)], skills: SK, consumables: [],
      get rechargeFamilies(): RechargeFamilies { n++; return FAMS; },
      ...over,
    } as RechargeInput;
    return { input, reads: () => n };
  };
  it('nothing low, nobody to help: not read', () => {
    const m = make();
    expect(planRecharge(m.input)).toBeNull();
    expect(m.reads()).toBe(0);
  });
  it('a fellow low but DoHelp off, or no fellow at all: not read', () => {
    const fellow = { guid: 5, name: 'Pal', distance: 3, health: { cur: 10, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } };
    const m = make({ fellows: [fellow], settings: { DoHelp: false } });
    expect(planRecharge(m.input)).toBeNull();
    expect(m.reads()).toBe(0);
  });
  it('a vital below its level reaches the spell rows: read', () => {
    const m = make({ vitals: { health: { cur: 30, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } } });
    planRecharge(m.input);
    expect(m.reads()).toBeGreaterThan(0);
  });
  it('a low vital a kit can heal never reads the families', () => {
    const kit: PlanItem = { guid: 77, name: 'Healing Kit', ints: { [PropertyInt.Structure]: 5, [PropertyInt.BoostValue]: 100, [PropertyInt.BoosterEnum]: 2, [PropertyInt.ItemUseable]: 0x10000 }, floats: { [PropertyFloat.HealkitMod]: 1.1 } };
    const m = make({ stance: 'peace', skills: [...SK, { id: SkillId.Healing, name: 'Healing', training: 'specialized', base: 300, buffed: 300 }], vitals: { health: { cur: 60, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } }, consumables: [kit] });
    expect(planRecharge(m.input)).toMatchObject({ kind: 'use', item: { guid: 77 } });
    expect(m.reads()).toBe(0); // the kit row comes before every row that ranks a spell
  });
  it('a fellow below the helper level with DoHelp on: read', () => {
    const fellow = { guid: 5, name: 'Pal', distance: 3, health: { cur: 10, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } };
    const m = make({ fellows: [fellow] });
    planRecharge(m.input);
    expect(m.reads()).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

/** Only the runs that sent something are listed; every other run of the grid sent nothing. From origin/main a044a692. */
const GRID_NONEMPTY: Record<string, string[]> = {
  '74/100/100 caster peace': ['mode magic', 'cast 1157 self'],
  '74/100/100 caster magic': ['cast 1157 self'],
  '40/100/100 caster peace': ['mode magic', 'cast 1157 self'],
  '40/100/100 caster magic': ['cast 1157 self'],
  '14/100/100 caster peace': ['mode magic', 'cast 1157 self'],
  '14/100/100 caster magic': ['cast 1157 self'],
  '100/49/100 caster peace': ['mode magic', 'cast 1177 self'],
  '100/49/100 caster magic': ['cast 1177 self'],
  '100/100/49 caster peace': ['mode magic', 'cast 1676 self'],
  '100/100/49 caster magic': ['cast 1676 self'],
  '100/20/20 caster peace': ['mode magic', 'cast 1177 self'],
  '100/20/20 caster magic': ['cast 1177 self'],
  '10/90/90 caster peace': ['mode magic', 'cast 1157 self'],
  '10/90/90 caster magic': ['cast 1157 self'],
  '30/30/30 caster peace': ['mode magic', 'cast 1157 self'],
  '30/30/30 caster magic': ['cast 1157 self'],
};
const gridGolden = (): GridGolden => {
  const sent: Record<string, string[]> = {};
  for (const vit of VITALS_GRID) for (const caster of [true, false]) for (const mode of ['peace', 'magic']) { const k = label(vit, caster, mode); sent[k] = GRID_NONEMPTY[k] ?? []; }
  return { sent };
};

describe('the routine over the small synthetic spell table (no DATs: runs everywhere)', () => { defineGrid(() => ({ spells: new Map(SMALL.spells) }), gridGolden()); });

describe.skipIf(!haveDat)('the routine over the real end-of-retail spell table (DATs needed: skipped without them)', () => {
  let real: Table;
  beforeAll(async () => { real = await loadRealTable(); });
  defineGrid(() => ({ spells: new Map(real.spells) }), gridGolden());
});
