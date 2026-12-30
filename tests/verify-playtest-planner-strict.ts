/**
 * tools/playtest planner, strict mode (strict-playtest-design step 4). Pure: no browser, no shard. The golden plan is TrainingAcademy from the committed
 * schema-2 onboarding fixture with the drop sources the design's table lists (Academy Token 12709 from golem 12698, Wasp Wing 13089 from wasp 12704
 * at 30%, Protection Orb 29336 from olthoi 29331) patched in, because ACE's exporter only learns them with the step 1 playbook fix.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadPlaybookFile, type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type Writer } from '../tools/playtest/playbook.ts';
import { aceCorpseCreateRow, classifyGuide, describeAction, distinctSetupItems, isCorpseDrop, lootCap, planGuide, rolledChance, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const FIXTURE_V2 = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'playtest', 'playbook-onboarding-v2.json');

const create = (source: number, destination: number, chance?: number): ItemSource => ({ kind: 'create', source, destination, ...(chance === undefined ? {} : { chance }) });

/** The onboarding fixture with the design's drop table patched in. `mutate` can change the patched playbook further. */
function academy(mutate: (pb: Playbook) => void = () => {}): Playbook {
  const pb = loadPlaybookFile(FIXTURE_V2);
  pb.items = { ...pb.items, '12709': [create(12698, 9, 1)], '13089': [create(12704, 9, 0.3)], '29336': [create(29331, 9, 1)] };
  pb.weenies['12698'] = { type: 10, name: 'Sparring Golem' };
  pb.weenies['12704'] = { type: 10, name: 'Carpenter Wasp' };
  pb.weenies['29331'] = { type: 10, name: 'Adolescent Olthoi' };
  mutate(pb);
  return pb;
}

const WEAPON = 4001;
const KIT = { strict: true, weaponWcid: WEAPON };
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const byId = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;

// ----------------------------------------------------------------------------------------------------------------------------- tiny builders

function guide(steps: GuideStep[], extra: Partial<Guide> = {}): Guide {
  return { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true }, ...extra };
}
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
/** A first step with a place: the strict setup only goes to a step the server can place (see the setup goto tests in verify-playtest-planner-strict-fixes.ts). */
const PLACED: Partial<GuideStep> = { pin: { wcid: 600 } };
const writer = (wcid: number, trigger: string, itemWcid: number | null = null): Writer => ({ wcid, trigger, itemWcid, itemName: null });

function pbOf(steps: GuideStep[], o: { writers?: Record<string, Writer[]>; items?: Record<string, ItemSource[]>; weenies?: Record<string, { type: number; name: string | null }>; requires?: Condition[] } = {}): Playbook {
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guide(steps, { requires: o.requires ?? [] }) }, dropped: [],
    writers: o.writers ?? {}, weenies: { '600': { type: 10, name: 'Npc' }, ...(o.weenies ?? {}) }, carriers: {}, items: o.items ?? {},
  };
}

const planS = (pb: Playbook, extra: Record<string, unknown> = {}): Plan => planGuide(pb, 'G', { strict: true, ...extra });

// ------------------------------------------------------------------------------------------------------------------------------------- tests

describe('lootCap', () => {
  it('is 3 for a sure drop, else max(12, ceil(3 / chance)); 12 without a usable chance', () => {
    expect(lootCap(1)).toBe(3);
    expect(lootCap(0.5)).toBe(12); // ceil(3 / 0.5) = 6, floored at 12
    expect(lootCap(0.3)).toBe(12); // ceil(3 / 0.3) = 10 (3 / 0.3 is 10.000000000000002 in doubles), floored at 12
    expect(lootCap(0.25)).toBe(12);
    expect(lootCap(0.2)).toBe(15);
    expect(lootCap(0.1)).toBe(30);
    expect(lootCap(undefined)).toBe(12);
    expect(lootCap(0)).toBe(12);
    expect(lootCap(-1)).toBe(12);
    expect(lootCap('0.3')).toBe(12);
    expect(lootCap(1.5)).toBe(12); // a percentage (30) or a typo is not a chance
  });
});

describe('rolledChance: which corpse drops are probabilistic (the split lootCap makes for the cap)', () => {
  it('a Treasure-bit row with 0 < chance < 1 is probabilistic and returns its chance', () => {
    for (const dest of [8, 9, 10, 12]) expect(rolledChance(create(601, dest, 0.2)), `dest ${dest}`).toBe(0.2);
    expect(rolledChance(create(601, 9, 0.999))).toBe(0.999);
  });

  it('a row without the Treasure bit drops on every kill: never probabilistic, whatever its chance', () => {
    for (const dest of [1, 3, 5, 7]) expect(rolledChance(create(601, dest, 0.2)), `dest ${dest}`).toBeUndefined();
  });

  it('chance 1 is a sure drop; an absent, zero, negative, percentage or non-number chance is unknown: none of them is probabilistic', () => {
    expect(rolledChance(create(601, 9, 1))).toBeUndefined();
    expect(rolledChance(create(601, 9))).toBeUndefined();
    expect(rolledChance(create(601, 9, 0))).toBeUndefined();
    expect(rolledChance(create(601, 9, -0.2))).toBeUndefined();
    expect(rolledChance(create(601, 9, 20))).toBeUndefined();
    expect(rolledChance({ kind: 'create', source: 601, destination: 9, chance: '0.2' })).toBeUndefined();
  });

  it('the plan carries the chance on a probabilistic fightLoot and no chance key on a guaranteed or unknown one', () => {
    const CREATURE = { '601': { type: 10, name: 'Hoarder' } };
    const fl = (src: ItemSource): Action => planS(pbOf([step('a', { hasItem: 700 })], { items: { '700': [src] }, weenies: CREATURE })).steps[0].actions.find((x) => x.kind === 'fightLoot')!;
    expect(fl(create(601, 9, 0.2))).toEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 15, chance: 0.2 });
    for (const sure of [create(601, 9, 1), create(601, 9), create(601, 1, 0.2), create(601, 9, 20)]) expect('chance' in fl(sure), JSON.stringify(sure)).toBe(false);
  });
});

