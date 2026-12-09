/**
 * Auto-play turn-on hitch, fix C: the macro's spell-family tables are built when something first reads them.
 *
 * VtMacro.families() built three tables from the whole spell table in one synchronous block the first time `decide` ran:
 * buildBuffFamilies (about 17 of the ~20 ms, cold, measured in Node over the real 6266-spell table), buildRechargeFamilies
 * and buildCombatFamilies (about 2 and 1.5 ms). Auto-play runs with EnableBuffing off, and buffStep returns before it reads
 * the buff table, so that table is now built only for a buffing run (or a forced buff round). Nothing else about the macro
 * may change:
 *   - the tables a planner is handed are the tables the eager build made (pinned below as hashes of their serialization,
 *     with every Map and Set in iteration order, taken from the code BEFORE the change, origin/main 26b33406, through the
 *     same private `families()` / `fam` path);
 *   - the decisions are the same (the actions sent over 3 s of the real routine in four scenarios, pinned from the same code);
 *   - the skill names the buff table resolves skills by are the ones that stood when the table was first seen, even if the
 *     table is read later;
 *   - a different spell table object rebuilds, the same object does not.
 *
 * The three builders are wrapped (not replaced) to count what they were called with.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const calls = vi.hoisted(() => ({ buff: [] as unknown[][], recharge: [] as unknown[][], combat: [] as unknown[][] }));
vi.mock('../packages/renderer/src/agent/macro/buffPlan.ts', async (orig) => {
  const m = await orig<typeof import('../packages/renderer/src/agent/macro/buffPlan.ts')>();
  return { ...m, buildBuffFamilies: (...a: Parameters<typeof m.buildBuffFamilies>) => { calls.buff.push(a); return m.buildBuffFamilies(...a); } };
});
vi.mock('../packages/renderer/src/agent/macro/rechargePlan.ts', async (orig) => {
  const m = await orig<typeof import('../packages/renderer/src/agent/macro/rechargePlan.ts')>();
  return { ...m, buildRechargeFamilies: (...a: Parameters<typeof m.buildRechargeFamilies>) => { calls.recharge.push(a); return m.buildRechargeFamilies(...a); } };
});
vi.mock('../packages/renderer/src/agent/macro/combatPlan.ts', async (orig) => {
  const m = await orig<typeof import('../packages/renderer/src/agent/macro/combatPlan.ts')>();
  return { ...m, buildCombatFamilies: (...a: Parameters<typeof m.buildCombatFamilies>) => { calls.combat.push(a); return m.buildCombatFamilies(...a); } };
});

type Table = { spells: Map<number, { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration?: number; baseMana?: number }> };
const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };

const fnv = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
/** Every Map and Set as an entry list in iteration order, so a changed order is a changed string. */
const ser = (v: unknown): string => JSON.stringify(v, (_k, x) => (x instanceof Map ? { map: [...x] } : x instanceof Set ? { set: [...x] } : x));
const reset = (): void => { calls.buff.length = 0; calls.recharge.length = 0; calls.combat.length = 0; };
const counts = (): [number, number, number] => [calls.buff.length, calls.recharge.length, calls.combat.length];

interface Fams { buff: unknown; recharge: unknown; combat: unknown }
/** The macro's own private path to its tables, the one every planner is fed from. */
const familiesOf = (m: VtMacro): Fams | null => (m as unknown as { families(): Fams | null }).families();

const SKILLS = [
  { id: 33, name: 'Life Magic', training: 'trained' as const, base: 100, buffed: 100 },
  { id: 34, name: 'War Magic', training: 'trained' as const, base: 100, buffed: 100 },
  { id: 31, name: 'Creature Enchantment', training: 'trained' as const, base: 100, buffed: 100 },
];

/**
 * A small table made of the real end-of-retail rows of the spells the scenarios use (ids, names, descriptions, schools,
 * categories, bitfields, mana and power as the DAT has them) plus two more buff rows, so every family table is
 * non-trivial and the routine does the same things it does over the full table, with no DATs.
 */
