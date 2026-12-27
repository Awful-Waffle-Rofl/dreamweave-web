/**
 * DreamWeave auto-play Loot (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md, "Filters" and "Salvage
 * rules"): VTank requirements that never matched. Decal's key 218103808 is the item's weenie class id (it read the item
 * type), VTClassic's buffed-value requirements 2000 / 2001 / 2003 / 2005 / 2006 / 2008 are computed as VTClassic's
 * ComputedItemInfo.cs computes them, a pattern JavaScript cannot compile never throws, and the loot assist leaves a
 * Salvage rule's item when no Ust is carried. Every filter here is written by hand for the test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_MODULES_OFF, ROUTINE_SCHEMA_VERSION, explainProfile, exportUtl, parseUtlFile, utlToLoot, validateRoutineDoc, type LootRule, type RoutineProfile,
} from '../packages/shared/src/routines/index.ts';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { lootRuleFor, needsExamination, type ItemProps } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { lootAssistSettings } from '../packages/renderer/src/agent/macro/assist.ts';
import { lootExtraLines } from '../packages/renderer/src/ui/automation/AutomationPanel.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

/** One requirement: its type and data lines. */
type Req = [type: number, ...lines: string[]];
/** A version 1 .utl with these Keep (action 1) rules, as VTClassic writes one. */
function utl(...rules: Array<{ name: string; action?: number; keep?: number; reqs: Req[] }>): string {
  let out = `UTL\r\n1\r\n${rules.length}\r\n`;
  for (const r of rules) {
    const action = r.action ?? 1;
    out += `${r.name}\r\n\r\n${['0', String(action), ...r.reqs.map((q) => String(q[0]))].join(';')}\r\n`;
    if (action === 10) out += `${r.keep ?? 1}\r\n`;
    for (const [, ...lines] of r.reqs) {
      const data = lines.map((l) => `${l}\r\n`).join('');
      out += `${data.length}\r\n${data}`;
    }
  }
  return out;
}
const load = (text: string) => utlToLoot(parseUtlFile(text).rules);
/** Export the rules and import the export. */
const reimport = (rules: LootRule[]) => load(exportUtl('test', rules).text);