describe('strict TrainingAcademy golden plan', () => {
  const plan = planGuide(academy(), 'TrainingAcademy', KIT);

  it('setup is the only place anything is given or teleported to: reset, kit, one goto to the first step, track', () => {
    expect(plan.setup.map(describeAction)).toEqual([
      'shard reset quests TrainingAcademy', 'shard reset inv', `shard give ${WEAPON}`, 'shard give 5084', 'shard give 12710', 'shard goto step TrainingAcademy greet', 'shard track TrainingAcademy',
    ]);
  });

  it('after setup there is no give, goto, kill, stamp, spawn or regen verb, and no travel carries a fallback', () => {
    const all = plan.steps.flatMap((s) => s.actions);
    expect(all.filter((a) => a.kind === 'shard').map((a) => (a as { verb: string }).verb.split(' ')[0])).not.toContainEqual(expect.stringMatching(/^(give|goto|kill|stamp|spawn|regen|reset)$/));
    expect(all.filter((a): a is Extract<Action, { op: 'travel' }> => a.kind === 'agent' && a.op === 'travel').every((a) => a.fallback === undefined)).toBe(true);
    expect(all.some((a) => a.kind === 'agent' && a.op === 'travel')).toBe(true);
  });

  it('every step is planned (the optional wasps included) and none is a gap or a shortcut', () => {
    expect(plan.steps.map((s) => [s.id, s.mode])).toEqual([
      ['greet', 'real'], ['armor', 'real'], ['training', 'real'], ['wasps', 'real'], ['bellows', 'real'], ['hive', 'real'], ['sentry', 'real'],
    ]);
    expect(plan.mode).toBe('full');
  });

  it('step 3 (training): walk to the golem, fightLoot 12698 for 12709, then hand the token in', () => {
    expect(lines(byId(plan, 'training'))).toEqual([
      'shard navto npc 12698', 'agent travel (600000ms)', 'fightLoot 12698 for 12709 (cap 3)', 'shard navto npc 29320', 'agent travel (600000ms)', 'agent give 12709 "Academy Token" -> 29320 "Training Master"',
    ]);
  });

  it('wasps (optional): fightLoot 12704 for 13089, cap 12 (30% drop: max(12, ceil(3 / 0.3)))', () => {
    const s = byId(plan, 'wasps');
    expect(s.optional).toBe(true);
    expect(s.actions).toContainEqual({ kind: 'fightLoot', creature: 12704, item: 13089, cap: 12, chance: 0.3 });
    expect(lines(s).filter((l) => l.startsWith('shard'))).toEqual(['shard navto npc 12704', 'shard navto npc 30995']);
  });

  it('step 6 (hive): fightLoot 29331 for 29336; the sentry step then only hands the orb in', () => {
    expect(lines(byId(plan, 'hive'))).toEqual(['shard navto npc 29331', 'agent travel (600000ms)', 'fightLoot 29331 for 29336 (cap 3)']);
    const sentry = lines(byId(plan, 'sentry'));
    expect(sentry.some((l) => l.startsWith('fightLoot'))).toBe(false);
    expect(sentry.filter((l) => l.startsWith('agent give'))).toHaveLength(1);
  });

  it('armor is a pickup of the carrier items, flagged expectStamp, with no fallback', () => {
    const pick = byId(plan, 'armor').actions.filter((a) => a.kind === 'agent' && a.op === 'pickUp');
    expect(pick).toHaveLength(3);
    for (const a of pick) expect(a).toMatchObject({ expectStamp: expect.any(String) });
    expect(pick.some((a) => (a as { fallback?: Action }).fallback !== undefined)).toBe(false);
  });

  it('the items nothing sources are given in setup and listed: the Calling Stone for greet, the Bellows for bellows', () => {
    expect(plan.setupItems).toEqual([{ wcid: 5084, name: 'Calling Stone', step: 'greet' }, { wcid: 12710, name: 'Bellows', step: 'bellows' }]);
    // The step 8 pass bar: the golem token, the wasp wing and the orb are FOUGHT for, never setup-given.
    expect(distinctSetupItems(plan).map((x) => x.wcid)).toEqual([5084, 12710]);
    expect(plan.mode).toBe('full');
    expect(planGuide(academy(), 'TrainingAcademy', { strict: true }).setup.map(describeAction)).not.toContain(`shard give ${WEAPON}`);
  });

  it('strict implies optional steps even when includeOptional is false, and records no gap note', () => {
    expect(planGuide(academy(), 'TrainingAcademy', { ...KIT, includeOptional: false }).steps[3].mode).toBe('real');
    expect(plan.notes.filter((n) => n.startsWith('strict'))).toEqual([]);
  });
});

