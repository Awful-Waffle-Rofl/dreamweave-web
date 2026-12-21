/**
 * tools/playtest planner, strict mode: a stamp whose only writers are `PickUp` emotes. The server stamps a PickUp only when the item has a `GeneratorId`, or
 * when it is taken off a corpse that is not the picker's own (Player_Inventory VerifyQuest), so the stamp is earned by getting the item the way `acquire` gets
 * it, and only where that can stamp: a corpse drop is `navto npc` + `travel` + `fightLoot`, a generator-spawned ground item is a pickup that expects the stamp.
 * A placed-only writer item is not assumed to stamp, a setup give never stamps, and a held item cannot stamp again, so all three stay a gap.
 * Pure: no browser, no shard. The whole-playbook counts run in the PR body, not here.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, Writer } from '../tools/playtest/playbook.ts';
import { describeAction, pickCarrier, planGuide, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (steps: GuideStep[]): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const pickUp = (wcid: number): Writer => ({ wcid, trigger: 'PickUp', itemWcid: null, itemName: null });
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;

const ITEM = 801;
const BOSS = 900;
const DROP: ItemSource = { kind: 'create', source: BOSS, destination: 9, chance: 1 };
const PLACED: ItemSource = { kind: 'placed', landblock: '0x0101' } as ItemSource;
const GENERATED: ItemSource = { kind: 'generated', source: 77 } as ItemSource;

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

  it('a generator-spawned ground item is real: walk to it and pick it up, expecting the stamp', () => {
    const s = stepOf(plan(pbOf(guideOf([step('get', { stamp: 'Q' })]), { [String(ITEM)]: [GENERATED] })), 'get');
    expect(s.mode).toBe('real');
    expect(s.actions.map((a) => (a.kind === 'agent' ? a.op : a.kind))).toEqual(['shard', 'travel', 'pickUp']);
    expect(s.actions[2]).toMatchObject({ kind: 'agent', op: 'pickUp', expectStamp: 'Q' });
    expect(s.note ?? '').not.toContain('no writer the agent can trigger');
  });

  it('a placed-only writer item stays a gap: the playbook cannot say a pickup of it stamps', () => {
    const p = plan(pbOf(guideOf([step('get', { stamp: 'Q' })]), { [String(ITEM)]: [PLACED] }));
    const s = stepOf(p, 'get');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
    expect(p.mode).toBe('partial-gap');
  });

  it('a real leaf carries no stale "no writer the agent can trigger" note', () => {
    const s = stepOf(plan(pbOf(guideOf([step('boss', { stamp: 'Q' })]), { [String(ITEM)]: [DROP] })), 'boss');
    expect(s.note ?? '').not.toContain('no writer');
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

  it('a carrier with a corpse-drop row AND a placed row is looted from the corpse, not picked up off the ground (which would not stamp)', () => {
    const items = { [String(ITEM)]: [DROP, PLACED] };
    const pb = pbOf(guideOf([step('trophies', { stamp: 'Q' })]), items, { writers: { q: [pickUp(ITEM)] }, carriers: { q: [ITEM] } });
    const s = stepOf(plan(pb), 'trophies');
    expect(s.mode).toBe('real');
    expect(lines(s)).toEqual([`shard navto npc ${BOSS}`, 'agent travel (600000ms)', `fightLoot ${BOSS} for ${ITEM} (cap 3)`]);
  });

  it('a placed-only carrier with no corpse-drop row is still picked up off the ground (observed to stamp: its generator spawns it)', () => {
    const pb = pbOf(guideOf([step('get', { stamp: 'Q' })]), { [String(ITEM)]: [PLACED] }, { writers: { q: [pickUp(ITEM)] }, carriers: { q: [ITEM] } });
    const s = stepOf(plan(pb), 'get');
    expect(s.mode).toBe('real');
    expect(s.actions[2]).toMatchObject({ kind: 'agent', op: 'pickUp', expectStamp: 'Q' });
  });

  it('pickCarrier skips the carriers the caller names; the default is unchanged', () => {
    const pb = pbOf(guideOf([]), { '1': [PLACED], '2': [GENERATED] }, { carriers: { q: [1, 2] } });
    expect(pickCarrier(pb, 'q')).toBe(2);
    expect(pickCarrier(pb, 'q', (w) => w === 2)).toBe(1);
    expect(pickCarrier(pb, 'q', () => true)).toBeNull();
  });

  it('the stamp effect: a later step that reads the stamp is latched by the looting step', () => {
    // Looting X for stamp Q also leaves Q set, so step B (stamp Q) already holds once A has run: the post-pass drops B's pre assertion and notes who latched it.
    // B itself is a gap here (the pack holds X, so a second pickup could not stamp again), which is what the item effect does.
    const g = guideOf([step('A', { stamp: 'Q' }), step('B', { stamp: 'Q' })]);
    const p = plan(pbOf(g, { [String(ITEM)]: [DROP] }));
    expect(stepOf(p, 'A').mode).toBe('real');
    expect(stepOf(p, 'B').note ?? '').toContain('latched-by:A');
    expect(p.notes.some((n) => n.startsWith('latch:'))).toBe(true);
  });

  it('a held generator-spawned writer item plans no actions and stays a gap', () => {
    const g = guideOf([step('have', { hasItem: ITEM }), step('get', { stamp: 'Q' })]);
    const p = plan(pbOf(g, { [String(ITEM)]: [GENERATED] }));
    expect(stepOf(p, 'have').actions.length).toBeGreaterThan(0);
    const s = stepOf(p, 'get');
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
  });

  it('a PickUp writer that names an item (itemWcid) is not a pickup of its own wcid', () => {
    const pb = pbOf(guideOf([step('boss', { stamp: 'Q' })]), { [String(ITEM)]: [DROP] }, { writers: { q: [{ wcid: ITEM, trigger: 'PickUp', itemWcid: 5, itemName: null }] } });
    expect(stepOf(plan(pb), 'boss').mode).toBe('gap');
  });

  // Catacombs of the Forgotten, 2026-12-20: `item` picked up the jitte for its stamp, then `return` planned `navto item` + `travel` + `pickUp` of the same item
  // again, which failed "can't be picked up" because the pack already held it.
  describe('an item an earlier step picked up is not picked up again by a later step', () => {
    const NPC = 600;
    const withNpc = (items: Record<string, ItemSource[]>): Playbook => pbOf(
      guideOf([step('item', { stamp: 'Q' }), step('return', { handIn: ITEM, npc: NPC })]), items,
      { writers: { q: [pickUp(ITEM)] }, carriers: { q: [ITEM] }, weenies: { [String(ITEM)]: { type: 1, name: 'Relic' }, [String(BOSS)]: { type: 10, name: 'Boss' }, [String(NPC)]: { type: 10, name: 'Warden' } } },
    );
    const pickUps = (s: PlannedStep): number => s.actions.filter((a) => a.kind === 'agent' && a.op === 'pickUp').length;
    const walksToItem = (s: PlannedStep): string[] => lines(s).filter((l) => l.includes(`navto item ${ITEM}`));

    it.each([['a placed carrier', PLACED], ['a generator-spawned carrier', GENERATED]])('%s: `item` picks it up, `return` has no pickUp and no navto of it', (_n, src) => {
      const p = plan(withNpc({ [String(ITEM)]: [src] }));
      const item = stepOf(p, 'item');
      expect(pickUps(item)).toBe(1);
      expect(walksToItem(item)).toHaveLength(1);
      const ret = stepOf(p, 'return');
      expect(pickUps(ret)).toBe(0);
      expect(walksToItem(ret)).toEqual([]);
      // the carrier is credited as ASSUMED: the later step asserts it is held (and fails by name if it is not) instead of relying on it
      expect(ret.actions.find((a) => a.kind === 'shard' && a.verb === `assert item ${ITEM} >=1`)).toBeDefined();
      // the hand-in itself is still planned
      expect(ret.actions.some((a) => a.kind === 'agent' && a.op === 'give')).toBe(true);
    });

    it('control: with no earlier acquiring step the hand-in step still picks the item up itself', () => {
      const pb = pbOf(guideOf([step('return', { handIn: ITEM, npc: NPC })]), { [String(ITEM)]: [PLACED] },
        { weenies: { [String(ITEM)]: { type: 1, name: 'Relic' }, [String(NPC)]: { type: 10, name: 'Warden' } } });
      expect(pickUps(stepOf(plan(pb), 'return'))).toBe(1);
    });
  });
});
