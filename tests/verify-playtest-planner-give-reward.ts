/**
 * tools/playtest planner, strict mode: an NPC's give-reward counts as held after the hand-in. A `give:<npc>` item is only usable when the pack already
 * holds it (`acquire` rule 4), and nothing recorded that a hand-in to that NPC puts it there, so a later step that needs the reward (the guide's own
 * `return`) came out as a gap although the run had just earned it. Pure: no browser, no shard; the fixture below is a made-up playbook.
 *
 *  - a hand-in (a `handIn` step, or a Give-trigger stamp writer) to the giver makes every `give:<giver>` item held;
 *  - without that hand-in, or after a hand-in to somebody else, or after only a talk, the item is still a gap;
 *  - a wrapped step whose own done condition is `anyOf hasItem` stops planning the remaining belongings of an allOf once one exchange has earned a reward
 *    (the HauntedMansion pattern: its `item` step is `anyOf` three rewards, its inner `heirlooms` step is `allOf` three Give stamps);
 *  - a step whose done condition is NOT a pack check keeps every part of its allOf.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, Writer } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const GIVER = 900;
const OTHER = 901;
const KEY = 801; // handed to the giver
const REWARD = 802; // given back (give:GIVER)
const REWARD_B = 803;
const REWARD_C = 804;
const ALSO_PLACED = 805; // given by the giver AND lying in the world
const CHEST_A = 811;
const CHEST_B = 812;
const CHEST_C = 813;

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (id: string, steps: GuideStep[]): Guide => ({ id, title: id, tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const give = (wcid: number, itemWcid: number, trigger = 'Give'): Writer => ({ wcid, trigger, itemWcid, itemName: null });
const placed: ItemSource = { kind: 'placed', landblock: '0x0101' } as ItemSource;
const givenBy = (npc: number): ItemSource => ({ kind: 'give', source: npc });
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;

function pbOf(guides: Guide[], writers: Record<string, Writer[]> = {}): Playbook {
  const weenies: Playbook['weenies'] = { [String(GIVER)]: { type: 10, name: 'Giver' }, [String(OTHER)]: { type: 10, name: 'Other' } };
  for (const w of [KEY, ALSO_PLACED, REWARD, REWARD_B, REWARD_C, CHEST_A, CHEST_B, CHEST_C]) weenies[String(w)] = { type: 1, name: `Thing ${w}` };
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: Object.fromEntries(guides.map((g) => [g.id, g])), dropped: [], writers, weenies, carriers: {},
    items: {
      [String(KEY)]: [placed], [String(CHEST_A)]: [placed], [String(CHEST_B)]: [placed], [String(CHEST_C)]: [placed],
      [String(ALSO_PLACED)]: [placed, givenBy(GIVER)], [String(REWARD)]: [givenBy(GIVER)], [String(REWARD_B)]: [givenBy(GIVER)], [String(REWARD_C)]: [givenBy(GIVER)],
    },
  };
}
const planG = (pb: Playbook, id = 'G'): Plan => planGuide(pb, id, { strict: true, weaponWcid: 331 });

describe('a later step that needs an NPC give-reward', () => {
  it('after a hand-in step to the giver: the reward is held, so the step is real and plans nothing', () => {
    const g = guideOf('G', [step('turnin', { handIn: KEY, npc: GIVER }, { npc: GIVER }), step('use', { hasItem: REWARD })]);
    const p = planG(pbOf([g]));
    expect(stepOf(p, 'turnin').mode).toBe('real');
    expect(stepOf(p, 'use').mode).toBe('real');
    expect(stepOf(p, 'use').actions).toEqual([]);
    // `use` reads done as soon as the hand-in earns the item, so its pre assertion is dropped as a latch (the hasItem fixture only): wired, never a gap.
    expect(p.mode).toBe('wired');
    expect(stepOf(p, 'use').note).toContain('latched-by:turnin');
    expect(p.notes.filter((n) => n.includes('strict gap'))).toEqual([]);
  });

  it('after a Give-trigger stamp writer that takes the item: the reward is held', () => {
    const g = guideOf('G', [step('turnin', { stamp: 'Q' }, { npc: GIVER }), step('use', { hasItem: REWARD })]);
    const p = planG(pbOf([g], { q: [give(GIVER, KEY)] }));
    expect(stepOf(p, 'turnin').mode).toBe('real');
    expect(lines(stepOf(p, 'turnin')).some((l) => l.includes(`give ${KEY}`) || l.includes(String(KEY)))).toBe(true);
    expect(stepOf(p, 'use')).toMatchObject({ mode: 'real', actions: [] });
  });

  it('control, no hand-in: the same step is still a gap that names the giver', () => {
    const p = planG(pbOf([guideOf('G', [step('use', { hasItem: REWARD })])]));
    expect(stepOf(p, 'use').mode).toBe('gap');
    expect(stepOf(p, 'use').note).toContain(`only given by npc ${GIVER}`);
    expect(p.mode).toBe('partial-gap');
  });

  it('control, a hand-in to a DIFFERENT npc, or only a talk to the giver: still a gap', () => {
    const other = guideOf('G', [step('turnin', { handIn: KEY, npc: OTHER }, { npc: OTHER }), step('use', { hasItem: REWARD })]);
    expect(stepOf(planG(pbOf([other])), 'use').mode).toBe('gap');
    const talk = guideOf('G', [step('talk', { talk: GIVER }, { npc: GIVER }), step('use', { hasItem: REWARD })]);
    expect(stepOf(planG(pbOf([talk])), 'use').mode).toBe('gap');
  });

  it('a Refuse-trigger writer hands nothing back: the reward is still a gap', () => {
    const g = guideOf('G', [step('turnin', { stamp: 'Q' }, { npc: GIVER }), step('use', { hasItem: REWARD })]);
    expect(stepOf(planG(pbOf([g], { q: [give(GIVER, KEY, 'Refuse')] })), 'use').mode).toBe('gap');
  });

  it('an item the NPC gives but that also has a walkable route is still acquired that way (the hand-in is no evidence it came from the NPC)', () => {
    const g = guideOf('G', [step('turnin', { handIn: KEY, npc: GIVER }, { npc: GIVER }), step('use', { hasItem: ALSO_PLACED })]);
    const use = stepOf(planG(pbOf([g])), 'use');
    expect(use.mode).toBe('real');
    expect(use.actions.some((a) => a.kind === 'agent' && a.op === 'pickUp')).toBe(true);
  });

  it('a hand-in that comes AFTER the step does not help it (order matters)', () => {
    const g = guideOf('G', [step('use', { hasItem: REWARD }), step('turnin', { handIn: KEY, npc: GIVER }, { npc: GIVER })]);
    expect(stepOf(planG(pbOf([g])), 'use').mode).toBe('gap');
  });

  it('non-strict plans are unchanged: the hand-in records no reward', () => {
    const g = guideOf('G', [step('turnin', { handIn: KEY, npc: GIVER }, { npc: GIVER }), step('use', { hasItem: REWARD })]);
    const p = planGuide(pbOf([g]), 'G', { pickups: true });
    // The non-strict hasItem leaf is the shard shortcut it always was.
    expect(stepOf(p, 'use').mode).toBe('shortcut');
  });
});

/** The HauntedMansion shape: the wrapper's done is anyOf of the rewards; the inner step is an allOf of three Give stamps, each taking a different chest item. */
function wrapped(done: Condition): Playbook {
  const inner = guideOf('I', [step('talk', { talk: GIVER }, { npc: GIVER }), step('belongings', { allOf: [{ stamp: 'QA' }, { stamp: 'QB' }, { stamp: 'QC' }] }, { npc: GIVER, optional: true })]);
  const outer = guideOf('G', [
    step('item', done, { npc: GIVER, guide: { id: 'I', through: 'belongings' } }),
    step('return', { stamp: 'R' }, { npc: OTHER }),
  ]);
  return pbOf([outer, inner], {
    qa: [give(GIVER, CHEST_A)], qb: [give(GIVER, CHEST_B)], qc: [give(GIVER, CHEST_C)],
    r: [give(OTHER, REWARD, 'Refuse')],
  });
}
const anyReward: Condition = { anyOf: [{ hasItem: REWARD }, { hasItem: REWARD_B }, { hasItem: REWARD_C }] };