const CLASS = '218103808';
/** What a saved routine holding these loot rules is refused for. */
const refusals = (loot: LootRule[]) => validateRoutineDoc({
  schemaVersion: ROUTINE_SCHEMA_VERSION, account: 'a', server: 's',
  profiles: [{ name: 'x', modules: { ...ALL_MODULES_OFF, looting: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot, buffSets: [], routes: [] }],
});

describe('Decal key 218103808 is the weenie class id', () => {
  const text = utl(
    { name: 'is', reqs: [[12, '4242', CLASS]] },
    { name: 'band', reqs: [[3, '5000', CLASS], [2, '5010', CLASS]] },
    { name: 'not', reqs: [[13, '4242', CLASS]] },
  );
  const { value: rules, problems } = load(text);
  const which = (wcid?: number): string | undefined => lootRuleFor(rules, { name: 'Token', ...(wcid !== undefined ? { wcid } : {}) })?.label;

  it('imports with no problem, as class-id tests', () => {
    expect(problems).toEqual([]);
    expect(rules.map((r) => r.match.props)).toEqual([
      [{ kind: 'wcid', key: 0, op: 'eq', value: 4242 }],
      [{ kind: 'wcid', key: 0, op: 'ge', value: 5000 }, { kind: 'wcid', key: 0, op: 'le', value: 5010 }],
      [{ kind: 'wcid', key: 0, op: 'ne', value: 4242 }],
    ]);
  });

  it('==, !=, and a <= with a >= on one rule, against the item\'s class id', () => {
    expect(which(4242)).toBe('is');
    expect(which(5000)).toBe('band');
    expect(which(5010)).toBe('band');
    expect(which(4999)).toBe('not');
    expect(which(5011)).toBe('not');
  });

  it('an item with no known class id matches none of them, != included', () => {
    expect(which()).toBeUndefined();
  });

  it('a class-id rule asks for no examination; with a value test too, only the right class is examined', () => {
    expect(needsExamination(rules, { name: 'Token', type: 'Misc', wcid: 4242 })).toBe(false);
    expect(needsExamination(rules, { name: 'Token', type: 'Misc' })).toBe(false);
    const rich = load(utl({ name: 'rich', reqs: [[12, '4242', CLASS], [3, '100', '19']] })).value;
    expect(needsExamination(rich, { name: 'Token', type: 'Misc', wcid: 4242 })).toBe(true);
    expect(needsExamination(rich, { name: 'Token', type: 'Misc', wcid: 4243 })).toBe(false);
    expect(lootRuleFor(rich, { name: 'Token', wcid: 4242, value: 100 })?.label).toBe('rich');
    expect(lootRuleFor(rich, { name: 'Token', wcid: 4243, value: 100 })).toBeNull();
  });

  it('export writes key 218103808 again, and its import equals the first', () => {
    const file = exportUtl('test', rules);
    expect(file.problems).toEqual([]);
    expect(file.text.split('\r\n').filter((l) => l === CLASS)).toHaveLength(4);
    expect(reimport(rules).value).toEqual(rules);
  });

  it('the automation panel names the test a class id test', () => {
    expect(lootExtraLines(rules[0]!.match).map((l) => l.text)).toEqual(['Class id is 4242']);
  });

  it('a saved routine keeps them', () => {
    expect(refusals(rules)).toEqual([]);
    expect(refusals([{ action: 'keep', match: { props: [{ kind: 'wcid', key: 0, op: 'match', value: 'x' }] } }])).toHaveLength(1);
    expect(refusals([{ action: 'keep', match: { buffed: [{ type: 2000, args: [] }] } }])).toHaveLength(1);
  });
});

const MELEE = 'Melee Weapon';
const MISSILE = 'Missile Weapon';
/** An examined item's tables (spell ids are the item's own spell book). */
const examined = (p: ItemProps): ItemProps => ({ int: {}, float: {}, spells: [], spellIds: [], ...p });
const matches = (reqs: Req[], type: string, props?: ItemProps): boolean => {
  const { value, problems } = load(utl({ name: 'b', reqs }));
  expect(problems).toEqual([]);
  return lootRuleFor(value, { name: 'Thing', type, ...(props ? { props } : {}) }) !== null;
};

describe('VTClassic buffed values (ComputedItemInfo.cs)', () => {
  // GetBuffedLogValueKey(MaxDamage) = 50 + Major Blood Thirst's 4 = 54 (Blood Drinker VI, 1616, has no bonus: nothing).
  // BuffedMedianDamageGE (LootRules.cs): min = 54 - 0.5 * 54 = 27, (27 + 54) / 2 = 40.5.
  // VTClassic never takes an active enchantment back off (1616 is in activeSpellIds too; Mag-Tools' helper would give 34 max).
  const sword = { ...examined({ int: { 44: 50 }, float: { 22: 0.5 }, spellIds: [2586, 1616] }), activeSpellIds: [1616] } as ItemProps;

  it('2000, buffed median damage: melee and missile weapons only', () => {
    expect(matches([[2000, '40.5']], MELEE, sword)).toBe(true);
    expect(matches([[2000, '40.6']], MELEE, sword)).toBe(false);
    expect(matches([[2000, '40,5']], MISSILE, sword)).toBe(true);
    expect(matches([[2000, '40.5']], 'Armor', sword)).toBe(false);
    expect(matches([[2000, '40.5']], MELEE)).toBe(false);
  });

  // BuffedMissileDamage = MaxDamage (10 + Epic Blood Thirst's 7 = 17) + ((2.5 - 1) * 100) / 3 (= 50) + ElementalDmgBonus 5 = 72.
  const bow = examined({ int: { 44: 10, 204: 5 }, float: { 63: 2.5 }, spellIds: [4661] });

  it('2001, buffed missile damage: missile weapons only; a missing damage mod reads 0, as VTClassic\'s does', () => {
    expect(matches([[2001, '72']], MISSILE, bow)).toBe(true);
    expect(matches([[2001, '72.1']], MISSILE, bow)).toBe(false);
    expect(matches([[2001, '72']], MELEE, bow)).toBe(false);
    // 17 + ((0 - 1) * 100) / 3 + 5 = -11.33.
    expect(matches([[2001, '-11.4']], MISSILE, examined({ int: { 44: 10, 204: 5 }, spellIds: [4661] }))).toBe(true);
    expect(matches([[2001, '-11.3']], MISSILE, examined({ int: { 44: 10, 204: 5 }, spellIds: [4661] }))).toBe(false);
    expect(matches([[2001, '72']], MISSILE)).toBe(false);
  });

  it('2003, a buffed int property: the cantrip\'s bonus, and no bonus on a property the item lacks', () => {
    // MaxDamage (key 218103842): 50 + 4 = 54.
    expect(matches([[2003, '54', '218103842']], MELEE, sword)).toBe(true);
    expect(matches([[2003, '55', '218103842']], MELEE, sword)).toBe(false);
    // ArmorLevel (key 28): 200 + Epic Impenetrability's 60 = 260.
    const coat = examined({ int: { 28: 200 }, spellIds: [4667] });
    expect(matches([[2003, '260', '28']], 'Armor', coat)).toBe(true);
    expect(matches([[2003, '261', '28']], 'Armor', coat)).toBe(false);
    expect(matches([[2003, '1', '28']], 'Armor', examined({ spellIds: [4667] }))).toBe(false);
    expect(matches([[2003, '1', '28']], 'Armor')).toBe(false);
  });

  it('2005, a buffed float property: compared as floats; Hermetic Link multiplies', () => {
    // AttackBonus (key 167772172, PropertyFloat 62): 1.10 + Epic Heart Thirst's 0.07 = 1.17.
    const atk = examined({ float: { 62: 1.1 }, spellIds: [4666] });
    expect(matches([[2005, '1.17', '167772172']], MELEE, atk)).toBe(true);
    expect(matches([[2005, '1.18', '167772172']], MELEE, atk)).toBe(false);
    // VTClassic casts both sides to float: a limit above 1.17 by less than a float can hold still matches.
    expect(matches([[2005, '1.17000001', '167772172']], MELEE, atk)).toBe(true);
    // ManaCBonus (key 144): 0.1 * Epic Hermetic Link's 1.25 = 0.125.
    const wand = examined({ float: { 144: 0.1 }, spellIds: [6086] });
    expect(matches([[2005, '0.125', '144']], 'Caster', wand)).toBe(true);
    expect(matches([[2005, '0.126', '144']], 'Caster', wand)).toBe(false);
    expect(matches([[2005, '1', '152']], 'Caster', examined({}))).toBe(false);
    expect(matches([[2005, '0.125', '144']], 'Caster')).toBe(false);
  });

  // CalcedBuffedTinkedDamage: max 36 + 4 = 40, variance 0.5, material set, 8 tinks done, no imbue: 10 - 8 - 1 = 1 left.
  // Iron DoT(65, 0.5) = 65 * (0.9 * 1.5 / 2 + 0.2) = 56.875; granite DoT(64, 0.4) = 64 * (0.9 * 1.6 / 2 + 0.2) = 58.88. Granite wins.
  const blade = examined({ int: { 44: 36, 131: 61, 171: 8 }, float: { 22: 0.5 }, spellIds: [2586] });

  it('2006, buffed tinked damage: the tinks left, iron or granite, under +24 Blood Drinker', () => {
    expect(matches([[2006, '58.87']], MELEE, blade)).toBe(true);
    expect(matches([[2006, '58.89']], MELEE, blade)).toBe(false);
    // Not loot generated (no material): no tinks, DoT(64, 0.5) = 56.
    const quest = examined({ int: { 44: 40, 171: 8 }, float: { 22: 0.5 } });
    expect(matches([[2006, '55.9']], MELEE, quest)).toBe(true);
    expect(matches([[2006, '56.1']], MELEE, quest)).toBe(false);
    expect(matches([[2006, '1']], 'Armor', blade)).toBe(false);
    expect(matches([[2006, '1']], MELEE)).toBe(false);
  });

  // CanReachTargetValues: 10 - 6 - 1 = 3 tinks. Melee defense 1.00 takes two (.01 each) to reach 1.02, the third goes to damage:
  // DoT(64, 0.4) = 58.88, as above. Attack 1.2 already meets its target.
  const axe = examined({ int: { 44: 40, 131: 61, 171: 6 }, float: { 22: 0.5, 29: 1.0, 62: 1.2 } });

  it('2008, the tinked target for melee: defense first, then attack, then damage', () => {
    expect(matches([[2008, '58.87', '1.02', '1.2']], MELEE, axe)).toBe(true);
    expect(matches([[2008, '58.89', '1.02', '1.2']], MELEE, axe)).toBe(false);
    // One tink to attack instead of damage: DoT(64, 0.5) = 56.
    expect(matches([[2008, '55.9', '1.02', '1.21']], MELEE, axe)).toBe(true);
    expect(matches([[2008, '56.1', '1.02', '1.21']], MELEE, axe)).toBe(false);
    // Four tinks of defense are wanted and there are three.
    expect(matches([[2008, '1', '1.04', '1.2']], MELEE, axe)).toBe(false);
    expect(matches([[2008, '58.87', '1.02', '1.2']], MISSILE, axe)).toBe(false);
    expect(matches([[2008, '58.87', '1.02', '1.2']], MELEE)).toBe(false);
  });

  it('a buffed rule asks for an examination, and export and import give the same rule', () => {
    const reqs: Req[] = [
      [2000, '40.5'], [2001, '72'], [2003, '54', '218103842'], [2005, '1.17', '167772172'], [2006, '58.87'], [2008, '58.87', '1.02', '1.2'],
    ];
    const { value, problems } = load(utl(...reqs.map((q) => ({ name: `t${q[0]}`, reqs: [q] }))));
    expect(problems).toEqual([]);
    expect(value.map((r) => r.match.buffed)).toEqual(reqs.map(([type, ...lines]) => [{ type, args: lines.map(Number) }]));
    for (const r of value) expect(needsExamination([r], { name: 'Thing', type: MELEE })).toBe(true);
    const file = exportUtl('test', value);
    expect(file.problems).toEqual([]);
    expect(reimport(value).value).toEqual(value);
    expect(refusals(value)).toEqual([]);
  });

  it('a buffed value on a key with no property here stays unusable, and is written back', () => {
    const { value, problems } = load(utl({ name: 'odd', reqs: [[2003, '5', '218103999']] }));
    expect(problems).toHaveLength(1);
    expect(value[0]!.match.unsupported).toContain('218103999');
    expect(reimport(value).value[0]!.match).toEqual(value[0]!.match);
  });
});

describe('a pattern JavaScript cannot compile never throws', () => {
  it('(?i) at the start is translated; any other bad pattern is unusable and counted, and the rules after it work', () => {
    const { value, problems } = load(utl(
      { name: 'dotnet', reqs: [[1, '(?i)sword', '1']] },
      { name: 'bad name', reqs: [[1, '[', '1']] },
      { name: 'bad spell', reqs: [[0, '(?\'n\'a)']] },
      { name: 'bad spell 2', reqs: [[9, 'Blood', '(', '1']] },
      { name: 'bad string', reqs: [[1, ')', '7']] },
      { name: 'one good one bad', reqs: [[1, 'Iron', '1'], [1, '+', '1']] },
      // Compiles in JavaScript, and would match the letter A: .NET's anchor.
      { name: 'dotnet anchor', reqs: [[1, '\\AIron', '1']] },
      { name: 'after', reqs: [[1, 'Shield', '1']] },
    ));
    expect(problems).toHaveLength(6);
    expect(value.map((r) => !!r.match.unsupported)).toEqual([false, true, true, true, true, true, true, false]);
    const item = { name: 'Iron Sword', type: MELEE, props: examined({ spells: ['Blood Drinker I'], string: { 7: 'x' } }) };
    expect(lootRuleFor(value, item)?.label).toBe('dotnet');
    expect(lootRuleFor(value, { ...item, name: 'Iron Shield' })?.label).toBe('after');
    expect(lootRuleFor(value, { ...item, name: 'AIron' })).toBeNull();
    // The requirement goes back into an export as it was, and a saved routine is not refused for it.
    expect(reimport(value).value[1]!.match.unsupported).toBe(value[1]!.match.unsupported);
    expect(refusals(value)).toEqual([]);
  });

  it('a rule from elsewhere with a bad pattern matches nothing, its exclusion included, and the next rule is tried', () => {
    const rules: LootRule[] = [
      { label: 'name', action: 'keep', match: { name: '[' } },
      { label: 'spell', action: 'keep', match: { spells: { match: '[', count: 1 } } },
      { label: 'exclude', action: 'salvage', match: { spells: { match: 'Blood', notMatch: '[', count: 1 } } },
      { label: 'more', action: 'keep', match: { moreSpells: [{ match: '(', count: 1 }] } },
      { label: 'string', action: 'keep', match: { props: [{ kind: 'string', key: 1, op: 'match', value: '[' }] } },
      { label: 'appraisal', action: 'keep', match: { appraisal: '[' } },
      { label: 'good', action: 'keep', match: { name: 'Sword' } },
    ];
    const item = { name: 'Iron Sword', appraisal: 'x', props: examined({ spells: ['Blood Drinker I'], string: { 1: 'Iron Sword' } }) };
    expect(lootRuleFor(rules, item)?.label).toBe('good');
    expect(() => needsExamination(rules, { name: 'Iron Sword', type: MELEE })).not.toThrow();
  });
});

describe('the loot pass: class ids from the open container, and Salvage without an Ust', () => {
  const CORPSE = 0x80005001;
  const COIN = 0x80005011;
  const IRON = 0x80005012;
  const UST = 0x50000090;
  afterEach(() => vi.useRealTimers());

  async function loot(rules: LootRule[], opts: { assist?: boolean; ust?: boolean; carried?: Array<Record<string, unknown>>; idOnObject?: boolean; ironSpells?: number[]; carriedSpells?: Record<number, number[]> } = {}) {
    vi.useFakeTimers();
    const host = new FakeHost();
    (host as AgentHost).salvage = () => true;
    const api = new AgentApi(host);
    if (opts.ust) host.inv.push({ guid: UST, name: 'Ust', where: 'main pack', itemType: 0x20000000, wcid: 20646 } as never);
    for (const c of opts.carried ?? []) host.inv.push(c as never);
    const items = [{ guid: COIN, name: 'Token', itemType: 0x80, wcid: 4242 }, { guid: IRON, name: 'Iron Sword', itemType: 0x1, wcid: 301 }];
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      host.inv.push({ guid: g, name: items.find((i) => i.guid === g)!.name, where: 'main pack' } as never);
      if (host.container) host.container.items = host.container.items.filter((x) => x.guid !== g);
      return true;
    };
    // What the server's examination of the sword says, as the host hands it over: property tables and the spell book by id.
    if (opts.ironSpells) {
      host.appraisals.set(COIN, 'Token');
      host.appraisals.set(IRON, 'Iron Sword');
      host.appraisalDatas.set(IRON, { int: { 44: 50 }, float: { 22: 0.5 }, string: {}, bool: {}, did: {}, spells: [], spellIds: opts.ironSpells });
    }
    // What the examination of a carried item says, once it is asked for.
    for (const [guid, spellIds] of Object.entries(opts.carriedSpells ?? {})) {
      host.appraisals.set(Number(guid), 'Old Sword');
      host.appraisalDatas.set(Number(guid), { int: { 44: 50 }, float: { 22: 0.5 }, string: {}, bool: {}, did: {}, spells: [], spellIds });
    }
    api.routine.start({
      name: 'p', modules: { ...ALL_MODULES_OFF, looting: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: rules, buffSets: [], routes: [],
    });
    if (opts.assist !== undefined) for (const [k, v] of Object.entries(lootAssistSettings(opts.assist))) api.routine.setSetting(k, v);
    host.add({ guid: CORPSE, name: 'Corpse of Drudge', objectDescFlags: 0x2000, x: 80, y: 21 });
    // Where the listing has no class id, an item the client also holds as an object gives it.
    if (opts.idOnObject) for (const it of items) host.add({ ...it, cell: 0 });
    host.container = { guid: CORPSE, items: opts.idOnObject ? items.map(({ wcid: _, ...it }) => it) : items };
    host.target = CORPSE;
    expect(api.routine.lootThis().ok).toBe(true);
    for (let i = 0; i < 150; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    api.routine.stop();
    const taken = (g: number): boolean => host.sent.includes(`pickup ${g.toString(16)}`);
    return { host, token: taken(COIN), iron: taken(IRON) };
  }

  it('a class-id rule takes the corpse\'s item by the listing\'s class id, with no examination', async () => {
    const r = await loot(load(utl({ name: 'tokens', reqs: [[12, '4242', CLASS]] })).value);
    expect(r.token).toBe(true);
    expect(r.iron).toBe(false);
    expect(r.host.appraiseCalls).toEqual([]);
  });

  it('the class id of a known object stands in for one the listing lacks', async () => {
    const r = await loot(load(utl({ name: 'tokens', reqs: [[12, '4242', CLASS]] })).value, { idOnObject: true });
    expect(r.token).toBe(true);
    expect(r.iron).toBe(false);
  });

  it('keep up to N of a class id counts the ones carried', async () => {
    const rules = load(utl({ name: 'two tokens', action: 10, keep: 2, reqs: [[12, '4242', CLASS]] })).value;
    const carried = (stack: number) => [{ guid: 0x80005099, name: 'Token', where: 'main pack', wcid: 4242, stack }];
    expect((await loot(rules, { carried: carried(1) })).token).toBe(true);
    expect((await loot(rules, { carried: carried(2) })).token).toBe(false);
  });

  it('a buffed rule reads the cantrips of the examination the engine receives', async () => {
    // (27 + 54) / 2 = 40.5 with Major Blood Thirst's +4; 37.5 without it.
    const rules = load(utl({ name: 'swords', reqs: [[2000, '40.5']] })).value;
    expect((await loot(rules, { ironSpells: [2586] })).iron).toBe(true);
    expect((await loot(rules, { ironSpells: [] })).iron).toBe(false);
  });

  describe('keep up to N reads what is carried with its examination', () => {
    const OLD = 0x80005098;
    const carried = [{ guid: OLD, name: 'Old Sword', type: 'Melee Weapon', where: 'main pack' }];
    // 40.5 with Major Blood Thirst (2586), 37.5 without.
    const one = load(utl({ name: 'one sword', action: 10, keep: 1, reqs: [[2000, '40.5']] })).value;

    it('a carried item that qualifies is examined first and fills the count', async () => {
      const r = await loot(one, { carried, ironSpells: [2586], carriedSpells: { [OLD]: [2586] } });
      expect(r.iron).toBe(false);
      expect(r.host.appraiseCalls.map((c) => c.guid)).toContain(OLD);
    });

    it('one that does not qualify leaves room', async () => {
      expect((await loot(one, { carried, ironSpells: [2586], carriedSpells: { [OLD]: [] } })).iron).toBe(true);
    });

    it('nothing is taken under the rule while a carried item has not answered', async () => {
      const r = await loot(one, { carried, ironSpells: [2586] });
      expect(r.host.appraiseCalls.map((c) => c.guid)).toContain(OLD);
      expect(r.iron).toBe(false);
    });

    it('a property rule counts the carried item\'s properties', async () => {
      const rules: LootRule[] = [{ action: 'keep-up-to', count: 1, match: { props: [{ kind: 'int', key: 44, op: 'ge', value: 50 }] } }];
      expect((await loot(rules, { carried, ironSpells: [], carriedSpells: { [OLD]: [] } })).iron).toBe(false);
    });

    it('a carried item with no type label is read all the same', async () => {
      const rules: LootRule[] = [{ action: 'keep-up-to', count: 1, match: { props: [{ kind: 'int', key: 44, op: 'ge', value: 50 }] } }];
      const bare = [{ guid: OLD, name: 'Old Sword', where: 'main pack' }];
      expect((await loot(rules, { carried: bare, ironSpells: [], carriedSpells: { [OLD]: [] } })).iron).toBe(false);
    });

    it('a carried item the rule cannot mean is not examined', async () => {
      const rules: LootRule[] = [{ action: 'keep-up-to', count: 1, match: { name: '^Iron', buffed: [{ type: 2000, args: [40.5] }] } }];
      const r = await loot(rules, { carried, ironSpells: [2586] });
      expect(r.iron).toBe(true);
      expect(r.host.appraiseCalls.map((c) => c.guid)).not.toContain(OLD);
    });
  });

  const salvage: LootRule[] = [
    { label: 'Iron', action: 'salvage', match: { name: '^Iron' } },
    { label: 'Everything', action: 'keep', match: {} },
  ];

  it('the loot assist with no Ust leaves a Salvage item, and no later rule takes it', async () => {
    const r = await loot(salvage, { assist: true });
    expect(r.iron).toBe(false);
    expect(r.token).toBe(true);
  });

  it('with an Ust it is taken; with the assist off it is taken as before', async () => {
    expect((await loot(salvage, { assist: true, ust: true })).iron).toBe(true);
    expect((await loot(salvage, { assist: false })).iron).toBe(true);
    expect((await loot(salvage)).iron).toBe(true);
  });
});

describe('the Task 4 review', () => {
  const SWORD = { name: 'Iron Sword', type: MELEE };

  it('(?i) is kept as written: it matches here, and the export still says it for VTank', () => {
    const { value, problems } = load(utl(
      { name: 'name', reqs: [[1, '(?i)sword', '1']] },
      { name: 'two names', reqs: [[1, '(?i)sword', '1'], [1, '(?i)iron', '1']] },
      { name: 'spell', reqs: [[0, '(?i)blood']] },
      { name: 'spell not', reqs: [[9, '(?i)drinker', '(?i)ward', '1']] },
      { name: 'string', reqs: [[1, '(?i)gran', '7']] },
    ));
    expect(problems).toEqual([]);
    const text = exportUtl('t', value).text;
    for (const p of ['(?i)sword', '(?i)iron', '(?i)blood', '(?i)drinker', '(?i)ward', '(?i)gran']) expect(text).toContain(`${p}\r\n`);
    const item = { ...SWORD, props: examined({ spells: ['Blood Drinker I'], string: { 7: 'Granite' } }) };
    for (const rule of value) expect(lootRuleFor([rule], item)?.label).toBe(rule.label);
    expect(lootRuleFor([value[1]!], { ...item, name: 'Gold Sword' })).toBeNull();
    expect(refusals(value)).toEqual([]);
  });

  it('a buffed rule shows in the requirement list and the explainer', () => {
    const rules = load(utl(
      { name: 'b', reqs: [[2000, '40.5'], [2001, '70'], [2003, '20', '218103842'], [2006, '50'], [2008, '55', '1.02', '1.2']] },
    )).value;
    const lines = lootExtraLines(rules[0]!.match);
    expect(lines.map((l) => [l.key, l.index])).toEqual([0, 1, 2, 3, 4].map((i) => ['buffed', i]));
    for (const [i, want] of ['40.5', '70', '20', '50', '55'].entries()) expect(lines[i]!.text).toMatch(new RegExp(`^Buffed .*\\b${want.replace('.', '\\.')}\\b`));
    const text = explainProfile({ name: 'x', modules: { ...ALL_MODULES_OFF }, initialState: 'D', states: [{ name: 'D', rules: [] }], loot: rules, buffSets: [], routes: [] });
    expect(text).toContain('5 buffed-value tests');
    expect(text).not.toContain('anything');
  });

  it('a flag test or a negative value on the class id is kept as untestable, and the routine saves', () => {
    const { value } = load(utl({ name: 'flag', reqs: [[11, '4', CLASS]] }, { name: 'negative', reqs: [[13, '-1', CLASS]] }));
    expect(value.map((r) => [!!r.match.unsupported, r.match.props])).toEqual([[true, undefined], [true, undefined]]);
    expect(refusals(value)).toEqual([]);
    expect(reimport(value).value.map((r) => r.match.unsupported)).toEqual(value.map((r) => r.match.unsupported));
  });

  it('a file whose reader lost its place is damaged, not a rule with no action', () => {
    // The first requirement's block holds a line its type does not read.
    const text = 'UTL\r\n1\r\n2\r\nfirst\r\n\r\n0;1;1\r\n17\r\nSword\r\n1\r\nextra\r\nsecond\r\n\r\n0;1;1\r\n10\r\nShield\r\n1\r\n';
    expect(() => parseUtlFile(text)).toThrow();
  });

  it('/vt testitem and the vendor step know an item\'s class id', async () => {
    const rules: LootRule[] = [
      { label: 'token', action: 'keep', match: { props: [{ kind: 'wcid', key: 0, op: 'eq', value: 4242 }] } },
      { label: 'junk', action: 'sell', match: { valueAtLeast: 100 } },
    ];
    vi.useFakeTimers();
    try {
      const host = new FakeHost();
      const api = new AgentApi(host);
      host.inv.push({ guid: 0x80005097, name: 'Token', where: 'main pack', wcid: 4242, value: 500 } as never);
      for (const g of [0x80005097, 0x80005096]) host.appraisals.set(g, 'Token');
      host.target = 0x80005097;
      const carried = api.routine.testItem(rules);
      for (let i = 0; i < 40; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      expect((await carried).join(' ')).toContain('token');
      host.container = { guid: 0x80005001, items: [{ guid: 0x80005096, name: 'Token', itemType: 0x80, wcid: 4242 }] };
      host.target = 0x80005096;
      const lying = api.routine.testItem(rules);
      for (let i = 0; i < 40; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      expect((await lying).join(' ')).toContain('token');

      const sell = vi.spyOn(api, 'sell').mockResolvedValue({ ok: true, message: '' });
      host.container = null;
      host.vendorOpen = { name: 'Shopkeeper', guid: 1, currency: 'Pyreal', items: [] };
      // Something the vendor step must sell, so "the token was not sold" is not the step never running.
      host.inv.push({ guid: 0x80005095, name: 'Junk', where: 'main pack', wcid: 9, value: 500 } as never);
      api.routine.start({ name: 'p', modules: { ...ALL_MODULES_OFF, inventory: true }, initialState: 'D', states: [{ name: 'D', rules: [{ when: [{ kind: 'vendor-open' }], do: [{ kind: 'sell-by-loot-rules', vendor: '' }, { kind: 'stop' }] }] }], loot: rules, buffSets: [], routes: [] });
      for (let i = 0; i < 40; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      api.routine.stop();
      expect(sell.mock.calls.map((c) => c[0])).toEqual([0x80005095]);
    } finally { vi.useRealTimers(); }
  });
});