describe('strict gaps', () => {
  it('an item only another npc gives is a gap when it is not held: partial-gap, naming the step', () => {
    const p = planGuide(academy((pb) => { pb.items!['5084'] = [{ kind: 'give', source: 30991 }]; }), 'TrainingAcademy', KIT);
    expect(byId(p, 'greet').mode).toBe('gap');
    expect(byId(p, 'bellows').mode).toBe('real');
    expect(p.mode).toBe('partial-gap');
    expect(p.notes.some((n) => n.startsWith('strict gap at step greet'))).toBe(true);
  });

  it('a lone gap with no real step is still partial-gap in strict, and none otherwise', () => {
    expect(classifyGuide([{ mode: 'gap' }], false, true)).toBe('partial-gap');
    expect(classifyGuide([{ mode: 'gap' }], false, false)).toBe('none');
  });

  it('a Give writer whose item has no source is not a gap: setup gives it, listed in setupItems', () => {
    const pb = pbOf([step('a', { stamp: 'S' }, PLACED)], { writers: { s: [writer(600, 'Give', 700)] }, weenies: { '700': { type: 1, name: 'Thing' } } });
    const p = planS(pb);
    expect(p.mode).toBe('full');
    expect(p.setupItems).toEqual([{ wcid: 700, name: 'Thing', step: 'a' }]);
    expect(p.setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard give 700', 'shard goto step G a', 'shard track G']);
    expect(lines(p.steps[0]).some((l) => l.startsWith('shard give'))).toBe(false);
  });

  it('a non-strict plan has no setupItems field', () => {
    expect(planGuide(pbOf([step('a', { hasItem: 700 })]), 'G')).not.toHaveProperty('setupItems');
  });

  it('a give:<npc> source is a gap until the item is held, then not', () => {
    const items = { '700': [{ kind: 'give', source: 601 }] };
    const writers = { s: [writer(600, 'Give', 700)] };
    expect(planS(pbOf([step('a', { stamp: 'S' })], { writers, items })).steps[0].mode).toBe('gap');
    expect(planS(pbOf([step('a', { stamp: 'S' })], { writers, items }), { weaponWcid: WEAPON }).steps[0].mode).toBe('gap');
    const earlier = pbOf([step('a', { hasItem: 700 }), step('b', { stamp: 'S' })], { writers, items: { '700': [{ kind: 'give', source: 601 }] }, requires: [{ hasItem: 700 }] });
    expect(planS(earlier).steps.map((s) => s.mode)).toEqual(['real', 'real']);
  });

  it('stampCount, a stamp min above 1, and a stamp with no writer or carrier are gaps, never a stamp set', () => {
    const p = planS(pbOf([step('a', { stampCount: 'C', need: 3 }), step('b', { stamp: 'D', min: 2 }), step('c', { stamp: 'E' })]));
    expect(p.steps.map((s) => s.mode)).toEqual(['gap', 'gap', 'gap']);
    expect(p.steps.flatMap((s) => s.actions)).toEqual([]);
  });
});

describe('strict acquire', () => {
  const hasItem = (items: Record<string, ItemSource[]>, extra: { requires?: Condition[] } = {}) => planS(pbOf([step('a', { hasItem: 700 })], { items, ...extra }));

  it('an item the pack already holds (a requires give) plans nothing', () => {
    const p = hasItem({ '700': [create(601, 9, 1)] }, { requires: [{ hasItem: 700 }] });
    expect(p.steps[0].actions).toEqual([]);
    expect(p.steps[0].mode).toBe('real');
  });

  it('create destinations 8, 9 and 10 are corpse drops; others are not', () => {
    for (const dest of [8, 9, 10]) expect(hasItem({ '700': [create(601, dest, 0.5)] }).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 12, chance: 0.5 });
    // Any other source the planner cannot walk is a gap, not a setup give: the item has a real route the shard must not stand in for.
    for (const unwalkable of [create(601, 0, 0.5), create(601, 3, 1), { kind: 'treasure', source: 601, profile: 1 }, { kind: 'recipe', recipe: 5 }]) {
      const other = hasItem({ '700': [unwalkable] });
      expect(other.steps[0].mode).toBe('gap');
      expect(other.mode).toBe('partial-gap');
      expect(other.setupItems).toEqual([]);
      expect(other.setup.map(describeAction).some((l) => l.startsWith('shard give'))).toBe(false);
      expect(other.notes.join('\n')).toContain(`has sources the strict planner cannot walk (${unwalkable.kind})`);
    }
    // No source at all (an empty list, or an unknown wcid) is the only case setup gives.
    expect(hasItem({ '700': [] }).setupItems).toEqual([{ wcid: 700, name: null, step: 'a' }]);
  });

  describe('anyOf and stamp-route tie-break: no kill when an equal route needs none', () => {
    const CREATURE = { '601': { type: 10, name: 'Hoarder' } };
    const placed: ItemSource = { kind: 'placed', landblock: '0x1' };
    const kills = (st: PlannedStep): boolean => st.actions.some((a) => a.kind === 'fightLoot');

    it('an anyOf of [a dest-1 Creature drop, a placed item] picks the placed item, in either order', () => {
      const items = { '700': [create(601, 1, 1)], '701': [placed] };
      for (const anyOf of [[{ hasItem: 700 }, { hasItem: 701 }], [{ hasItem: 701 }, { hasItem: 700 }]]) {
        const st = planS(pbOf([step('a', { anyOf })], { items, weenies: CREATURE })).steps[0];
        expect(lines(st), JSON.stringify(anyOf)).toEqual(['shard navto item 701', 'agent travel (600000ms)', 'agent pickUp 701']);
      }
    });

    it('an anyOf of [a dest-1 Creature drop, an item the pack already holds] picks the held one', () => {
      const st = planS(pbOf([step('a', { anyOf: [{ hasItem: 700 }, { hasItem: 701 }] })], { items: { '700': [create(601, 1, 1)], '701': [placed] }, weenies: CREATURE, requires: [{ hasItem: 701 }] })).steps[0];
      expect(st.actions).toEqual([]);
    });

    it('an anyOf of a kill and a stamp whose only writer is a Use writer keeps the first leaf, in either order', () => {
      const weenies = { ...CREATURE, '602': { type: 10, name: 'Other' } };
      const items = { '700': [create(601, 1, 1)] };
      // A Use writer is not an item route: it never wins a tie on being kill-free (its emote stamps whatever it stamps), and a kill never loses one to it.
      for (const anyOf of [[{ hasItem: 700 }, { stamp: 'U' }], [{ stamp: 'U' }, { hasItem: 700 }]]) {
        const st = planS(pbOf([step('a', { anyOf })], { writers: { u: [writer(602, 'Use')] }, items, weenies })).steps[0];
        expect(st.actions.some((a) => a.kind === 'fightLoot'), JSON.stringify(anyOf)).toBe('hasItem' in anyOf[0]);
      }
    });

    it('a pickup beats a kill on a tie only from a SURE ground source: an untyped generator (maybe a chest) keeps the first of equals', () => {
      const items = { '700': [create(601, 1, 1)], '701': [{ kind: 'generated', source: 900 } as ItemSource] };
      const killFirst = [{ hasItem: 700 }, { hasItem: 701 }];
      const run = (anyOf: Condition[], generator?: { type: number; name: string | null }) =>
        planS(pbOf([step('a', { anyOf })], { items, weenies: { ...CREATURE, ...(generator ? { '900': generator } : {}) } })).steps[0];
      const kills = (st: PlannedStep): boolean => st.actions.some((a) => a.kind === 'fightLoot');
      // Untyped, or a Chest: no preference, so the first leaf stays (a kill first stays a kill, a pickup first stays a pickup).
      for (const gen of [undefined, { type: 20, name: 'Chest' }]) {
        expect(kills(run(killFirst, gen)), `kill first, ${gen?.name ?? 'untyped'}`).toBe(true);
        expect(kills(run([...killFirst].reverse(), gen)), `pickup first, ${gen?.name ?? 'untyped'}`).toBe(false);
      }
      // A Generic (type 1) generator is a sure pickup: it wins either way.
      const typed = { type: 1, name: 'Item Food Generator' };
      expect(kills(run(killFirst, typed))).toBe(false);
      expect(kills(run([...killFirst].reverse(), typed))).toBe(false);
      // The same through the stamp route pick: two Give writers, one needing a kill, one a generated item.
      const stamp = (writers: Writer[], gen?: { type: number; name: string | null }) =>
        planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: writers }, items, weenies: { ...CREATURE, ...(gen ? { '900': gen } : {}) } })).steps[0];
      const ws = [writer(600, 'Give', 700), writer(600, 'Give', 701)];
      expect(kills(stamp(ws))).toBe(true);
      expect(kills(stamp(ws, typed))).toBe(false);
    });

    it('equal leaves that both kill, or neither, keep the first', () => {
      const items = { '700': [create(601, 1, 1)], '702': [create(602, 1, 1)] };
      const weenies = { ...CREATURE, '602': { type: 10, name: 'Other' } };
      const st = planS(pbOf([step('a', { anyOf: [{ hasItem: 702 }, { hasItem: 700 }] })], { items, weenies })).steps[0];
      expect(st.actions).toContainEqual({ kind: 'fightLoot', creature: 602, item: 702, cap: 3 });
    });

    it('a stamp with two Refuse writers uses the one whose item is already held (a Refuse leaves no spend effect) over a kill', () => {
      const writers = { s: [writer(600, 'Refuse', 700), writer(600, 'Refuse', 701)] };
      const items = { '700': [create(601, 1, 1)], '701': [create(601, 1, 1)] };
      const held = planS(pbOf([step('a', { stamp: 'S' })], { writers, items, weenies: CREATURE, requires: [{ hasItem: 701 }] })).steps[0];
      expect(kills(held)).toBe(false);
      expect(held.actions.map(describeAction).some((l) => l.includes('give 701'))).toBe(true);
      // Nothing held: the first writer, as before.
      expect(planS(pbOf([step('a', { stamp: 'S' })], { writers, items, weenies: CREATURE })).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
    });

    it('a stamp with two Give writers, neither killing, uses the one whose item is already held over a pickup', () => {
      const writers = { s: [writer(600, 'Give', 700), writer(600, 'Give', 701)] };
      const items = { '700': [placed], '701': [placed] };
      const st = planS(pbOf([step('a', { stamp: 'S' })], { writers, items, requires: [{ hasItem: 701 }] })).steps[0];
      expect(st.actions.map(describeAction).some((l) => l.includes('pickUp'))).toBe(false);
      expect(st.actions.map(describeAction).some((l) => l.includes('give 701'))).toBe(true);
      const none = planS(pbOf([step('a', { stamp: 'S' })], { writers, items })).steps[0];
      expect(none.actions.map(describeAction).some((l) => l.includes('pickUp 700'))).toBe(true);
    });

    it('a stamp with two Give writers uses the one whose item is already held, not the first writer that needs a kill', () => {
      const writers = { s: [writer(600, 'Give', 700), writer(600, 'Give', 701)] };
      const items = { '700': [create(601, 1, 1)], '701': [create(601, 1, 1)] };
      const held = planS(pbOf([step('a', { stamp: 'S' })], { writers, items, weenies: CREATURE, requires: [{ hasItem: 701 }] })).steps[0];
      expect(kills(held)).toBe(false);
      expect(held.actions.map(describeAction).some((l) => l.includes('give 701'))).toBe(true);
      // Neither held: the first writer, as before.
      const none = planS(pbOf([step('a', { stamp: 'S' })], { writers, items, weenies: CREATURE })).steps[0];
      expect(none.actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
    });
  });

  describe('create rows ACE puts on a corpse (Contain, or Treasure without Wield)', () => {
    const CREATURE = { '601': { type: 10, name: 'Hoarder' } };
    const PACK = { '601': { type: 21, name: 'Sack' } };
    const plan = (dest: number, weenies: Record<string, { type: number; name: string | null }>, chance?: number) =>
      planS(pbOf([step('a', { hasItem: 700 })], { items: { '700': [create(601, dest, chance)] }, weenies }));

    it('the ACE rule: Contain (1), or Treasure (8) without Wield (2); 10 is not on it', () => {
      const on = [1, 3, 5, 7, 8, 9, 11, 12, 13, 15];
      const off = [0, 2, 4, 6, 10, 14];
      for (const d of on) expect(aceCorpseCreateRow(d), `dest ${d}`).toBe(true);
      for (const d of off) expect(aceCorpseCreateRow(d), `dest ${d}`).toBe(false);
    });

    it('a dest-1 create from a Creature plans navto + travel + fightLoot, capped like any other drop', () => {
      const p = plan(1, CREATURE, 1);
      expect(p.steps[0].mode).toBe('real');
      expect(lines(p.steps[0])).toEqual(['shard navto npc 601', 'agent travel (600000ms)', 'fightLoot 601 for 700 (cap 3)']);
      expect(plan(12, CREATURE, 0.5).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 12, chance: 0.5 });
      expect(plan(3, CREATURE, 1).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
    });

    it('a dest-1 create from a pack (type 21), or from a source the playbook does not know, stays a gap', () => {
      for (const weenies of [PACK, {}]) {
        const p = plan(1, weenies, 1);
        expect(p.steps[0].mode).toBe('gap');
        expect(p.steps[0].actions.some((a) => a.kind === 'fightLoot')).toBe(false);
        expect(p.setupItems).toEqual([]);
        expect(p.notes.join('\n')).toContain('has sources the strict planner cannot walk (create)');
      }
    });

    it('a dest-8 source is unchanged: a drop whatever the source type is', () => {
      for (const weenies of [CREATURE, PACK, {}]) expect(plan(8, weenies, 1).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
    });

    it('a Contain-only drop yields to a placed or generated source (that pickup plan is unchanged), while dest 8, 9, 10 still beat it', () => {
      const placed: ItemSource = { kind: 'placed', landblock: '0x1' };
      const withGround = (dest: number) => planS(pbOf([step('a', { hasItem: 700 })], { items: { '700': [placed, create(601, dest, 1)] }, weenies: CREATURE })).steps[0];
      expect(lines(withGround(1))).toEqual(['shard navto item 700', 'agent travel (600000ms)', 'agent pickUp 700']);
      expect(withGround(9).actions.some((a) => a.kind === 'fightLoot')).toBe(true);
    });

    it('a drop row yields only to a SURE ground pickup: a placed item, or a generated one from a Generic (type 1) generator', () => {
      const gen = (source: number): ItemSource => ({ kind: 'generated', source });
      const run = (dest: number, generator: { type: number; name: string | null } | undefined, ground: ItemSource = gen(900)) =>
        planS(pbOf([step('a', { hasItem: 700 })], { items: { '700': [ground, create(601, dest, 1)] }, weenies: { ...CREATURE, ...(generator ? { '900': generator } : {}) } })).steps[0];
      const kills = (st: PlannedStep): boolean => st.actions.some((a) => a.kind === 'fightLoot');
      const PICKUP = ['shard navto item 700', 'agent travel (600000ms)', 'agent pickUp 700'];
      // A Chest (20), a Container (21: a corpse, pack or shelf the item sits inside), a Creature-typed device (10: a Reward Giver), any other type, or a
      // generator the playbook does not type at all: the kill stays the plan, for a Contain-only row and a rolled one.
      const NOT_SURE: Array<[string, { type: number; name: string | null } | undefined]> = [
        ['chest', { type: 20, name: 'Chest' }], ['container', { type: 21, name: 'Corpse of Abmim ibn Ibsar' }], ['creature device', { type: 10, name: 'Strange Device 4 Reward Giver' }],
        ['other type', { type: 5, name: 'Other' }], ['untyped', undefined],
      ];
      for (const dest of [1, 3, 12]) {
        for (const [what, generator] of NOT_SURE) expect(lines(run(dest, generator)), `${what}, dest ${dest}`).toEqual(['shard navto npc 601', 'agent travel (600000ms)', 'fightLoot 601 for 700 (cap 3)']);
      }
      // dest 9 beats any ground source, as it always did.
      expect(kills(run(9, undefined))).toBe(true);
      // A Generic generator, or a placed item, is a sure pickup that keeps the yield.
      for (const dest of [1, 3, 12]) {
        expect(lines(run(dest, { type: 1, name: 'Item Food Generator' })), `generic, dest ${dest}`).toEqual(PICKUP);
        expect(lines(run(dest, undefined, { kind: 'placed', landblock: '0x1' })), `placed, dest ${dest}`).toEqual(PICKUP);
      }
    });

    it('a row without the Treasure bit ignores its chance: a dest-1 row at 0.01 caps at 3, while a Treasure row at 0.01 keeps its cap', () => {
      expect(plan(1, CREATURE, 0.01).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
      expect(plan(3, CREATURE, 0.5).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 3 });
      expect(plan(12, CREATURE, 0.01).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 300, chance: 0.01 });
      expect(plan(9, CREATURE, 0.01).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 300, chance: 0.01 });
    });

    it('a Wield-only or other non-corpse destination from a Creature stays a gap', () => {
      for (const d of [0, 2, 4]) expect(plan(d, CREATURE, 1).steps[0].mode, `dest ${d}`).toBe('gap');
    });

    it('isCorpseDrop: only a create source with a numeric source and destination', () => {
      const pb = pbOf([step('a', { hasItem: 700 })], { weenies: CREATURE });
      expect(isCorpseDrop(pb, create(601, 1))).toBe(true);
      expect(isCorpseDrop(pb, { kind: 'placed', source: 601, destination: 1 })).toBe(false);
      expect(isCorpseDrop(pb, { kind: 'create', source: '601', destination: 1 })).toBe(false);
    });
  });

  it('a missing chance caps at 12', () => {
    expect(hasItem({ '700': [create(601, 9)] }).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 12 });
  });

  it('a corpse drop beats a placed source; a placed or generated source alone is a pickup with no fallback', () => {
    expect(hasItem({ '700': [{ kind: 'placed', landblock: '0x1' }, create(601, 9, 1)] }).steps[0].actions.some((a) => a.kind === 'fightLoot')).toBe(true);
    for (const kind of ['placed', 'generated']) {
      const acts = hasItem({ '700': [{ kind, source: 'g', landblock: '0x1' }] }).steps[0].actions;
      expect(acts.map(describeAction)).toEqual(['shard navto item 700', 'agent travel (600000ms)', 'agent pickUp 700']);
    }
  });

  it('a count above 1 that is not held is a gap (fightLoot ends at one)', () => {
    const p = planS(pbOf([step('a', { hasItem: 700, count: 2 })], { items: { '700': [create(601, 9, 1)] } }));
    expect(p.steps[0].mode).toBe('gap');
  });
});

