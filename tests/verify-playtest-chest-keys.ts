/**
 * Where a chest key comes from (the playbook's `keySources`): a strict plan gets the key before it goes to the chest, again when the key is used up, and calls a
 * chest whose key it cannot get a gap. A playbook without `keySources` plans as it always did.
 */
import { describe, expect, it } from 'vitest';
import { playbookIssues, type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type SpawnMap } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Plan } from '../tools/playtest/planner.ts';

const P = 201, R = 203, Q = 205, KEY = 777, KEY2 = 778, CHEST = 500, CHEST2 = 501, CHEST3 = 502, BOX = 510, MOB = 901, GHOST = 903, SELLER = 904;
const NAMES: Record<number, [number, string]> = {
  [P]: [1, 'Pole'], [R]: [1, 'Rod'], [Q]: [1, 'Quill'], [KEY]: [22, 'Brass Key'], [KEY2]: [22, 'Iron Key'], [CHEST]: [20, 'Chest'], [CHEST2]: [20, 'Coffer'], [CHEST3]: [20, 'Trunk'],
  [BOX]: [20, 'Box'], [MOB]: [10, 'Rat'], [GHOST]: [10, 'Ghost'], [SELLER]: [12, 'Seller'],
};
const inside = (holder: number): ItemSource => ({ kind: 'generated', source: holder, where: 8 });
const sure: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
const rolled: ItemSource = { kind: 'create', source: MOB, destination: 9, chance: 0.02 };
const shop: ItemSource = { kind: 'create', source: SELLER, destination: 4, chance: 1 };
const row = (eventOnly = false) => [{ cell: '0x00010100', x: 1, y: 2, z: 3, realm: 0, via: 'direct' as const, ...(eventOnly ? { eventOnly: true } : {}) }];
const SPAWNS = Object.fromEntries([CHEST, CHEST2, CHEST3, BOX, MOB, SELLER].map((w) => [w, row()])) as unknown as SpawnMap;
const step = (id: string, done: Condition): GuideStep => ({ id, text: id, done });
const has = (w: number): Condition => ({ hasItem: w });
const locked = (...keys: number[]) => ({ locked: true, ...(keys.length > 0 ? { keys } : {}) });

interface Fixture { steps?: GuideStep[]; items?: Playbook['items']; keySources?: Playbook['keySources']; keyUses?: Playbook['keyUses']; containers?: Playbook['containers']; spawns?: SpawnMap; randomSpawns?: number[] }
function pbOf(o: Fixture = {}): Playbook {
  const guide: Guide = { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps: o.steps ?? [step('s0', has(P))], complete: { allSteps: true } };
  const weenies: Playbook['weenies'] = Object.fromEntries(Object.entries(NAMES).map(([w, [type, name]]) => [w, { type, name }]));
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guide }, dropped: [], writers: {}, carriers: {}, weenies,
    spawns: o.spawns ?? SPAWNS, items: o.items ?? { [P]: [inside(CHEST)] }, containers: o.containers ?? { [CHEST]: locked(KEY) },
    ...('keySources' in o ? (o.keySources === undefined ? {} : { keySources: o.keySources }) : { keySources: { [KEY]: [sure] } }),
    ...(o.keyUses !== undefined ? { keyUses: o.keyUses } : {}), ...(o.randomSpawns !== undefined ? { randomSpawns: o.randomSpawns } : {}),
  };
}
const plan = (o: Fixture = {}): Plan => planGuide(pbOf(o), 'G', { strict: true });
const lines = (p: Plan): string[] => p.steps.flatMap((s) => s.actions.map(describeAction));
const kills = (p: Plan, item = KEY): number => lines(p).filter((l) => l.startsWith('fightLoot') && l.includes(`for ${item}`)).length;
const takes = (p: Plan): string[] => lines(p).filter((l) => l.startsWith('takeFrom'));
const why = (p: Plan): string => [...p.notes, ...p.steps.map((s) => s.note ?? '')].join(' | ');
/** Two chests, one key, a step each. */
const TWO: Fixture = { steps: [step('s0', has(P)), step('s1', has(R))], items: { [P]: [inside(CHEST)], [R]: [inside(CHEST2)] }, containers: { [CHEST]: locked(KEY), [CHEST2]: locked(KEY) } };
const THREE: Fixture = { steps: [...TWO.steps!, step('s2', has(Q))], items: { ...TWO.items, [Q]: [inside(CHEST3)] }, containers: { ...TWO.containers, [CHEST3]: locked(KEY) } };

