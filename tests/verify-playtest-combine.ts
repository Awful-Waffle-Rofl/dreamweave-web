/**
 * Strict playtest, an item made by using one pack item on another: the playbook's `recipes` lists, per recipe id, either the parts of a recipe that cannot fail or
 * why it is refused. The planner acquires both parts by the routes it already has, plans a `useOn`, and keeps count of what a recipe uses up; the executor uses one
 * item on the other and reads the shard for the result. Literals here are fixtures. Pure: no browser, no shard, a simulated clock.
 */
import { describe, expect, it } from 'vitest';
import { validatePlaybook, type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type Recipe } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Action, type Plan } from '../tools/playtest/planner.ts';
import { runPlan, USE_ON_CONFIRM_MS, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const A = 101, B = 102, C = 103, D = 104, E = 105, P = 201, Q = 202, R = 203, S = 204, T = 205, NPC = 900, MOB = 901;
const NAMES: Record<number, string> = { [A]: 'Ash', [B]: 'Bone', [C]: 'Clay', [D]: 'Dust', [E]: 'Ember', [P]: 'Pole', [Q]: 'Quill', [R]: 'Rod', [S]: 'Staff', [T]: 'Totem', [NPC]: 'Smith', [MOB]: 'Rat' };
const ground: ItemSource = { kind: 'placed', landblock: '0x0001' };
const made = (recipe: number): ItemSource => ({ kind: 'recipe', recipe });
const make = (used: number, on: number, extra: Partial<Recipe> = {}): Recipe => ({ pairs: [[used, on]], toolUse: 1, targetUse: 1, makes: 1, ...extra });
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: id, done, ...extra });
const has = (w: number): Condition => ({ hasItem: w });

interface Fixture { items?: Playbook['items']; recipes?: Playbook['recipes']; partSources?: Playbook['partSources']; steps?: GuideStep[]; pickupQuests?: Record<string, string>; names?: Record<number, string> }
function pbOf(o: Fixture = {}): Playbook {
  const guide: Guide = { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps: o.steps ?? [step('s0', has(P))], complete: { allSteps: true } };
  const weenies: Playbook['weenies'] = Object.fromEntries(Object.entries({ ...NAMES, ...o.names }).map(([w, name]) => [w, { type: Number(w) >= 900 ? 10 : 1, name }]));
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guide }, dropped: [], writers: {}, carriers: {}, weenies, spawns: {}, containers: {},
    items: o.items ?? { [P]: [made(1)] },
    ...('recipes' in o ? { recipes: o.recipes } : { recipes: { 1: make(A, B) } }),
    partSources: o.partSources ?? { [A]: [ground], [B]: [ground] },
    ...(o.pickupQuests ? { pickupQuests: o.pickupQuests } : {}),
  };
}
const plan = (o: Fixture = {}): Plan => planGuide(pbOf(o), 'G', { strict: true });
const lines = (p: Plan): string[] => p.steps.flatMap((s) => s.actions.map(describeAction));
const crafts = (p: Plan): string[] => lines(p).filter((l) => l.startsWith('agent useOn'));
const walks = (p: Plan, w: number): number => lines(p).filter((l) => l === `shard navto item ${w}`).length;
const why = (p: Plan): string => p.notes.join(' | ');
const all = (...ws: number[]): Playbook['partSources'] => Object.fromEntries(ws.map((w) => [w, [ground]]));