describe('strict fights', () => {
  it('a kill leaf walks to the creature and fights it, count from need', () => {
    const p = planS(pbOf([step('a', { kill: [601, 602], need: 4 })]));
    expect(p.steps[0]).toMatchObject({ mode: 'kill' });
    expect(lines(p.steps[0])).toEqual(['shard navto npc 601', 'agent travel (600000ms)', 'fight 601 x4']);
    expect(p.steps[0].actions[2]).toEqual({ kind: 'fight', creature: 601, count: 4 });
    expect(p.mode).toBe('full');
  });

  it('a Death writer is a fight of the writer, not a kill verb', () => {
    const p = planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(601, 'Death')] }, weenies: { '601': { type: 10, name: 'Beast' } } }));
    expect(p.steps[0].actions[2]).toEqual({ kind: 'fight', creature: 601, count: 1 });
  });

  it('the weapon give is planned only when weaponWcid is given', () => {
    const pb = pbOf([step('a', { kill: 601, need: 1 }, PLACED)]);
    expect(planS(pb).setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard goto step G a', 'shard track G']);
    expect(planS(pb, { weaponWcid: WEAPON }).notes).toEqual([]);
    expect(planS(pb, { weaponWcid: WEAPON }).setup.map(describeAction)).toContain(`shard give ${WEAPON}`);
  });

  it('a non-strict plan is unchanged: kill verb, give verb, a travel fallback', () => {
    const p = planGuide(pbOf([step('a', { kill: 601, need: 1 })]), 'G');
    expect(lines(p.steps[0])).toEqual(['shard kill 601']);
    expect(p.setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });
});

