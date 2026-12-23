/**
 * tools/playtest planner, strict: a hand-in that takes any one of several items hands over one the plan already holds (the first listed of those), so it does not
 * go for another. Not one that is only assumed to be held, and not one a later step still needs. Pure: hand-built playbook fixtures.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, Writer } from '../tools/playtest/playbook.ts';
import { planGuide, type PlanOptions } from '../tools/playtest/planner.ts';

const A = 900;
const B = 901;
const MADE = 902;
const NPC = 400;
const OTHER = 401;

const placed: ItemSource[] = [{ kind: 'placed', landblock: '0101' }];
const step = (id: string, done: Condition): GuideStep => ({ id, text: id, done });
const guideOf = (id: string, steps: GuideStep[]): Guide => ({ id, title: id, tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const have = (w: number): Condition => ({ hasItem: w });
const handAny: Condition = { handIn: [A, B], npc: NPC };

function pbOf(steps: GuideStep[], extra: Partial<Playbook> = {}, items: Record<string, ItemSource[]> = {}): Playbook {
  const weenies = Object.fromEntries([NPC, OTHER].map((w) => [String(w), { type: 10, name: `Npc ${w}` }]));
  return { schema: 2, guidesSha: '0123456789abcdef', guides: { G: guideOf('G', steps) }, dropped: [], writers: {}, weenies, carriers: {}, items: { [A]: placed, [B]: placed, ...items }, ...extra };
}

/** The wcids step `id` of guide `guide` hands over. */
function given(pb: Playbook, id = 'hand', guide = 'G', opts: PlanOptions = { strict: true }): number[] {
  return planGuide(pb, guide, opts).steps.find((s) => s.id === id)!.actions.flatMap((a) => (a.kind === 'agent' && a.op === 'give' ? [a.item!.wcid] : []));
}

describe('which of several accepted items is handed in', () => {
  it('the held one, though it is listed second, and nothing is fetched for the hand-in', () => {
    const pb = pbOf([step('get', have(B)), step('hand', handAny)]);
    expect(given(pb)).toEqual([B]);
    expect(planGuide(pb, 'G', { strict: true }).steps[1].actions.some((a) => a.kind === 'agent' && a.op === 'pickUp')).toBe(false);
  });

  it('nothing held: the first listed', () => {
    expect(given(pbOf([step('hand', handAny)]))).toEqual([A]);
  });

  it('both held: the first listed', () => {
    expect(given(pbOf([step('get', { allOf: [have(B), have(A)] }), step('hand', handAny)]))).toEqual([A]);
  });

  it('a held item a later step needs is kept: as an item, as a sole hand-in, for the only writer of its stamp, or as a recipe part', () => {
    const later = (done: Condition, extra: Partial<Playbook> = {}, items: Record<string, ItemSource[]> = {}): number[] =>
      given(pbOf([step('get', have(B)), step('hand', handAny), step('later', done)], extra, items));
    expect(later(have(B))).toEqual([A]);
    expect(later({ allOf: [{ handIn: B, npc: OTHER }] })).toEqual([A]);
    const writer: Writer = { wcid: OTHER, trigger: 'Give', itemWcid: B, itemName: null };
    expect(later({ stamp: 'done' }, { writers: { done: [writer] } })).toEqual([A]);
    expect(later(have(MADE), { recipes: { 1: { pairs: [[B, B + 50]], toolUse: 1, targetUse: 1, makes: 1 } } }, { [MADE]: [{ kind: 'recipe', recipe: 1 }] })).toEqual([A]);
    // another way to satisfy the later step leaves the item free
    expect(later({ handIn: [B, A], npc: OTHER })).toEqual([B]);
  });

  it('an item only assumed to be held (an NPC reward) is not preferred', () => {
    const reward = { [B]: [{ kind: 'give', source: OTHER, for: A + 50 }], [A + 50]: placed };
    expect(given(pbOf([step('trade', { handIn: A + 50, npc: OTHER }), step('hand', handAny)], {}, reward))).toEqual([A]);
  });

  it('inside a wrapped step: the item the wrapped guide already holds', () => {
    const pb = pbOf([step('get', have(B)), step('hand', handAny)]);
    pb.guides.W = guideOf('W', [{ id: 'item', text: 'item', done: { anyOf: [have(MADE), have(MADE + 1)] }, guide: { id: 'G', through: 'hand' } }]);
    expect(given(pb, 'item', 'W')).toEqual([B]);
  });

  it('a plan that is not strict is as before: the first listed', () => {
    expect(given(pbOf([step('get', have(B)), step('hand', handAny)]), 'hand', 'G', {})).toEqual([A]);
  });
});
