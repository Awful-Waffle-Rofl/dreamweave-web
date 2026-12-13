/**
 * tools/playtest planner, strict mode (strict-playtest-design step 4). Pure: no browser, no shard. The golden plan is TrainingAcademy from the committed
 * schema-2 onboarding fixture with the drop sources the design's table lists (Academy Token 12709 from golem 12698, Wasp Wing 13089 from wasp 12704
 * at 30%, Protection Orb 29336 from olthoi 29331) patched in, because ACE's exporter only learns them with the step 1 playbook fix.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadPlaybookFile, type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type Writer } from '../tools/playtest/playbook.ts';
import { classifyGuide, describeAction, lootCap, planGuide, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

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
const KIT = { strict: true, weaponWcid: WEAPON, startItems: [5084, 12710] };
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const byId = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;

// ----------------------------------------------------------------------------------------------------------------------------- tiny builders

function guide(steps: GuideStep[], extra: Partial<Guide> = {}): Guide {
  return { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true }, ...extra };
}
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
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
  it('is ceil(3 / chance), 12 without a usable chance', () => {
    expect(lootCap(1)).toBe(3);
    expect(lootCap(0.5)).toBe(6);
    expect(lootCap(0.3)).toBe(10); // 3 / 0.3 is 10.000000000000002 in doubles: the epsilon keeps it 10, not 11
    expect(lootCap(0.25)).toBe(12);
    expect(lootCap(undefined)).toBe(12);
    expect(lootCap(0)).toBe(12);
    expect(lootCap(-1)).toBe(12);
    expect(lootCap(1.5)).toBe(12);
    expect(lootCap('0.3')).toBe(12);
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
      'shard navto npc 12698', 'agent travel (120000ms)', 'fightLoot 12698 for 12709 (cap 3)', 'shard navto npc 29320', 'agent travel (120000ms)', 'agent give 12709 "Academy Token" -> 29320 "Training Master"',
    ]);
  });

  it('wasps (optional): fightLoot 12704 for 13089, cap ceil(3 / 0.3) = 10 (the design text says 12, the formula gives 10)', () => {
    const s = byId(plan, 'wasps');
    expect(s.optional).toBe(true);
    expect(s.actions).toContainEqual({ kind: 'fightLoot', creature: 12704, item: 13089, cap: 10 });
    expect(lines(s).filter((l) => l.startsWith('shard'))).toEqual(['shard navto npc 12704', 'shard navto npc 30995']);
  });

  it('step 6 (hive): fightLoot 29331 for 29336; the sentry step then only hands the orb in', () => {
    expect(lines(byId(plan, 'hive'))).toEqual(['shard navto npc 29331', 'agent travel (120000ms)', 'fightLoot 29331 for 29336 (cap 3)']);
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

  it('strict implies optional steps even when includeOptional is false, and records no gap note', () => {
    expect(planGuide(academy(), 'TrainingAcademy', { ...KIT, includeOptional: false }).steps[3].mode).toBe('real');
    expect(plan.notes.filter((n) => n.startsWith('strict'))).toEqual([]);
  });
});

describe('strict gaps', () => {
  it('an item with no source is a gap: partial-gap, naming the step', () => {
    const p = planGuide(academy(), 'TrainingAcademy', { strict: true, weaponWcid: WEAPON });
    expect(byId(p, 'greet').mode).toBe('gap');
    expect(byId(p, 'bellows').mode).toBe('gap');
    expect(p.mode).toBe('partial-gap');
    expect(p.notes.some((n) => n.startsWith('strict gap at step greet'))).toBe(true);
    expect(p.notes.some((n) => n.startsWith('strict gap at step bellows'))).toBe(true);
  });

  it('a lone gap with no real step is still partial-gap in strict, and none otherwise', () => {
    expect(classifyGuide([{ mode: 'gap' }], false, true)).toBe('partial-gap');
    expect(classifyGuide([{ mode: 'gap' }], false, false)).toBe('none');
  });

  it('a Give writer whose item has no source: gap, no give', () => {
    const pb = pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(600, 'Give', 700)] }, weenies: { '700': { type: 1, name: 'Thing' } } });
    const p = planS(pb);
    expect(p.mode).toBe('partial-gap');
    expect(p.steps[0]).toMatchObject({ mode: 'gap', actions: [] });
    expect(p.steps[0].note).toContain('item 700 "Thing": no source in the playbook');
  });

  it('a give:<npc> source is a gap until the item is held, then not', () => {
    const items = { '700': [{ kind: 'give', source: 601 }] };
    const writers = { s: [writer(600, 'Give', 700)] };
    expect(planS(pbOf([step('a', { stamp: 'S' })], { writers, items })).steps[0].mode).toBe('gap');
    expect(planS(pbOf([step('a', { stamp: 'S' })], { writers, items }), { startItems: [700] }).steps[0].mode).toBe('real');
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
    for (const dest of [8, 9, 10]) expect(hasItem({ '700': [create(601, dest, 0.5)] }).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 6 });
    expect(hasItem({ '700': [create(601, 0, 0.5)] }).steps[0].mode).toBe('gap');
  });

  it('a missing chance caps at 12', () => {
    expect(hasItem({ '700': [create(601, 9)] }).steps[0].actions).toContainEqual({ kind: 'fightLoot', creature: 601, item: 700, cap: 12 });
  });

  it('a corpse drop beats a placed source; a placed or generated source alone is a pickup with no fallback', () => {
    expect(hasItem({ '700': [{ kind: 'placed', landblock: '0x1' }, create(601, 9, 1)] }).steps[0].actions.some((a) => a.kind === 'fightLoot')).toBe(true);
    for (const kind of ['placed', 'generated']) {
      const acts = hasItem({ '700': [{ kind, source: 'g', landblock: '0x1' }] }).steps[0].actions;
      expect(acts.map(describeAction)).toEqual(['shard navto item 700', 'agent travel (120000ms)', 'agent pickUp 700']);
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
    expect(lines(p.steps[0])).toEqual(['shard navto npc 601', 'agent travel (120000ms)', 'fight 601 x4']);
    expect(p.steps[0].actions[2]).toEqual({ kind: 'fight', creature: 601, count: 4 });
    expect(p.mode).toBe('full');
  });

  it('a Death writer is a fight of the writer, not a kill verb', () => {
    const p = planS(pbOf([step('a', { stamp: 'S' })], { writers: { s: [writer(601, 'Death')] }, weenies: { '601': { type: 10, name: 'Beast' } } }));
    expect(p.steps[0].actions[2]).toEqual({ kind: 'fight', creature: 601, count: 1 });
  });

  it('a plan that fights without a weaponWcid says so', () => {
    const pb = pbOf([step('a', { kill: 601, need: 1 })]);
    expect(planS(pb).notes.some((n) => n.includes('no weaponWcid'))).toBe(true);
    expect(planS(pb, { weaponWcid: WEAPON }).notes).toEqual([]);
    expect(planS(pb, { weaponWcid: WEAPON }).setup.map(describeAction)).toContain(`shard give ${WEAPON}`);
  });

  it('a non-strict plan is unchanged: kill verb, give verb, a travel fallback', () => {
    const p = planGuide(pbOf([step('a', { kill: 601, need: 1 })]), 'G');
    expect(lines(p.steps[0])).toEqual(['shard kill 601']);
    expect(p.setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });
});