describe('strict wrapped steps', () => {
  /** Guide G has one wrapper step `w` over inner guide I's steps up to `i2`. */
  function wrapped(inner: GuideStep[], o: Parameters<typeof pbOf>[1] = {}): Playbook {
    const pb = pbOf([step('w', { manual: true }, { guide: { id: 'I', through: inner[inner.length - 1].id } })], o);
    pb.guides.G.steps[0] = step('w', { stamp: 'WDone' }, { guide: { id: 'I', through: inner[inner.length - 1].id }, pin: { wcid: 600 } });
    pb.guides.I = { ...guide(inner), id: 'I' };
    return pb;
  }

  it('the partial-gap note names the wrapped sub-step and its reason', () => {
    const pb = wrapped([step('i1', { hasItem: 700 }), step('i2', { hasItem: 701, count: 2 })], { items: { '700': [create(601, 9, 1)], '701': [create(601, 9, 1)] } });
    const p = planS(pb);
    expect(p.mode).toBe('partial-gap');
    expect(p.notes).toContainEqual(expect.stringMatching(/^strict gap at step w\/i2: .*item 701.*strict plans acquire one at a time, 2 wanted/));
    expect(p.notes.some((n) => n.includes('wraps'))).toBe(false);
  });

  it('two sub-steps that need the same item plan one acquire', () => {
    const pb = wrapped([step('i1', { hasItem: 700 }), step('i2', { hasItem: 700 })], { items: { '700': [create(601, 9, 1)] } });
    const acts = planS(pb).steps[0].actions;
    expect(acts.filter((a) => a.kind === 'fightLoot')).toEqual([{ kind: 'fightLoot', creature: 601, item: 700, cap: 3 }]);
  });

  it('an allOf of two leaves that need the same item plans one acquire too', () => {
    const pb = pbOf([step('a', { allOf: [{ hasItem: 700 }, { handIn: 700, npc: 600 }] })], { items: { '700': [create(601, 9, 1)] } });
    const acts = planS(pb).steps[0].actions;
    expect(acts.filter((a) => a.kind === 'fightLoot')).toHaveLength(1);
    expect(acts.filter((a) => a.kind === 'agent' && a.op === 'give')).toHaveLength(1);
  });
});

