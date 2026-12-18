/**
 * tools/playtest planner, strict mode: a stamp whose only writers are `PickUp` emotes. The server stamps the quest when a player picks the item up off a
 * corpse that is not their own (Player_Inventory VerifyQuest), so the stamp is earned by getting the item the way `acquire` gets it: a corpse drop is
 * `navto npc` + `travel` + `fightLoot`, a ground item is a pickup. A setup give never stamps, and a held item cannot stamp again, so both stay a gap.
 * Pure: no browser, no shard. The whole-playbook counts run in the PR body, not here.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, Writer } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (steps: GuideStep[]): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const pickUp = (wcid: number): Writer => ({ wcid, trigger: 'PickUp', itemWcid: null, itemName: null });
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;

const ITEM = 801;
const BOSS = 900;
const DROP: ItemSource = { kind: 'create', source: BOSS, destination: 9, chance: 1 };
const GROUND: ItemSource = { kind: 'placed', landblock: '0x0101' } as ItemSource;

function pbOf(g: Guide, items: Record<string, ItemSource[]>, extra: Partial<Playbook> = {}): Playbook {
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: g }, dropped: [],
    writers: { q: [pickUp(ITEM)] }, weenies: { [String(ITEM)]: { type: 1, name: 'Relic' }, [String(BOSS)]: { type: 10, name: 'Boss' } },
    carriers: {}, items, ...extra,
  };
}
const plan = (pb: Playbook): Plan => planGuide(pb, 'G', { strict: true, weaponWcid: 331 });

describe('strict stamp whose only writer is PickUp', () => {
  it('a drop-only PickUp writer: navto npc + travel + fightLoot for the writer item', () => {
    const p = plan(pbOf(guideOf([step('boss', { stamp: 'Q' })]), { [String(ITEM)]: [DROP] }));
    const s = stepOf(p, 'boss');
    expect(s.mode).toBe('real');
    expect(lines(s)).toEqual([`shard navto npc ${BOSS}`, 'agent travel (600000ms)', `fightLoot ${BOSS} for ${ITEM} (cap 3)`]);
    expect(p.mode).toBe('full');
  });

  it('the plan leaves the item held: a later hand-in step does not acquire it a second time', () => {
    const g = guideOf([step('boss', { stamp: 'Q' }), step('keep', { hasItem: ITEM })]);
    const p = plan(pbOf(g, { [String(ITEM)]: [DROP] }));
    expect(lines(stepOf(p, 'boss'))).toHaveLength(3);
    expect(stepOf(p, 'keep').actions).toEqual([]);
  });

  it('a ground-source PickUp writer: walk to the item and pick it up', () => {
    const s = stepOf(plan(pbOf(guideOf([step('get', { stamp: 'Q' })]), { [String(ITEM)]: [GROUND] })), 'get');
    expect(s.mode).toBe('real');
    expect(s.actions.map((a) => (a.kind === 'agent' ? a.op : a.kind))).toEqual(['shard', 'travel', 'pickUp']);
  });

  it('a carrier listed for the stamp is a candidate even when it is not a PickUp writer', () => {
    const pb = pbOf(guideOf([step('boss', { stamp: 'Q' })]), { '802': [{ ...DROP }] }, { writers: { q: [{ wcid: 600, trigger: 'Wield', itemWcid: null, itemName: null }] }, carriers: { q: [802] } });
    expect(lines(stepOf(plan(pb), 'boss'))).toEqual([`shard navto npc ${BOSS}`, 'agent travel (600000ms)', `fightLoot ${BOSS} for 802 (cap 3)`]);
  });

  it('a PickUp writer whose item has no source at all stays a gap (a setup give never stamps)', () => {
    const p = plan(pbOf(guideOf([step('boss', { stamp: 'Q' })]), {}));
    const s = stepOf(p, 'boss');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
    expect(p.setupItems ?? []).toEqual([]);
  });

  it('a PickUp writer whose item has a source the planner cannot walk stays a gap', () => {
    const s = stepOf(plan(pbOf(guideOf([step('boss', { stamp: 'Q' })]), { [String(ITEM)]: [{ kind: 'treasure', source: 5, profile: 1 } as ItemSource] })), 'boss');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
  });

  it('a writer item the pack already holds plans no actions: the pickup cannot stamp a second time, so the step stays a gap', () => {
    const g = guideOf([step('have', { hasItem: ITEM }), step('boss', { stamp: 'Q' })]);
    const p = plan(pbOf(g, { [String(ITEM)]: [DROP] }));
    expect(lines(stepOf(p, 'have'))).toHaveLength(3);
    const s = stepOf(p, 'boss');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
  });

  it('a PickUp writer that names an item (itemWcid) is not a pickup of its own wcid', () => {
    const pb = pbOf(guideOf([step('boss', { stamp: 'Q' })]), { [String(ITEM)]: [DROP] }, { writers: { q: [{ wcid: ITEM, trigger: 'PickUp', itemWcid: 5, itemName: null }] } });
    expect(stepOf(plan(pb), 'boss').mode).toBe('gap');
  });
});