describe('planner: where a chest key comes from', () => {
  it('kills for a guaranteed key before it goes to the chest, and grants nothing', () => {
    const p = plan();
    expect(p.mode).toBe('full');
    const l = lines(p);
    expect(l.findIndex((x) => x.startsWith('fightLoot 901 for 777'))).toBeGreaterThanOrEqual(0);
    expect(l.findIndex((x) => x.startsWith('fightLoot 901 for 777'))).toBeLessThan(l.findIndex((x) => x.startsWith('takeFrom 500')));
    expect(p.steps[0].actions.some((a) => a.kind === 'fightLoot' && a.chance !== undefined)).toBe(false);
  });

  it('a chance drop keeps its chance, which the runner may grant', () => {
    const p = plan({ keySources: { [KEY]: [rolled] } });
    expect(p.steps[0].actions.some((a) => a.kind === 'fightLoot' && a.chance === 0.02)).toBe(true);
  });

  it('a chest whose key has no route is a gap that names the chest and the key; a playbook with no key sources keeps the old hint', () => {
    const gap = plan({ keySources: { [KEY]: [] } });
    expect(gap.steps[0].mode).toBe('gap');
    expect(why(gap)).toMatch(/takeFrom 500 "Chest" for item 201: locked and no listed key has a route \(key 777 "Brass Key"/);
    const old = plan({ keySources: undefined });
    expect(old.mode).toBe('full');
    expect(takes(old)).toHaveLength(1);
  });

  it('a key only an event-time creature drops, or one the data places nowhere, is a gap with that reason', () => {
    const ghost = { [KEY]: [{ kind: 'create', source: GHOST, destination: 8, chance: 1 }] };
    const event = plan({ keySources: ghost, spawns: { ...SPAWNS, [GHOST]: row(true) } as unknown as SpawnMap });
    expect(event.steps[0].mode).toBe('gap');
    expect(why(event)).toMatch(/903 "Ghost" is in the world only while an event runs/);
    const nowhere = plan({ keySources: ghost });
    expect(nowhere.steps[0].mode).toBe('gap');
    expect(why(nowhere)).toMatch(/the data places 903 "Ghost" nowhere/);
    // a creature with random spawns only is the parked-guide rule's business, not a gap
    expect(plan({ keySources: ghost, randomSpawns: [GHOST] }).steps[0].mode).not.toBe('gap');
  });

  it('an item a shop sells is bought when its chest cannot be opened, or only by a dice-roll key, and taken when the key is certain', () => {
    const items = { [P]: [inside(CHEST), shop] };
    for (const keySources of [{ [KEY]: [] }, { [KEY]: [rolled] }]) {
      const p = plan({ items, keySources });
      expect(lines(p).some((l) => l.startsWith('buy'))).toBe(true);
      expect(takes(p)).toHaveLength(0);
    }
    expect(takes(plan({ items }))).toHaveLength(1);
    expect(takes(plan({ items, keySources: undefined }))).toHaveLength(1);
  });

  it('takes from the chest that opens with a certain key when the item is in two', () => {
    const p = plan({ items: { [P]: [inside(CHEST), inside(CHEST2)] }, containers: { [CHEST]: locked(KEY), [CHEST2]: locked(KEY2) }, keySources: { [KEY]: [], [KEY2]: [sure] } });
    expect(takes(p)).toHaveLength(1);
    expect(takes(p)[0]).toMatch(/^takeFrom 501 /);
  });

  it('gets a key again only when unlocking used it up', () => {
    expect(kills(plan(TWO))).toBe(1);
    expect(kills(plan({ ...TWO, keyUses: { [KEY]: 1 } }))).toBe(2);
    expect(kills(plan({ ...TWO, keyUses: { [KEY]: 2 } }))).toBe(1);
    expect(kills(plan({ ...THREE, keyUses: { [KEY]: 2 } }))).toBe(2);
    expect(kills(plan({ ...THREE, keyUses: { [KEY]: 3 } }))).toBe(1);
  });

  it('does not fetch again a key an earlier step of the guide got', () => {
    const p = plan({ steps: [step('key', has(KEY)), step('s1', has(P))], items: { [P]: [inside(CHEST)], [KEY]: [sure] }, keySources: {} });
    expect(p.mode).toBe('full');
    expect(kills(p)).toBe(1);
  });

  it('gets the key of the chest that holds the key, and stops at a key behind its own chest', () => {
    const chain = plan({ keySources: { [KEY]: [inside(BOX)], [KEY2]: [sure] }, containers: { [CHEST]: locked(KEY), [BOX]: locked(KEY2) } });
    expect(chain.mode).toBe('full');
    expect(takes(chain).map((l) => l.split(' ')[1])).toEqual(['510', '500']);
    const loop = plan({ keySources: { [KEY]: [inside(CHEST)] } });
    expect(loop.steps[0].mode).toBe('gap');
    expect(why(loop)).toMatch(/comes back to this container/);
  });

  it('counts a key that a use the plan already makes hands over', () => {
    const keySources = { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] };
    const pb = pbOf({ steps: [step('s0', { stamp: 'Flag' }), step('s1', has(P))], keySources, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const p = planGuide({ ...pb, writers: { flag: [{ wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(p.mode).toBe('full');
    expect(lines(p).filter((l) => l.includes('walkUse 903'))).toHaveLength(1);
  });

  it('counts a key paid for an item the plan hands in', () => {
    const keySources = { [KEY]: [{ kind: 'give', source: GHOST, for: R }] };
    const p = plan({ steps: [step('s0', { handIn: R, npc: GHOST }), step('s1', has(P))], items: { [P]: [inside(CHEST)], [R]: [sure] }, keySources, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    expect(p.mode).toBe('full');
    expect(takes(p)).toHaveLength(1);
    expect(kills(p)).toBe(0);
    // only assumed to have been paid: the pack is asked before the chest
    expect(lines(p)).toContain('shard assert item 777 >=1');
  });

  it('does not prefer a chest over a route with no lock because opening it uses a key up', () => {
    const p = plan({ steps: [step('s0', { anyOf: [has(R), has(P)] })], items: { [P]: [inside(CHEST)], [R]: [{ kind: 'placed', landblock: '0x0001' }] }, keyUses: { [KEY]: 1 } });
    expect(takes(p)).toHaveLength(0);
  });

  it('takes from another chest only when the data puts it in the world and, if locked, lists its key', () => {
    const items = { [P]: [inside(CHEST), inside(CHEST2)] };
    const keySources = { [KEY]: [rolled], [KEY2]: [sure] };
    const both = { [CHEST]: locked(KEY), [CHEST2]: locked(KEY2) };
    const { [CHEST2]: _gone, ...nowhere } = SPAWNS as unknown as Record<number, unknown>;
    for (const o of [{ containers: both, spawns: nowhere as unknown as SpawnMap }, { containers: both, spawns: { ...SPAWNS, [CHEST2]: row(true) } as unknown as SpawnMap }, { containers: { [CHEST]: locked(KEY), [CHEST2]: locked() } }]) {
      const p = plan({ items, keySources, ...o });
      expect(takes(p)[0]).toMatch(/^takeFrom 500 /);
    }
  });

  it('a talk that answers Yes to one question gets the key behind the same question, not one behind another', () => {
    const behind = (keyQuestion: string): Plan => plan({
      steps: [step('a', has(P)), step('b', has(R))], items: { [P]: [{ kind: 'give', source: GHOST, talk: true, confirm: true, question: 'Ready?' }], [R]: [inside(CHEST)] },
      keySources: { [KEY]: [{ kind: 'give', source: GHOST, talk: true, confirm: true, question: keyQuestion }] }, keyUses: { [KEY]: 1 }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap,
    });
    expect(behind('Ready?').steps[1].mode).toBe('real');
    expect(behind('Pay me?').steps[1].mode).toBe('gap');
  });

  it('a use behind one question that earns a key also counts another item behind the same question', () => {
    const yes = { kind: 'give', source: GHOST, talk: true, confirm: true, question: 'Ready?' } as const;
    const p = plan({
      steps: [step('a', has(P)), step('b', has(R))], items: { [P]: [yes], [R]: [yes] },
      keySources: { [KEY]: [yes] }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap,
    });
    expect(p.steps.map((s) => s.mode)).toEqual(['real', 'real']);
  });

  it('does not count a talk NPC key again on a later use of that NPC', () => {
    const talks = { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] };
    const base = pbOf({ steps: [step('a', has(P)), step('b', { stamp: 'Flag' }), step('c', has(R))], items: TWO.items && { [P]: [inside(CHEST)], [R]: [inside(CHEST2)] }, containers: TWO.containers, keySources: talks, keyUses: { [KEY]: 1 }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const p = planGuide({ ...base, writers: { flag: [{ wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(p.steps[2].mode).toBe('gap');
  });

  it('records the talk with the credit: a second plain use of the NPC credits nothing', () => {
    const talks = { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] };
    const base = pbOf({ steps: [step('a', { stamp: 'Flag' }), step('b', has(P)), step('c', { stamp: 'Other' }), step('d', has(R))], items: { [P]: [inside(CHEST)], [R]: [inside(CHEST2)] }, containers: TWO.containers, keySources: talks, keyUses: { [KEY]: 1 }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const use = { wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null };
    const p = planGuide({ ...base, writers: { flag: [use], other: [use] } }, 'G', { strict: true });
    expect(p.steps[1].mode).toBe('real');
    expect(p.steps[3].mode).toBe('gap');
  });

  it('does not credit a key on top of the fetch that already used it up', () => {
    const talks = { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] };
    const p = plan({ ...TWO, keySources: talks, keyUses: { [KEY]: 1 }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    expect(p.steps[0].mode).toBe('real');
    expect(p.steps[1].mode).toBe('gap');
  });

  it('keeps the key a PickUp-stamp carrier fetched', () => {
    const base = pbOf({ steps: [step('s0', { stamp: 'Flag' }), step('s1', has(R))], items: { [P]: [inside(CHEST)], [R]: [inside(CHEST2)] }, containers: TWO.containers });
    const p = planGuide({ ...base, writers: { flag: [{ wcid: P, trigger: 'PickUp', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(takes(p)).toHaveLength(2);
    // a reusable key: one kill pays for both chests
    expect(kills(p)).toBe(1);
  });

  it('plans a talk that only keySources lists', () => {
    const p = plan({ keySources: { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    expect(p.mode).toBe('full');
    expect(lines(p).some((l) => l.includes('walkUse 903'))).toBe(true);
  });

  it('an older playbook plans a key listed under items as before: fetched for each chest', () => {
    expect(kills(plan({ ...TWO, items: { ...TWO.items, [KEY]: [sure] }, keySources: undefined }))).toBe(2);
  });

  it('takes from a later chest that only spawns at random', () => {
    const { [CHEST2]: _gone, ...noRow } = SPAWNS as unknown as Record<number, unknown>;
    const p = plan({ items: { [P]: [inside(CHEST), inside(CHEST2)] }, keySources: { [KEY]: [rolled], [KEY2]: [sure] }, containers: { [CHEST]: locked(KEY), [CHEST2]: locked(KEY2) }, spawns: noRow as unknown as SpawnMap, randomSpawns: [CHEST2] });
    expect(takes(p)[0]).toMatch(/^takeFrom 501 /);
  });

  it('a plain use counted for the NPC key also gets the other things that use hands over', () => {
    const talk = [{ kind: 'give', source: GHOST, talk: true }];
    const base = pbOf({ steps: [step('a', { stamp: 'Flag' }), step('b', { handIn: R, npc: SELLER })], items: { [R]: talk }, keySources: { [KEY]: talk }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const p = planGuide({ ...base, writers: { flag: [{ wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(p.mode).toBe('full');
    expect(lines(p)).toContain('shard assert item 203 >=1');
  });

  it('a plain use earns no key that needs a Yes: the talk is planned for it', () => {
    const yes = [{ kind: 'give', source: GHOST, talk: true, confirm: true, question: 'take it?' }];
    const base = pbOf({ steps: [step('a', { stamp: 'Flag' }), step('b', has(P))], keySources: { [KEY]: yes }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const p = planGuide({ ...base, writers: { flag: [{ wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(p.mode).toBe('full');
    expect(p.steps[1].actions.some((a) => a.kind === 'agent' && a.op === 'walkUse' && a.talk?.question === 'take it?')).toBe(true);
  });

  it('a plain use counted for its key does not count an item that needs a Yes', () => {
    const base = pbOf({ steps: [step('a', { stamp: 'Flag' }), step('b', { handIn: R, npc: SELLER })], items: { [R]: [{ kind: 'give', source: GHOST, talk: true, confirm: true, question: 'take it?' }] }, keySources: { [KEY]: [{ kind: 'give', source: GHOST, talk: true }] }, spawns: { ...SPAWNS, [GHOST]: row() } as unknown as SpawnMap });
    const p = planGuide({ ...base, writers: { flag: [{ wcid: GHOST, trigger: 'Use', itemWcid: null, itemName: null }] } }, 'G', { strict: true });
    expect(lines(p)).not.toContain('shard assert item 203 >=1');
    expect(p.steps[1].mode).toBe('gap');
  });

  it('reads keySources and keyUses as objects and refuses anything else', () => {
    expect(playbookIssues({ ...pbOf({ keyUses: { [KEY]: 1 } }) })).toEqual([]);
    expect(playbookIssues({ ...pbOf(), keySources: [] }).join()).toMatch(/keySources/);
    expect(playbookIssues({ ...pbOf(), keyUses: { [KEY]: 0 } }).join()).toMatch(/keyUses/);
  });
});