describe('strict setup items rank below a real route', () => {
  it('anyOf: a corpse drop beats an item with no source, whatever the order', () => {
    for (const anyOf of [[{ hasItem: 700 }, { hasItem: 701 }], [{ hasItem: 701 }, { hasItem: 700 }]]) {
      const p = planS(pbOf([step('a', { anyOf })], { items: { '701': [create(601, 9, 1)] } }));
      expect(p.setupItems).toEqual([]);
      expect(p.steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 701, cap: 3 });
    }
  });

  it('a stamp with a Give writer needing an unsourced item and a Death writer plans the fight', () => {
    const p = planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(600, 'Give', 700), writer(601, 'Death')] }, weenies: { '601': { type: 10, name: 'Beast' } } }));
    expect(p.setupItems).toEqual([]);
    expect(p.steps[0].actions.some((a) => a.kind === 'fight')).toBe(true);
    expect(p.steps[0].actions.some((a) => a.kind === 'agent' && a.op === 'give')).toBe(false);
  });

  it('with no real alternative the setup give still stands', () => {
    const p = planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(600, 'Give', 700)] } }));
    expect(p.setupItems).toHaveLength(1);
  });
});

describe('distinctSetupItems', () => {
  it('lists an item needed twice once, while setup still gives it once per need', () => {
    const p = planS(pbOf([step('a', { handIn: 700, npc: 600 }), step('b', { handIn: 700, npc: 600 })]));
    expect(p.setupItems).toHaveLength(2);
    expect(p.setup.map(describeAction).filter((l) => l === 'shard give 700')).toHaveLength(2);
    expect(distinctSetupItems(p)).toEqual([{ wcid: 700, name: null, step: 'a' }]);
  });
});