describe('a wrapped step whose done condition one reward satisfies (HauntedMansion pattern)', () => {
  it('the done condition is anyOf hasItem: only the first exchange is planned, and the later return step is real, not a gap', () => {
    const p = planG(wrapped(anyReward));
    const item = stepOf(p, 'item');
    expect(item.mode).toBe('real');
    const belongings = item.sub!.find((s) => s.id === 'item/belongings')!;
    const walked = lines(belongings).filter((l) => l.includes(`${CHEST_A}`) || l.includes(`${CHEST_B}`) || l.includes(`${CHEST_C}`));
    expect(walked.some((l) => l.includes(`${CHEST_A}`))).toBe(true);
    expect(walked.some((l) => l.includes(`${CHEST_B}`) || l.includes(`${CHEST_C}`))).toBe(false);
    expect(belongings.note).toContain('2 later parts of this allOf not planned');
    expect(stepOf(p, 'return')).toMatchObject({ mode: 'real' });
    expect(p.mode).not.toBe('partial-gap');
  });

  it('control: when the done condition is not a pack check, every belonging is still planned', () => {
    const p = planG(wrapped({ stamp: 'QC' }));
    const belongings = stepOf(p, 'item').sub!.find((s) => s.id === 'item/belongings')!;
    for (const chest of [CHEST_A, CHEST_B, CHEST_C]) expect(lines(belongings).some((l) => l.includes(String(chest)))).toBe(true);
    expect(belongings.note ?? '').not.toContain('not planned');
  });

  it('control: when the pack already satisfies the done condition before the step, nothing is dropped', () => {
    // A setup-given item (no source anywhere) satisfies the step's own check from the start; the step is not shortened on that account.
    const pb = wrapped({ anyOf: [{ hasItem: 777 }, { hasItem: REWARD }] });
    const g = pb.guides.G;
    g.requires = [{ hasItem: 777 }];
    const belongings = stepOf(planG(pb), 'item').sub!.find((s) => s.id === 'item/belongings')!;
    for (const chest of [CHEST_A, CHEST_B, CHEST_C]) expect(lines(belongings).some((l) => l.includes(String(chest)))).toBe(true);
  });
});