const SMALL: Table = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: 'Shoots a bolt of flame at the target.  The bolt does 16-31 points of fire damage to the first thing it hits.', category: 121, school: 1, bitfield: 3, power: 1, baseMana: 5 }],
    [6, { name: 'Heal Self I', desc: 'Restores 10-25 points of the caster\'s Health.', category: 67, school: 2, bitfield: 12, power: 1, baseMana: 15 }],
    [2, { name: 'Strength Self I', desc: 'Increases the caster\'s Strength by 10 points.', category: 1, school: 4, bitfield: 16396, power: 1, duration: 1800, baseMana: 15 }],
    [3, { name: 'Strength Self II', desc: 'Increases the caster\'s Strength by 20 points.', category: 1, school: 4, bitfield: 16396, power: 2, duration: 1800, baseMana: 20 }],
    [1309, { name: 'Life Magic Mastery Self I', desc: 'Increases the caster\'s Life Magic skill by 10 points.', category: 33, school: 4, bitfield: 16396, power: 1, duration: 1800, baseMana: 10 }],
    [25, { name: 'Imperil Other I', desc: 'Decreases the target\'s natural armor by 20 points.', category: 116, school: 2, bitfield: 19, power: 25, duration: 60, baseMana: 10 }],
  ]),
};

describe('VtMacro families: built when first read, from the table and skills seen when the table was first seen', () => {
  let host: FakeHost;
  let api: AgentApi;
  let skills: typeof SKILLS;
  let table: Table;
  beforeEach(() => {
    reset();
    host = new FakeHost();
    skills = SKILLS.map((s) => ({ ...s }));
    table = { spells: new Map(SMALL.spells) };
    (host as unknown as { spellTableData: () => Table | null }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => skills;
    api = new AgentApi(host);
  });
  const macro = (): VtMacro => new VtMacro(api, () => host.t);

  it('seeing the table builds nothing; each table is built by its first read and only once', () => {
    const m = macro();
    const f = familiesOf(m)!;
    expect(counts()).toEqual([0, 0, 0]);
    const recharge = f.recharge;
    expect(counts()).toEqual([0, 1, 0]);
    expect(f.recharge).toBe(recharge);
    expect(counts()).toEqual([0, 1, 0]);
    const combat = f.combat;
    expect(counts()).toEqual([0, 1, 1]);
    expect(f.combat).toBe(combat);
    const buff = f.buff;
    expect(counts()).toEqual([1, 1, 1]);
    expect(f.buff).toBe(buff);
    expect(familiesOf(m)).toBe(f); // the same table: the same tables
    expect(counts()).toEqual([1, 1, 1]);
    // each builder got the table object itself
    expect(calls.buff[0][0]).toBe(table);
    expect(calls.recharge[0][0]).toBe(table);
    expect(calls.combat[0][0]).toBe(table);
  });

  it('the buff table resolves skills by the names that stood when the table was first seen, however late it is read', () => {
    const m = macro();
    const f = familiesOf(m)!;
    skills.length = 0; // the character's skills change (or are not there yet) before anything reads the buff table
    skills.push({ id: 99, name: 'Some Other Skill', training: 'trained', base: 1, buffed: 1 });
    void f.buff;
    expect(calls.buff[0][1]).toEqual([[33, 'Life Magic'], [34, 'War Magic'], [31, 'Creature Enchantment']]);
  });

  it('a different table object rebuilds (with the skills of that moment); the same object does not; even equal content is another table', () => {
    const m = macro();
    const first = familiesOf(m)!;
    void first.recharge;
    expect(counts()).toEqual([0, 1, 0]);
    expect(familiesOf(m)).toBe(first);
    const second: Table = { spells: new Map(SMALL.spells) }; // equal content, another object
    table = second;
    skills.push({ id: 7, name: 'Run', training: 'trained', base: 1, buffed: 1 });
    const f2 = familiesOf(m)!;
    expect(f2).not.toBe(first);
    expect(counts()).toEqual([0, 1, 0]); // still unbuilt: the new table builds on its first read
    void f2.buff; void f2.recharge;
    expect(counts()).toEqual([1, 2, 0]);
    expect(calls.buff[0][0]).toBe(second);
    expect(calls.recharge[1][0]).toBe(second);
    expect(calls.buff[0][1]).toEqual([[33, 'Life Magic'], [34, 'War Magic'], [31, 'Creature Enchantment'], [7, 'Run']]);
    // back to the first object: it was dropped, so it is built again (as it always was)
    table = SMALL;
    void familiesOf(m)!.recharge;
    expect(counts()).toEqual([1, 3, 0]);
  });

  it('no table, no families: nothing built and nothing kept', () => {
    (host as unknown as { spellTableData: () => Table | null }).spellTableData = () => null;
    expect(familiesOf(macro())).toBeNull();
    expect(counts()).toEqual([0, 0, 0]);
  });

  it('the tables the planners get are the tables the eager build made (hash of the serialization, pinned from origin/main 26b33406)', () => {
    const f = familiesOf(macro())!;
    const got = { buff: fnv(ser(f.buff)), recharge: fnv(ser(f.recharge)), combat: fnv(ser(f.combat)), lens: [ser(f.buff).length, ser(f.recharge).length, ser(f.combat).length] };
    if (process.env.WALKFIX_CAPTURE) console.info(`CAPTURE_C small ${JSON.stringify(got)}`);
    expect(got).toEqual(GOLDEN_SMALL);
  });
});

/** From origin/main 26b33406, through the same `families()` path (the tables were plain properties then). */
const GOLDEN_SMALL = { buff: 3357207325, recharge: 2489271380, combat: 3140392429, lens: [436, 142, 224] };
const GOLDEN_REAL = { buff: 4206391784, recharge: 3537886142, combat: 2344850914, lens: [143492, 31029, 11358], spells: 6266 };

type Runs = Record<string, string[]>;
/** [buff, recharge, combat] builder calls per scenario with the lazy tables (the eager build made [1, 1, 1] in every one). */
type Built = Record<string, [number, number, number]>;

/** The actions the real routine sent over 3 s in each scenario, over the real table, from origin/main 26b33406. */
const GOLDEN_RUNS_REAL: Runs = {
  heal: ['mode magic', 'cast 6 self', 'cast 6 self'],
  autoplay: ['mode magic', 'cast 25 80005001', 'cast 25 80005001'],
  buffing: ['mode magic', 'cast 2 self', 'cast 2 self'],
  forced: ['mode magic', 'cast 2 self'],
};
/**
 * The recharge table is handed to planRecharge as a getter now (first-tick tables, tests/verify-macro-recharge-lazy.ts), so only
 * `heal` (a vital below its level) builds it; the other three had every vital above its level and built [x, 1, y] before.
 */
const BUILT_REAL: Built = { heal: [0, 1, 0], autoplay: [0, 0, 1], buffing: [1, 0, 0], forced: [1, 0, 0] };
/** The same four scenarios over the small synthetic table (no DATs, so CI runs them), from origin/main 26b33406. */
const GOLDEN_RUNS_SMALL: Runs = {
  heal: ['mode magic', 'cast 6 self', 'cast 6 self'],
  autoplay: ['mode magic', 'cast 25 80005001', 'cast 25 80005001'],
  buffing: ['mode magic', 'cast 2 self', 'cast 2 self'],
  forced: ['mode magic', 'cast 2 self'],
};
const BUILT_SMALL: Built = BUILT_REAL;

/**
 * The real routine (RoutineEngine + VtMacro + AgentApi over a FakeHost) in four scenarios over `getTable()`, 3 s each: the
 * actions it sends are the ones the eager build sent, in the same order, and only the tables the scenario reads are built.
 */
function defineScenarios(getTable: () => Table, golden: Runs, built: Built): void {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    reset();
    vi.useFakeTimers();
    const table = getTable();
    host = new FakeHost();
    const id = (name: string): number => { const e = [...table.spells].find(([, s]) => s.name === name); if (!e) throw new Error(`no spell ${name}`); return e[0]; };
    const known = ['Heal Self I', 'Strength Self I', 'Imperil Other I', 'Flame Bolt I'].map(id);
    host.spells = () => known.map((k) => { const s = table.spells.get(k)!; return { id: k, name: s.name, school: SCHOOLS[s.school] ?? '', level: 1, category: s.category, power: s.power, duration: s.duration ?? 0, self: !!(s.bitfield & 0x8), buff: !!(s.bitfield & 0x4) && (s.duration ?? 0) !== 0 } as never; });
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => SKILLS;
    api = new AgentApi(host);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });
  const step = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const profile = (settings: Record<string, string | number | boolean>, monsterOn: ReturnType<typeof emptyVtankData>['monsters'][number]['on'] = []): RoutineProfile => {
    const data = emptyVtankData();
    if (monsterOn.length) data.monsters[0].on = monsterOn;
    return {
      name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true },
      initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
      settings: { AttackDistance: 30, ...settings }, vtank: data,
    };
  };
  const skulker = (): void => { host.add({ guid: 0x80005001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 35 }); };
  const scenarios: Record<string, () => Promise<string[]>> = {
    heal: async () => { host.me.health.current = Math.round(host.me.health.max * 0.3); api.routine.start(profile({ EnableBuffing: false })); await step(3000); return host.sent; },
    autoplay: async () => { skulker(); api.routine.start(profile({ EnableBuffing: false, EnableLooting: false }, ['I', 'A'])); await step(3000); return host.sent; },
    buffing: async () => { api.routine.start(profile({ EnableBuffing: true })); await step(3000); return host.sent; },
    forced: async () => { api.routine.start(profile({ EnableBuffing: false })); await step(300); api.routine.forceBuff(); await step(3000); return host.sent; },
  };
  for (const name of Object.keys(scenarios)) {
    it(`${name}: the same actions in the same order as the eager build, and only the tables it reads are built`, async () => {
      const sent = await scenarios[name]();
      if (process.env.WALKFIX_CAPTURE) console.info(`CAPTURE_C run ${name} ${JSON.stringify(sent)} builds ${JSON.stringify(counts())}`);
      expect(sent).toEqual(golden[name]);
      expect(counts()).toEqual(built[name]);
    });
  }
}

describe('VtMacro actions over the small synthetic spell table (no DATs: runs everywhere)', () => {
  defineScenarios(() => SMALL, GOLDEN_RUNS_SMALL, BUILT_SMALL);
});

const haveDat = existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('VtMacro families over the real end-of-retail spell table (DATs needed: skipped without them)', () => {
  let table: Table;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
  });

  it('the tables the planners get are the tables the eager build made (hash of the serialization, pinned from origin/main 26b33406)', () => {
    reset();
    const host = new FakeHost();
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => SKILLS;
    const api = new AgentApi(host);
    const f = familiesOf(new VtMacro(api, () => host.t))!;
    const got = { buff: fnv(ser(f.buff)), recharge: fnv(ser(f.recharge)), combat: fnv(ser(f.combat)), lens: [ser(f.buff).length, ser(f.recharge).length, ser(f.combat).length], spells: table.spells.size };
    if (process.env.WALKFIX_CAPTURE) console.info(`CAPTURE_C real ${JSON.stringify(got)}`);
    expect(got).toEqual(GOLDEN_REAL);
  });

  defineScenarios(() => table, GOLDEN_RUNS_REAL, BUILT_REAL);
});