describe('strict setup has at most one goto', () => {
  const gotos = (p: Plan): string[] => p.setup.map(describeAction).filter((l) => l.startsWith('shard goto '));

  it('TrainingAcademy (untrackOnLeave set): exactly one, to the first step', () => {
    const p = planGuide(academy(), 'TrainingAcademy', KIT);
    expect(p.setup.length).toBeGreaterThan(0);
    expect(gotos(p)).toEqual(['shard goto step TrainingAcademy greet']);
  });

  it('a guide with untrackOnLeave, and one without, each get one goto; non-strict untrackOnLeave keeps its one', () => {
    const steps = [step('a', { hasItem: 700 }, PLACED), step('b', { kill: 601, need: 1 })];
    const items = { '700': [create(601, 9, 1)] };
    const withLeave = pbOf(steps, { items });
    withLeave.guides.G.untrackOnLeave = 'set';
    expect(gotos(planS(withLeave, { weaponWcid: WEAPON }))).toEqual(['shard goto step G a']);
    expect(gotos(planS(pbOf(steps, { items })))).toEqual(['shard goto step G a']);
    expect(gotos(planGuide(withLeave, 'G'))).toEqual(['shard goto step G a']);
  });

  it('with requires gives, setup items and a weapon, still one goto, placed before track', () => {
    const pb = pbOf([step('a', { handIn: 701, npc: 600 }, PLACED)], { requires: [{ hasItem: 702 }, { stamp: 'R' }] });
    pb.guides.G.untrackOnLeave = 'set';
    const p = planS(pb, { weaponWcid: WEAPON });
    expect(gotos(p)).toHaveLength(1);
    const lines2 = p.setup.map(describeAction);
    expect(lines2.indexOf('shard goto step G a')).toBe(lines2.length - 2);
  });
});

describe('strict anyOf and stamp ranking: a setup leaf is below a real route of any mode, above a gap', () => {
  const handIn = { handIn: 700, npc: 600 };
  const kill = { kill: 601, need: 1 };

  it('anyOf [handIn of an unsourced item, kill] plans the fight in both orders, with no setup items', () => {
    for (const anyOf of [[handIn, kill], [kill, handIn]]) {
      const p = planS(pbOf([step('a', { anyOf })]));
      expect(p.setupItems).toEqual([]);
      expect(p.steps[0].mode).toBe('kill');
      expect(p.steps[0].actions).toContainEqual({ kind: 'fight', creature: 601, count: 1 });
    }
  });

  it('a setup leaf still beats a gap alternative, in both orders', () => {
    const gap = { stampCount: 'C', need: 3 };
    for (const anyOf of [[handIn, gap], [gap, handIn]]) {
      const p = planS(pbOf([step('a', { anyOf })]));
      expect(p.steps[0].mode).toBe('real');
      expect(p.setupItems).toHaveLength(1);
    }
  });

  it('a stamp with a Give writer on an unsourced item and a Death writer plans the fight', () => {
    const p = planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(600, 'Give', 700), writer(601, 'Death')] } }));
    expect(p.steps[0].mode).toBe('kill');
    expect(p.setupItems).toEqual([]);
  });
});