describe('planner: an item made from two pack items', () => {
  it('one level: collects both parts and uses the one on the other', () => {
    const p = plan();
    expect(p.mode).toBe('full');
    expect([walks(p, A), walks(p, B)]).toEqual([1, 1]);
    expect(crafts(p)).toEqual(['agent useOn 101 "Ash" on 102 "Bone" makes 201 "Pole"']);
    expect(lines(p).at(-1)).toBe(crafts(p)[0]);
  });

  const chain = (n: number): Fixture => {
    // P <- (Q, A); Q <- (R, B); R <- (S, C); S <- (T, D); T <- (E, A2) ...
    const prods = [P, Q, R, S, T], extra = [A, B, C, D, E];
    const recipes: Record<string, Recipe> = {}, parts: Record<string, ItemSource[]> = all(A, B, C, D, E, 106)!;
    for (let i = 0; i < n; i++) {
      recipes[i + 1] = make(i === n - 1 ? 106 : prods[i + 1], extra[i]);
      if (i > 0) parts[prods[i]] = [made(i + 1)];
    }
    return { recipes, partSources: parts };
  };

  it('four recipes deep are made, innermost first; a fifth is a gap', () => {
    const p = plan(chain(4));
    expect(p.mode).toBe('full');
    expect(crafts(p).map((l) => l.split(' makes ')[1])).toEqual(['204 "Staff"', '203 "Rod"', '202 "Quill"', '201 "Pole"']);
    const q = plan(chain(5));
    expect(q.mode).not.toBe('full');
    expect(why(q)).toMatch(/more than 4 recipes deep/);
    expect(crafts(q)).toEqual([]);
  });

  it('a loop of recipes is a gap, not a hang', () => {
    const p = plan({ recipes: { 1: make(Q, A), 2: make(P, B) }, partSources: { ...all(A, B), [Q]: [made(2)] } });
    expect(why(p)).toMatch(/loops back to 201 "Pole"/);
    expect(crafts(p)).toEqual([]);
  });

  it('a part already held is not collected again, and using it up empties the pack', () => {
    const steps = [step('a', has(A)), step('p', has(P)), step('a2', has(A))];
    const p = plan({ steps, items: { [A]: [ground], [P]: [made(1)] } });
    expect(walks(p, A)).toBe(2);
    expect(p.steps[1].actions.map(describeAction)).not.toContain('shard navto item 101');
    expect(p.steps[2].actions.map(describeAction)).toContain('shard navto item 101');
  });

  it('an item made earlier in the guide counts as held', () => {
    const p = plan({ steps: [step('p', has(P)), step('hand', { handIn: P, npc: NPC })] });
    expect(crafts(p)).toHaveLength(1);
    expect(walks(p, A)).toBe(1);
  });

  it('a part two recipes use up is collected twice; a part a recipe keeps is collected once', () => {
    const o = (toolUse: number): Fixture => ({
      steps: [step('p', has(P)), step('r', has(R))], items: { [P]: [made(1)], [R]: [made(2)] },
      recipes: { 1: make(A, B, { toolUse }), 2: make(A, C, { toolUse }) }, partSources: all(A, B, C),
    });
    expect(walks(plan(o(1)), A)).toBe(2);
    expect(walks(plan(o(0)), A)).toBe(1);
    expect(plan(o(1)).mode).toBe('full');
  });

  it('a used-up part whose pickup stamps a quest is not picked up a second time', () => {
    const p = plan({ steps: [step('p', has(P)), step('r', has(R))], items: { [P]: [made(1)], [R]: [made(2)] }, recipes: { 1: make(A, B), 2: make(A, C) }, partSources: all(A, B, C), pickupQuests: { [A]: 'ashpickup' } });
    expect(p.steps[1].mode).toBe('gap');
    expect(why(p)).toMatch(/a recipe used it up earlier, and its pickup quest ashpickup/);
    expect(walks(p, A)).toBe(1);
  });

  it('one item needing the same part twice at once is a gap, held or not', () => {
    const tree: Fixture = { recipes: { 1: make(A, Q), 2: make(A, B) }, partSources: { ...all(A, B), [Q]: [made(2)] } };
    expect(why(plan(tree))).toMatch(/needs 101 "Ash" twice at once/);
    const held = plan({ ...tree, steps: [step('a', has(A)), step('p', has(P))], items: { [A]: [ground], [P]: [made(1)] } });
    expect(held.steps[1].mode).toBe('gap');
    expect(crafts(held)).toEqual([]);
  });

  it('a step that needs in the pack a part the recipe uses up is a gap', () => {
    const p = plan({ steps: [step('s', { allOf: [has(A), has(P)] })], items: { [A]: [ground], [P]: [made(1)] } });
    expect(why(p)).toMatch(/uses up 101 "Ash", which this step also needs/);
    expect(crafts(p)).toEqual([]);
  });

  it.each<[string, Fixture, RegExp]>([
    ['a refused recipe says the exporter\'s reason', { recipes: { 1: { blocked: 'it can fail (skill roll)' } } }, /recipe 1: it can fail \(skill roll\)/],
    ['an unlisted recipe', { recipes: {} }, /recipe 1 is not listed/],
    ['one item used on a copy of itself', { recipes: { 1: make(A, A) } }, /uses 101 "Ash" on a second copy of itself/],
    ['a part nothing sources is never given in setup', { partSources: all(A) }, /102 "Bone".*lists no source/],
    ['a part with no route', { partSources: { ...all(A), [B]: [{ kind: 'give', source: NPC }] } }, /part item 102 "Bone": only given by npc 900/],
    ['two parts of one display name', { names: { [B]: 'Ash' } }, /both parts are named "Ash"/],
  ])('gap: %s', (_name, o, reason) => {
    const p = plan(o);
    expect(p.steps[0].mode).toBe('gap');
    expect(why(p)).toMatch(reason);
    expect(crafts(p)).toEqual([]);
    expect(p.setupItems).toEqual([]);
  });

  it('two recipes that differ only in which part is used on which are one choice', () => {
    const p = plan({ items: { [P]: [made(1), made(2)] }, recipes: { 1: make(P, B), 2: make(B, P) }, partSources: all(B) });
    expect(why(p).match(/loops back/g)).toHaveLength(1);
    expect(crafts(plan({ items: { [P]: [made(1), made(2)] }, recipes: { 1: make(A, B), 2: make(B, A) }, partSources: all(A, B) }))).toHaveLength(1);
  });

  it('a recipe that makes several covers a count of them', () => {
    expect(plan({ steps: [step('s0', { hasItem: P, count: 3 })], recipes: { 1: make(A, B, { makes: 3 }) } }).mode).toBe('full');
    expect(plan({ steps: [step('s0', { hasItem: P, count: 3 })] }).steps[0].mode).toBe('gap');
  });

  it('another route that plans is kept: a drop beats a recipe, as an item source and as an anyOf option', () => {
    const drop: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
    const own = plan({ items: { [P]: [made(1), drop] } });
    expect(crafts(own)).toEqual([]);
    expect(lines(own)).toContain('fightLoot 901 for 201 (cap 3)');
    // The second step is a gap, so the guide is planned with combining: the first step still takes the drop.
    const either = plan({ steps: [step('s0', { anyOf: [has(P), has(C)] }), step('s1', has(R))], items: { [P]: [made(1)], [C]: [drop], [R]: [made(2)] }, recipes: { 1: make(A, B), 2: make(D, E) }, partSources: all(A, B, D, E) });
    expect(either.steps[0].actions.map(describeAction)).toContain('fightLoot 901 for 103 (cap 3)');
    expect(crafts(either)).toHaveLength(1);
  });

  it('an item with another route keeps it in a guide that is planned with combining', () => {
    const drop: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
    const p = plan({ steps: [step('s0', has(P)), step('s1', has(R))], items: { [P]: [made(1), drop], [R]: [made(2)] }, recipes: { 1: make(A, B), 2: make(D, E) }, partSources: all(A, B, D, E) });
    expect(p.steps[0].actions.map(describeAction)).toContain('fightLoot 901 for 201 (cap 3)');
    expect(p.mode).toBe('full');
  });

  it('a plan with no gap keeps the stamp writer it had, even one that satisfies a later step early', () => {
    const writers = { x: [{ wcid: NPC, trigger: 'Give', itemWcid: P, itemName: null }, { wcid: 902, trigger: 'Give', itemWcid: C, itemName: null }] };
    const o: Fixture = { steps: [step('s0', { stamp: 'x' }), step('s1', has(C))], items: { [P]: [made(1)], [C]: [{ kind: 'create', source: MOB, destination: 8, chance: 1 }] }, names: { 902: 'Tanner' } };
    const before = planGuide({ ...pbOf(o), writers, recipes: undefined, partSources: undefined }, 'G', { strict: true });
    expect(before.steps.map((x) => x.mode)).not.toContain('gap');
    expect(lines(before)).toContain('agent give 103 "Clay" -> 902 "Tanner"');
    expect(planGuide({ ...pbOf(o), writers }, 'G', { strict: true })).toEqual(before);
  });

  it('a plan with no gap is returned as planned without combining', () => {
    const o: Fixture = { steps: [step('s0', { anyOf: [has(P), has(C)] })], items: { [P]: [made(1)], [C]: [{ kind: 'create', source: MOB, destination: 8, chance: 1 }] } };
    const without = planGuide({ ...pbOf(o), recipes: undefined, partSources: undefined }, 'G', { strict: true });
    expect(without.mode).toBe('full');
    expect(plan(o)).toEqual(without);
  });

  it('part sources never change how an item `items` lists is planned (give-only and hand-in rules)', () => {
    const steps = [step('hand', { handIn: C, npc: NPC }), step('r', has(R))];
    const items: Playbook['items'] = { [C]: [], [R]: [{ kind: 'give', source: NPC }] };
    const o: Fixture = { steps, items, recipes: {}, partSources: { [D]: [{ kind: 'give', source: NPC }] } };
    const p = plan(o);
    expect(p).toEqual(plan({ ...o, partSources: {} }));
    expect(p.steps.map((x) => x.mode)).toEqual(['real', 'real']);
  });

  it('a playbook with no recipes plans as before: the recipe item is a gap', () => {
    const p = planGuide({ ...pbOf(), recipes: undefined, partSources: undefined }, 'G', { strict: true });
    expect(p.steps[0].mode).toBe('gap');
    expect(why(p)).toMatch(/has sources the strict planner cannot walk \(recipe\)/);
  });

  it('of two writers of a stamp, the one that needs no combining is taken, even with a kill', () => {
    const writers = { x: [{ wcid: NPC, trigger: 'Give', itemWcid: P, itemName: null }, { wcid: 902, trigger: 'Give', itemWcid: C, itemName: null }] };
    const drop: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
    // The second step is a gap on the first pass, so the guide is planned with combining.
    const o: Fixture = { steps: [step('s0', { stamp: 'x' }), step('s1', has(R))], items: { [P]: [made(1)], [C]: [drop], [R]: [made(2)] }, recipes: { 1: make(A, B), 2: make(D, E) }, partSources: all(A, B, D, E), names: { 902: 'Tanner' } };
    const p = planGuide({ ...pbOf(o), writers }, 'G', { strict: true });
    expect(p.steps[0].actions.map(describeAction)).toContain('fightLoot 901 for 103 (cap 3)');
    expect(p.steps[0].actions.map(describeAction).filter((l) => l.startsWith('agent useOn'))).toEqual([]);
  });

  it('of two recipes, the one that needs no kill is taken', () => {
    const drop: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
    const p = plan({ items: { [P]: [made(1), made(2)] }, recipes: { 1: make(A, B), 2: make(D, E) }, partSources: { [A]: [drop], [B]: [ground], [D]: [ground], [E]: [ground] } });
    expect(crafts(p)).toHaveLength(1);
    expect(walks(p, D)).toBe(1);
    expect(lines(p).filter((l) => l.startsWith('fightLoot'))).toEqual([]);
  });
});

