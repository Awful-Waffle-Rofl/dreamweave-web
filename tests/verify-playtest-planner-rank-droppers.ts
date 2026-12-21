/**
 * tools/playtest planner, strict mode: the corpse droppers are RANKED before `acquire` cuts them to MAX_NAVTO_WCIDS (8). The playbook lists an item's droppers
 * in string-sort order, so the old cut kept an arbitrary 8: FacilityHubDryreach (a Gold Tumerok Insignia, 29 droppers) kept two far Standard Bearers and dropped
 * the Tumerok Major that spawns in the guide's own dungeon. The keys, strongest first, then wcid ascending: placed at all, placed in one of the guide's
 * landblockSets, higher drop chance. A creature the guide step names is never ranked (the step-source rule). Pure: hand-built playbook fixtures, no browser.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, PlaybookSpawn } from '../tools/playtest/playbook.ts';
import { MAX_NAVTO_WCIDS, planGuide, rankDroppers, type PlannedStep } from '../tools/playtest/planner.ts';

const ITEM = 3695;
const IN_SET = '0xDB76';
const OUT_OF_SET = '0x1111';
/** Ten droppers: wcids 2000..2009, two more than the navto takes. */
const DROPPERS = Array.from({ length: 10 }, (_, i) => 2000 + i);

const spawnIn = (lb: string): PlaybookSpawn => ({ cell: `${lb}0001`, x: 1, y: 2, z: 3, realm: 0, via: 'direct' });
const step = (id: string, done: Condition): GuideStep => ({ id, text: `step ${id}`, done });
const guideOf = (steps: GuideStep[]): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: { dungeon: [IN_SET] }, steps, complete: { allSteps: true } });
const create = (source: number, chance: number): ItemSource => ({ kind: 'create', source, destination: 8, chance });

interface Fixture { chance?: Record<number, number>; spawnAt?: Record<number, string | null>; order?: number[]; done?: Condition }

function pbOf(f: Fixture): Playbook {
  const order = f.order ?? DROPPERS;
  const spawns: Record<string, PlaybookSpawn[]> = {};
  for (const w of DROPPERS) {
    const at = f.spawnAt !== undefined && w in f.spawnAt ? f.spawnAt[w] : OUT_OF_SET;
    if (at !== null) spawns[String(w)] = [spawnIn(at)];
  }
  const weenies = Object.fromEntries(DROPPERS.map((w) => [String(w), { type: 10, name: `Dropper ${w}` }]));
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guideOf([step('get', f.done ?? { hasItem: ITEM, count: 1 })]) }, dropped: [], writers: {}, weenies, carriers: {},
    items: { [String(ITEM)]: order.map((w) => create(w, f.chance?.[w] ?? 0.1)) }, spawns,
  };
}

const planned = (pb: Playbook): PlannedStep => planGuide(pb, 'G', { strict: true }).steps.find((s) => s.id === 'get')!;
const keptOf = (s: PlannedStep): number[] => {
  const fl = s.actions.find((a) => a.kind === 'fightLoot');
  if (fl === undefined || fl.kind !== 'fightLoot') throw new Error('no fightLoot planned');
  return (fl.candidates ?? [{ creature: fl.creature }]).map((c) => c.creature);
};
const kept = (f: Fixture): number[] => keptOf(planned(pbOf(f)));
const sorted = (a: number[]): number[] => [...a].sort((x, y) => x - y);

describe('the cut keeps the best droppers', () => {
  it('the fixture really has more droppers than the navto takes', () => {
    expect(DROPPERS.length).toBeGreaterThan(MAX_NAVTO_WCIDS);
    expect(kept({}).length).toBe(MAX_NAVTO_WCIDS);
  });

  it('placed beats unplaced: the two low-wcid droppers with no spawn at all are the ones cut, whatever their chance', () => {
    const k = kept({ spawnAt: { 2000: null, 2001: null }, chance: { 2000: 0.9, 2001: 0.9 } });
    expect(sorted(k)).toEqual([2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009]);
  });

  it('in-set beats out-of-set: the two high-wcid droppers in a guide landblock set survive although the wcid tiebreak would cut them', () => {
    const k = kept({ spawnAt: { 2008: IN_SET, 2009: IN_SET }, chance: { 2008: 0.01, 2009: 0.01 } });
    expect(sorted(k)).toEqual([2000, 2001, 2002, 2003, 2004, 2005, 2008, 2009]);
  });

  it('higher chance beats lower: the two low-wcid droppers with a low chance are cut, the rest tie on chance', () => {
    const k = kept({ chance: { 2000: 0.02, 2001: 0.02 } });
    expect(sorted(k)).toEqual([2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009]);
  });

  it('the keys are ordered: placed outranks in-set, in-set outranks chance', () => {
    // 2000 is in a set but has no spawn (cannot be: in-set needs a spawn) so: 2001 placed out-of-set with chance 1 loses to 2002 in-set with a tiny chance.
    const k = rankDroppers(
      { pb: pbOf({ spawnAt: { 2000: null, 2002: IN_SET } }), guide: guideOf([]), setsGuide: guideOf([]) },
      [2000, 2001, 2002].map((creature) => ({ creature, cap: 3 })),
      [create(2000, 1), create(2001, 1), create(2002, 0.01)],
    ).map((c) => c.creature);
    expect(k).toEqual([2002, 2001, 2000]);
  });

  it('the cut is deterministic: the playbook order does not change what is kept or the navto text', () => {
    const a = planned(pbOf({ order: DROPPERS }));
    const b = planned(pbOf({ order: [...DROPPERS].reverse() }));
    const c = planned(pbOf({ order: [2005, 2001, 2009, 2000, 2007, 2003, 2008, 2002, 2006, 2004] }));
    expect(keptOf(a)).toEqual([2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007]);
    expect(keptOf(b)).toEqual(keptOf(a));
    expect(keptOf(c)).toEqual(keptOf(a));
  });

  it('the dropped creatures are the ones the plan note names', () => {
    const s = planned(pbOf({ spawnAt: { 2000: null, 2001: null } }));
    expect((s.note ?? '') + JSON.stringify(s)).toContain('2000, 2001');
  });

  it('creatures the guide step names bypass the ranking: nine named, the cut keeps playbook order even though the first is unplaced', () => {
    const k = kept({ spawnAt: { 2000: null }, done: { allOf: [{ hasItem: ITEM, count: 1 }, { kill: [2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008], need: 1 }] } });
    expect(k).toEqual([2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007]);
  });

  it('a single named creature is the only one killed, whatever its rank', () => {
    expect(kept({ spawnAt: { 2000: null }, chance: { 2000: 0.001 }, done: { allOf: [{ hasItem: ITEM, count: 1 }, { kill: 2000, need: 1 }] } })).toEqual([2000]);
  });

  it('at or under the cut the order is the playbook order (ranking only decides the cut)', () => {
    const pb = pbOf({ spawnAt: { 2000: null } });
    pb.items![String(ITEM)] = pb.items![String(ITEM)].slice(0, MAX_NAVTO_WCIDS);
    expect(keptOf(planned(pb))).toEqual(DROPPERS.slice(0, MAX_NAVTO_WCIDS));
  });
});