describe('strict needs a playbook with items', () => {
  it('a schema 1 playbook (or one with no items) throws', () => {
    const pb = pbOf([step('a', { hasItem: 700 })]);
    pb.schema = 1;
    expect(() => planS(pb)).toThrow(/schema 2 playbook with items/);
    const noItems = pbOf([step('a', { hasItem: 700 })]);
    delete noItems.items;
    expect(() => planS(noItems)).toThrow(/schema 2 playbook with items/);
    expect(() => planGuide(pb, 'G')).not.toThrow();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------- hand-in of every item

describe('a hand-in that takes every listed item (`each`)', () => {
  const items = { '700': [create(601, 9, 1)], '701': [create(602, 9, 1)], '702': [create(603, 9, 1)] };
  const weenies = { '601': { type: 10, name: 'A' }, '602': { type: 10, name: 'B' }, '603': { type: 10, name: 'C' } };
  const all = { handIn: [700, 701, 702], npc: 600, each: true };

  it('gets every item and then gives each one to the npc, one at a time, before the step is checked', () => {
    const s = byId(planS(pbOf([step('a', all)], { items, weenies })), 'a');
    expect(s.mode).toBe('real');
    const got = s.actions.flatMap((a): Array<number | string> => (a.kind === 'fightLoot' ? [a.item] : a.kind === 'agent' && a.op === 'give' ? [`give ${a.item!.wcid}`] : []));
    expect(got).toEqual([700, 701, 702, 'give 700', 'give 701', 'give 702']);
    expect(s.post).toMatchObject({ kind: 'step', stepId: 'a', state: 'done' });
  });

  it('without `each` the same list still takes one item', () => {
    const s = byId(planS(pbOf([step('a', { handIn: [700, 701, 702], npc: 600 })], { items, weenies })), 'a');
    expect(s.actions.filter((a) => a.kind === 'agent' && a.op === 'give')).toHaveLength(1);
  });

  it('a gap in any one item is the step\'s gap, names that item, and leaves no partial plan', () => {
    // 701 is given only for a hand-in of an item the plan does not have.
    const unwalkable: ItemSource[] = [{ kind: 'give', source: 600, for: 888 }];
    const s = byId(planS(pbOf([step('a', all)], { items: { ...items, '701': unwalkable, '888': unwalkable }, weenies })), 'a');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
    expect(s.note).toContain('item 701');
    expect(s.note).not.toContain('item 700');
  });

  it('an item used up getting another of the listed ones is a gap that names it, not a hand-in of what is no longer carried', () => {
    // 701 is made by using tool 710 on 700, which uses the 700 up. Got after 700 it takes that one; got before, a second 700 is fetched.
    const pb = (handIn: number[]): Playbook => ({
      ...pbOf([step('a', { handIn, npc: 600, each: true })], { items: { ...items, '701': [{ kind: 'recipe', recipe: 5 }], '710': [create(604, 9, 1)] }, weenies: { ...weenies, '604': { type: 10, name: 'D' } } }),
      recipes: { '5': { pairs: [[710, 700]], toolUse: 0, targetUse: 1 } },
    });
    const at = (handIn: number[]) => byId(planS(pb(handIn), { combine: true }), 'a');
    const s = at([700, 701]);
    expect(s.note).toMatch(/each hand-in, item 700[^:]*: used up getting another of the items/);
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
    expect(at([701, 700]).mode).toBe('real');
  });

  it('every listed item counts as needed by the step: an earlier any-one hand-in does not give away a held one', () => {
    const p = planS(pbOf([
      step('get', { hasItem: 701 }),
      step('one', { handIn: [703, 701], npc: 600 }),
      step('rest', { handIn: [701, 702], npc: 600, each: true }),
    ], { items: { ...items, '703': [create(601, 9, 1)] }, weenies }));
    const given = byId(p, 'one').actions.flatMap((a) => (a.kind === 'agent' && a.op === 'give' ? [a.item!.wcid] : []));
    expect(given).toEqual([703]);
  });

  it('a later step whose stamp those hand-ins write has nothing left to do and no notdone check', () => {
    const writers = { done: [700, 701, 702].map((w) => writer(600, 'Give', w)) };
    const p = planS(pbOf([step('a', all, PLACED), step('b', { stamp: 'Done' })], { items, weenies, writers }));
    expect(byId(p, 'b')).toMatchObject({ mode: 'real', actions: [], pre: { kind: 'none' }, post: { kind: 'step', stepId: 'b', state: 'done' } });
    expect(p.mode).toBe('full');
    // A stamp that one more item writes is not done by these hand-ins.
    const more = planS(pbOf([step('a', all, PLACED), step('b', { stamp: 'Done' })], { items: { ...items, '703': [create(601, 9, 1)] }, weenies, writers: { done: [...writers.done, writer(600, 'Give', 703)] } }));
    expect(byId(more, 'b').actions.length).toBeGreaterThan(0);
  });

  it('a plan that is not strict gives every item from the shard and hands each over', () => {
    const s = byId(planGuide(pbOf([step('a', all)], { items, weenies }), 'G', {}), 'a');
    expect(s.actions.filter((a) => a.kind === 'agent' && a.op === 'give')).toHaveLength(3);
  });
});