describe('planner: a recipe part behind a lock', () => {
  const CHEST = 920, KEY = 777;
  const inChest: ItemSource = { kind: 'generated', source: CHEST, where: 8 };
  const locked = (keys: number[], o: Fixture, carriers: Playbook['carriers'] = {}): Plan => {
    const pb = pbOf(o);
    return planGuide({ ...pb, carriers, weenies: { ...pb.weenies, [CHEST]: { type: 20, name: 'Coffer' }, [KEY]: { type: 22, name: 'Coffer Key' } }, containers: { [CHEST]: { locked: true, resistLockpick: 9999, keys } } }, 'G', { strict: true });
  };
  const parts: Playbook['partSources'] = { [A]: [inChest], [B]: [ground] };

  it('is a gap that names the container and the keys when no key has a source', () => {
    const p = locked([KEY], { partSources: parts });
    expect(p.steps[0].mode).toBe('gap');
    expect(why(p)).toMatch(/takeFrom 920 "Coffer" for item 101: locked and no listed key has a route \(key 777 "Coffer Key"/);
    expect(lines(p).filter((l) => l.startsWith('agent takeFrom'))).toEqual([]);
  });

  it('is a gap when no key is listed at all', () => {
    const p = locked([], { partSources: parts });
    expect(p.steps[0].mode).toBe('gap');
    expect(why(p)).toMatch(/takeFrom 920 "Coffer" for item 101: locked and no key is listed/);
  });

  it('is taken after its key when the key has a route', () => {
    const p = locked([KEY], { partSources: parts, items: { [P]: [made(1)], [KEY]: [ground] } });
    expect(p.mode).toBe('full');
    expect(walks(p, KEY)).toBe(1);
  });

  it('a part an earlier step took behind the lock makes the crafting step the gap', () => {
    for (const keys of [[KEY], []]) {
      const p = locked(keys, { steps: [step('s0', has(A)), step('s1', has(P))], items: { [P]: [made(1)], [A]: [inChest] }, partSources: { [B]: [ground] } });
      expect(p.steps.map((x) => x.mode !== 'gap')).toEqual([true, false]);
      expect(p.steps[1].actions).toEqual([]);
      expect(why(p)).toMatch(/recipe part 101 "Ash" is behind takeFrom 920 "Coffer": locked and no (key is listed|key is held or planned \(keys 777 "Coffer Key"\))/);
    }
  });

  it('a part an earlier step took with its key is used', () => {
    const p = locked([KEY], { steps: [step('s0', has(A)), step('s1', has(P))], items: { [P]: [made(1)], [A]: [inChest], [KEY]: [ground] }, partSources: { [B]: [ground] } });
    expect(p.mode).toBe('full');
  });

  it('sees the shut take through a step that reads its part by a stamp', () => {
    const p = locked([KEY], { steps: [step('s0', { stamp: 'got' }), step('s1', has(P))], items: { [P]: [made(1)], [A]: [inChest] }, partSources: { [B]: [ground] }, pickupQuests: { [String(A)]: 'got' } }, { got: [A] });
    expect(lines(p).filter((l) => l.startsWith('takeFrom') && l.endsWith('(expects stamp got)'))).toHaveLength(1);
    expect(p.steps[1].mode).toBe('gap');
  });

  it('outside a recipe the lock stays a hint', () => {
    const p = locked([], { steps: [step('s0', has(A))], items: { [A]: [inChest] } });
    expect(p.steps[0].mode).not.toBe('gap');
  });
});

describe('playbook: recipes and part sources', () => {
  it('are kept by the loader, and are optional', () => {
    const pb = validatePlaybook(pbOf({ recipes: { 1: make(A, B), 2: { blocked: 'x' } } }));
    expect(pb.recipes).toEqual({ 1: make(A, B), 2: { blocked: 'x' } });
    expect(Object.keys(pb.partSources ?? {})).toEqual(['101', '102']);
    const old = validatePlaybook({ ...pbOf(), recipes: undefined, partSources: undefined });
    expect([old.recipes, old.partSources]).toEqual([undefined, undefined]);
  });

  it.each<[string, unknown]>([
    ['no pairs', { toolUse: 1, targetUse: 1, makes: 1 }],
    ['a pair of one', { pairs: [[A]], toolUse: 1, targetUse: 1, makes: 1 }],
    ['no count of what is used', { pairs: [[A, B]], targetUse: 1, makes: 1 }],
    ['makes none', { pairs: [[A, B]], toolUse: 1, targetUse: 1, makes: 0 }],
  ])('refuse a recipe with %s', (_name, r) => {
    expect(() => validatePlaybook({ ...pbOf(), recipes: { 1: r } })).toThrow(/recipes\.1/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------ executor

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: '1', verb, status, reason, kv, lines: [] });
const shard = (verb: string): Action => ({ kind: 'shard', verb });
const USE: Action = { kind: 'agent', op: 'useOn', item: { wcid: A, name: 'Ash' }, target: { wcid: B, name: 'Bone' }, result: { wcid: P, name: 'Pole' }, need: 1 };

function rig(o: { landsOn?: number; reply?: string; popup?: string; consume?: boolean; held?: boolean; eatsOnly?: boolean; landsLate?: boolean } = {}) {
  const inv = new Map<string, number>([[String(A), 1], [String(B), 1], ...(o.held ? [[String(P), 1] as [string, number]] : [])]);
  const log: string[] = [];
  let now = 0, uses = 0, popped = false, looked = 0;
  const control = {
    call: async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
      const a = args.map(String);
      if (verb === 'ping') return res('ping', 'OK');
      if (verb === 'snapshot') return res('snapshot', 'OK', null, { stamps: '' });
      // landsLate: the result is not there at the first look and is at every later one.
      if (o.landsLate && verb === 'assert' && a[0] === 'item' && a[1] === String(P) && ++looked === 2) inv.set(String(P), 1);
      if (verb === 'assert' && a[0] === 'item') { const have = inv.get(a[1]) ?? 0; return res('assert-item', have >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL', null, { have: String(have) }); }
      if (verb === 'assert') return res(`assert-${a[0]}`, a.at(-1) === 'notdone' || inv.has(String(P)) ? 'PASS' : 'FAIL');
      return res(verb, 'OK');
    },
    until: async (verb: string, args: readonly (string | number)[]): Promise<ShardResult> => control.call(verb, args),
    recentChat: (): string[] => [],
  };
  const agent = {
    peace: async () => { log.push('peace'); return { ok: true, text: 'switching to peace mode' }; },
    useOn: async (item: string, target: string) => {
      uses++;
      log.push(`use ${item} on ${target}`);
      if (o.eatsOnly) { inv.delete(String(A)); inv.delete(String(B)); }
      if (uses === (o.landsOn ?? 1)) { inv.set(String(P), 1); if (o.consume !== false) { inv.delete(String(A)); inv.delete(String(B)); } }
      return { ok: true, text: o.reply ?? `used ${item} on ${target}:` };
    },
  };
  const popups = {
    setPolicy: async () => undefined,
    sweep: async () => {
      if (o.popup === undefined || popped || uses === 0) return { answered: [], modal: null };
      popped = true;
      return { answered: [{ text: o.popup, button: 'No', why: 'default-no' }], modal: null };
    },
  };
  const ports = { control, agent, popups, log: () => undefined, now: () => now, sleep: async (ms: number) => { now += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return { ports, log, now: () => now };
}
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName: (w) => NAMES[w] ?? null };
function planOf(actions: Action[]): Plan {
  return {
    guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: [shard('reset quests G'), shard('reset inv'), shard('track G')], final: { kind: 'guide', guideId: 'G', state: 'complete' },
    steps: [{ id: 's0', idx: 0, mode: 'real', optional: false, actions, pre: { kind: 'step', guideId: 'G', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: 's0', state: 'done' } }],
  };
}

describe('executor: useOn', () => {
  it('goes to peace, uses the one on the other, and the pack decides', async () => {
    const { ports, log } = rig();
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(log).toEqual(['peace', 'use Ash on Bone']);
  });

  it('does nothing when the result is already held', async () => {
    const { ports, log } = rig({ held: true });
    await runPlan(planOf([USE]), ports, OPTS);
    expect(log).toEqual([]);
  });

  it('tries once more when nothing happened', async () => {
    const { ports, log, now } = rig({ landsOn: 2 });
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(log.filter((l) => l.startsWith('use '))).toHaveLength(2);
    expect(now()).toBeGreaterThanOrEqual(USE_ON_CONFIRM_MS);
  });

  it('fails after the second try, naming both parts and what chat said', async () => {
    const { ports, log } = rig({ landsOn: 99, reply: 'used Ash on Bone:\n  The Ash cannot be used on the Bone.' });
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notcombined: used "Ash" \(101\) on "Bone" \(102\).*The Ash cannot be used on the Bone\./s);
    expect(log.filter((l) => l.startsWith('use '))).toHaveLength(2);
  });

  it('does not use again once the parts are consumed with nothing delivered', async () => {
    const { ports, log } = rig({ landsOn: 99, eatsOnly: true });
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^notcombined:/);
    expect(log.filter((l) => l.startsWith('use '))).toHaveLength(1);
  });

  it('does not use again when fewer than wanted arrived', async () => {
    const { ports, log } = rig({ consume: false });
    const rec = await runPlan(planOf([{ ...USE, need: 2 } as Action]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^notcombined: .*the pack holds 1 of item 201, 2 wanted/s);
    expect(log.filter((l) => l.startsWith('use '))).toHaveLength(1);
  });

  it('does not use when the result lands between the two looks', async () => {
    const { ports, log } = rig({ landsLate: true });
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec.result).toBe('pass');
    expect(log.filter((l) => l.startsWith('use '))).toEqual([]);
  });

  it('a popup is a failure with its words, and nothing is used again', async () => {
    const { ports, log } = rig({ landsOn: 99, popup: 'You determine that you have a 38 percent chance to succeed.' });
    const rec = await runPlan(planOf([USE]), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^popup: used "Ash".*38 percent chance/s);
    expect(log.filter((l) => l.startsWith('use '))).toHaveLength(1);
  });
});
