/**
 * tools/playtest planner: playbook validation, one test per planning rule, golden plans for the onboarding chain, and the plan-guides CLI. Pure: no
 * browser, no shard, no network. The fixture (tests/fixtures/playtest/playbook-onboarding.json) holds the seven chain guides exactly as ACE's
 * Content/quest-guides has them, the stamp writers read from ACE's tools/quest-guides/stamp_roles.tsv (op `write:*` rows only, trigger split into
 * kind / item) and the weenie types and names from the prod world database; its guidesSha is a dummy.
 *
 * Each rule test builds the smallest playbook that exercises one rule, so changing the rule changes the plan it asserts on.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadPlaybookFile, parsePlaybook, PlaybookError, playbookIssues, validatePlaybook, type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type Writer } from '../tools/playtest/playbook.ts';
import {
  assertionVerb, CARRIED_ITEM_TYPES, pickCarrier, TRAVEL_TIMEOUT_MS, chooseStampWriter, classifyGuide, coverageRow, coverageRowFor, SUBSTEP_WAIT_MS, stampRoutes, describeAction, planGuide, planGuides, planLines, selectGuides, stepHasPlace,
  type Action, type Plan, type PlannedStep, type StepMode,
} from '../tools/playtest/planner.ts';
import { formatCoverage, parseArgs, run, UsageError } from '../tools/playtest/plan-guides.ts';
import { gateStampReader } from '../tools/playtest/run-data.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'playtest', 'playbook-onboarding.json');
const GOLDEN = join(HERE, 'fixtures', 'playtest', 'plans-onboarding.golden.txt');
const FIXTURE_V2 = join(HERE, 'fixtures', 'playtest', 'playbook-onboarding-v2.json');
const goldenV2 = (name: string): string => readFileSync(join(HERE, 'fixtures', 'playtest', `plans-onboarding-v2-${name}.golden.txt`), 'utf8');
const CHAIN = ['TrainingAcademy', 'PathwardenHoltburg', 'UnbiddenDoorHoltburg', 'UnbiddenDoorShoushi', 'UnbiddenDoorYaraq', 'UnbiddenDoorSanamar', 'FacilityHub'];

// ----------------------------------------------------------------------------------------------------------------------------------- helpers

const CREATURE = 10;
const PORTAL = 7;
const GEM = 38;
const GENERIC = 1;

function step(id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep {
  return { id, text: `step ${id}`, done, ...extra };
}

function guide(id: string, steps: GuideStep[], extra: Partial<Guide> = {}): Guide {
  return { id, title: id, tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true }, ...extra };
}

function writer(wcid: number, trigger: string, itemWcid: number | null = null, itemName: string | null = null): Writer {
  return { wcid, trigger, itemWcid, itemName };
}

function pbOf(guides: Guide[], writers: Record<string, Writer[]> = {}, weenies: Record<number, [number, string]> = {}): Playbook {
  const w: Playbook['weenies'] = {};
  for (const [k, [type, name]] of Object.entries(weenies)) w[k] = { type, name };
  return { schema: 1, guidesSha: '0123456789abcdef', guides: Object.fromEntries(guides.map((g) => [g.id, g])), dropped: [], writers, weenies: w };
}

/** Plan one guide made of `steps`; returns the planned steps. */
function stepsOf(steps: GuideStep[], writers: Record<string, Writer[]> = {}, weenies: Record<number, [number, string]> = {}, extra: Partial<Guide> = {}, opts = {}): PlannedStep[] {
  return planGuide(pbOf([guide('G', steps, extra)], writers, weenies), 'G', opts).steps;
}

const only = (steps: PlannedStep[]): PlannedStep => {
  expect(steps).toHaveLength(1);
  return steps[0];
};

const verbs = (s: PlannedStep): string[] => s.actions.map(describeAction);

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

// ----------------------------------------------------------------------------------------------------------------------------------- playbook

describe('playbook validation', () => {
  it('loads the committed fixture: 7 guides, writers keyed by lowercase stamp, weenies keyed by wcid', () => {
    const pb = loadPlaybookFile(FIXTURE);
    expect(Object.keys(pb.guides).sort()).toEqual([...CHAIN].sort());
    expect(pb.guidesSha).toMatch(/^[0-9a-f]{16}$/);
    expect(Object.keys(pb.writers).every((k) => k === k.toLowerCase())).toBe(true);
    expect(pb.weenies['49563']).toEqual({ type: GEM, name: 'Facility Hub Portal Gem' });
    expect(pb.writers['faciltyhubfound_1111']).toEqual([{ wcid: 49563, trigger: 'Use', itemWcid: null, itemName: null }]);
  });

  const good = (): Record<string, unknown> => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;
  const mutate = (f: (pb: any) => void): string[] => {
    const pb = good();
    f(pb);
    return playbookIssues(pb);
  };

  it('accepts the fixture without issues', () => {
    expect(playbookIssues(good())).toEqual([]);
  });

  it.each([
    ['schema 3', (pb: any) => { pb.schema = 3; }, /schema: expected 1 or 2/],
    ['a short guidesSha', (pb: any) => { pb.guidesSha = 'abc'; }, /guidesSha/],
    ['an upper-case guidesSha', (pb: any) => { pb.guidesSha = '0123456789ABCDEF'; }, /guidesSha/],
    ['a guide whose id differs from its key', (pb: any) => { pb.guides.FacilityHub.id = 'Other'; }, /guides\.FacilityHub\.id/],
    ['a bad tier', (pb: any) => { pb.guides.FacilityHub.tier = 'Z'; }, /tier/],
    ['a duplicate step id', (pb: any) => { pb.guides.FacilityHub.steps[1].id = 'gem'; }, /duplicate step id/],
    ['no steps', (pb: any) => { pb.guides.FacilityHub.steps = []; }, /steps/],
    ['a condition with two kinds', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { stamp: 'a', hasItem: 5 }; }, /exactly one kind/],
    ['an unknown condition kind', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { wibble: 1 }; }, /exactly one kind/],
    ['a kill without need', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { kill: 5 }; }, /need/],
    ['a handIn without npc', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { handIn: 5 }; }, /npc/],
    ['an empty anyOf', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { anyOf: [] }; }, /anyOf/],
    ['nesting deeper than 4', (pb: any) => { pb.guides.FacilityHub.steps[0].done = { allOf: [{ allOf: [{ allOf: [{ allOf: [{ manual: true }] }] }] }] }; }, /deeper than 4/],
    ['untrackOnLeave naming no set', (pb: any) => { pb.guides.FacilityHub.untrackOnLeave = 'nowhere'; }, /untrackOnLeave/],
    ['an upper-case writers key', (pb: any) => { pb.writers.Bad = []; }, /must be lowercase/],
    ['a writer without a trigger', (pb: any) => { pb.writers.bad = [{ wcid: 5, trigger: '' }]; }, /trigger/],
    ['a non-numeric weenie key', (pb: any) => { pb.weenies.abc = { type: 1, name: 'x' }; }, /decimal wcid/],
    ['a weenie without a type', (pb: any) => { pb.weenies['5'] = { name: 'x' }; }, /integer type/],
    ['a weenie name that is a number', (pb: any) => { pb.weenies['5'] = { type: 1, name: 5 }; }, /string or null name/],
    ['dropped that is not an array', (pb: any) => { pb.dropped = {}; }, /dropped/],
    ['parts that are not an array', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = {}; }, /parts: an array is required/],
    ['a part that is not an object', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = [5]; }, /parts\[0\]: a part must be an object/],
    ['a part without an id', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = [{ text: 't' }]; }, /parts\[0\]\.id/],
    ['a part without text', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = [{ id: 'a' }]; }, /parts\[0\]\.text/],
    ['a part with a bad npc', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = [{ id: 'a', text: 't', npc: 'x' }]; }, /parts\[0\]\.npc/],
    ['a part with a bad pin', (pb: any) => { pb.guides.FacilityHub.steps[0].parts = [{ id: 'a', text: 't', pin: {} }]; }, /parts\[0\]\.pin/],
  ])('rejects %s', (_label, f, re) => {
    expect(mutate(f).join('\n')).toMatch(re);
  });

  it('parsePlaybook reports bad JSON and non-objects as a PlaybookError, and lists every issue', () => {
    expect(() => parsePlaybook('{nope')).toThrow(PlaybookError);
    expect(() => parsePlaybook('[]')).toThrow(/must be a JSON object/);
    try {
      validatePlaybook({ schema: 3, guidesSha: 'x', guides: {}, dropped: [], writers: {}, weenies: {} });
      expect.unreachable();
    } catch (e) {
      expect((e as PlaybookError).issues).toHaveLength(2);
    }
  });

  it('accepts well-formed parts and keeps them; a playbook without parts parses as before', () => {
    const parts = [{ id: 'a', text: 't', npc: 5 }, { id: 'b', text: 't', pin: { wcid: 6 } }];
    const pb = good() as any;
    expect(validatePlaybook(good()).guides.FacilityHub.steps[0].parts).toBeUndefined();
    pb.guides.FacilityHub.steps[0].parts = parts;
    expect(validatePlaybook(pb).guides.FacilityHub.steps[0].parts).toEqual(parts);
  });

  it('accepts a null weenie name', () => {
    const pb = good();
    (pb.weenies as Record<string, unknown>)['5'] = { type: 10, name: null };
    expect(playbookIssues(pb)).toEqual([]);
  });

  it('normalises writer item fields and missing requires / landblockSets', () => {
    const pb = validatePlaybook({
      schema: 1, guidesSha: '0123456789abcdef', dropped: [], weenies: {},
      guides: { A: { id: 'A', title: 'A', tier: 'B', steps: [{ id: 's', text: 't', done: { manual: true } }], complete: { allSteps: true } } },
      writers: { x: [{ wcid: 5, trigger: 'Use' }] },
    });
    expect(pb.guides.A.requires).toEqual([]);
    expect(pb.guides.A.landblockSets).toEqual({});
    expect(pb.writers.x[0]).toEqual({ wcid: 5, trigger: 'Use', itemWcid: null, itemName: null });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ rules

describe('talk and handIn', () => {
  it('talk: goto npc, then the agent walks to and uses the npc; real', () => {
    const s = only(stepsOf([step('t', { talk: 100 })], {}, { 100: [CREATURE, 'Edda'] }));
    expect(s.mode).toBe('real');
    expect(s.actions).toEqual([
      { kind: 'shard', verb: 'goto npc 100' },
      { kind: 'agent', op: 'walkUse', target: { wcid: 100, name: 'Edda' } },
    ]);
  });

  it('talk with a list uses the first npc', () => {
    expect(verbs(only(stepsOf([step('t', { talk: [7, 8] })])))).toEqual(['shard goto npc 7', 'agent walkUse 7']);
  });

  it('handIn: give the item at the start of the step, then goto the npc, then the agent gives it; real', () => {
    const s = only(stepsOf([step('h', { handIn: 55, npc: 100 })], {}, { 100: [CREATURE, 'Edda'], 55: [GENERIC, 'Horn'] }));
    expect(s.mode).toBe('real');
    expect(s.actions).toEqual([
      { kind: 'shard', verb: 'give 55' },
      { kind: 'shard', verb: 'goto npc 100' },
      { kind: 'agent', op: 'give', target: { wcid: 100, name: 'Edda' }, item: { wcid: 55, name: 'Horn' } },
    ]);
  });

  it('handIn lists use the first item and the first npc', () => {
    expect(verbs(only(stepsOf([step('h', { handIn: [5, 6], npc: [7, 8] })])))).toEqual(['shard give 5', 'shard goto npc 7', 'agent give 5 -> 7']);
  });

  it('an item is never given before its own step: every give sits in the later step, never in setup or an earlier step', () => {
    const steps = stepsOf([step('a', { talk: 100 }), step('b', { handIn: 55, npc: 100 })]);
    expect(steps[0].actions.some((a) => a.kind === 'shard' && a.verb.startsWith('give'))).toBe(false);
    expect(steps[1].actions[0]).toEqual({ kind: 'shard', verb: 'give 55' });
    const plan = planGuide(pbOf([guide('G', [step('a', { talk: 100 }), step('b', { handIn: 55, npc: 100 })])]), 'G');
    expect(plan.setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });
});

describe('stamp leaves: writer choice', () => {
  const W = (list: Writer[]): Record<string, Writer[]> => ({ stampx: list });

  it('prefers the writer equal to the step npc over an earlier writer', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' }, { npc: 200 })], W([writer(100, 'Use'), writer(200, 'Use')]), { 100: [CREATURE, 'A'], 200: [CREATURE, 'B'] }));
    expect(verbs(s)).toEqual(['shard goto npc 200', 'agent walkUse 200 "B"']);
    expect(s.mode).toBe('real');
  });

  it('without a step npc takes the first writer with a direct trigger, skipping non-direct ones', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(90, 'PickUp'), writer(100, 'Use'), writer(200, 'Use')]), { 100: [CREATURE, 'A'] }));
    expect(verbs(s)).toEqual(['shard goto npc 100', 'agent walkUse 100 "A"']);
  });

  it('stamp names match the writers table case-insensitively', () => {
    const s = only(stepsOf([step('s', { stamp: 'sTaMpX' })], W([writer(100, 'Use')]), { 100: [CREATURE, 'A'] }));
    expect(s.mode).toBe('real');
  });

  it('a Give writer: give the item, goto the writer, the agent gives the item', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'Give', 55, 'Horn')]), { 100: [CREATURE, 'A'], 55: [GENERIC, 'Horn'] }));
    expect(s.actions).toEqual([
      { kind: 'shard', verb: 'give 55' },
      { kind: 'shard', verb: 'goto npc 100' },
      { kind: 'agent', op: 'give', target: { wcid: 100, name: 'A' }, item: { wcid: 55, name: 'Horn' } },
    ]);
  });

  it('a Refuse writer is handled like a Give writer', () => {
    expect(verbs(only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'Refuse', 55)]))))).toEqual(['shard give 55', 'shard goto npc 100', 'agent give 55 -> 100']);
  });

  it('a Give writer that names no item cannot be triggered, so the next usable writer wins', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'Give'), writer(200, 'Use')])));
    expect(verbs(s)).toEqual(['shard goto npc 200', 'agent walkUse 200']);
  });

  it('a Portal writer is an object the agent walks to and uses', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(300, 'Portal')]), { 300: [PORTAL, 'Exit'] }));
    expect(verbs(s)).toEqual(['shard goto npc 300', 'agent walkUse 300 "Exit"']);
    expect(s.mode).toBe('real');
  });

  it.each(['38', 'Activation', 'Drop', 'HeartBeat', 'PickUp', 'Scream', 'Vendor', 'Wield', 'WoundedTaunt', 'orphan', 'SomethingNew'])('trigger %s is not usable: the stamp is set by shortcut', (trigger) => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, trigger, 55)]), { 100: [CREATURE, 'A'] }));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'stamp set StampX' }]);
  });

  it('a missing weenie entry or a null name: planned from the step fields, no name on the target, placed-writer path allowed, item path not', () => {
    const noWeenie = only(stepsOf([step('s', { stamp: 'StampX' }, { npc: 100 })], W([writer(100, 'Use')])));
    expect(noWeenie.actions).toEqual([{ kind: 'shard', verb: 'goto npc 100' }, { kind: 'agent', op: 'walkUse', target: { wcid: 100 } }]);
    const nullName = only(stepsOf([step('t', { talk: 100 })], {}, { 100: [CREATURE, null as unknown as string] }));
    expect(nullName.actions[1]).toEqual({ kind: 'agent', op: 'walkUse', target: { wcid: 100 } });
    expect(only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(49563, 'Use')]))).actions).toEqual([{ kind: 'shard', verb: 'goto npc 49563' }, { kind: 'agent', op: 'walkUse', target: { wcid: 49563 } }]);
  });

  it('a writer of unknown weenie type is treated as placed in the world', () => {
    expect(verbs(only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'Use')]))))).toEqual(['shard goto npc 100', 'agent walkUse 100']);
  });

  it('a carried-item Use writer (type not in the world set) is given, then used from the pack; real', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(49563, 'Use')]), { 49563: [GEM, 'Gem'] }));
    expect(s.mode).toBe('real');
    expect(s.actions).toEqual([
      { kind: 'shard', verb: 'give 49563' },
      { kind: 'agent', op: 'useItem', target: { wcid: 49563, name: 'Gem' } },
    ]);
  });

  it('a placed writer beats an item writer even when the item writer is listed first', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(49563, 'Use'), writer(100, 'Use')]), { 49563: [GEM, 'Gem'], 100: [CREATURE, 'A'] }));
    expect(verbs(s)).toEqual(['shard goto npc 100', 'agent walkUse 100 "A"']);
  });

  it('an item writer only counts for Use: a Give writer of an item type is not usable', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(49563, 'Give', 55)]), { 49563: [GEM, 'Gem'] }));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'stamp set StampX' }]);
  });

  it('a Death writer only: kill it; mode kill', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(400, 'Death')])));
    expect(s.mode).toBe('kill');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'kill 400' }]);
  });

  it('a Death writer loses to an item writer, and an item writer to a placed one', () => {
    expect(verbs(only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(400, 'Death'), writer(49563, 'Use')]), { 49563: [GEM, 'Gem'] })))).toEqual(['shard give 49563', 'agent useItem 49563 "Gem"']);
  });

  it('no writer: stamp set, shortcut, no note', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })]));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'stamp set StampX' }]);
    expect(s.note).toBeUndefined();
  });

  it('writers the agent cannot trigger: stamp set, shortcut, with a note naming the triggers', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'PickUp'), writer(101, 'orphan')])));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'stamp set StampX' }]);
    expect(s.note).toMatch(/PickUp\/orphan/);
  });

  it('min of 2 or more counts: stamp set with the count even when a writer exists; min 1 plans like a plain stamp', () => {
    const w = W([writer(100, 'Use')]);
    const counted = only(stepsOf([step('s', { stamp: 'StampX', min: 3 })], w));
    expect(counted.mode).toBe('shortcut');
    expect(counted.actions).toEqual([{ kind: 'shard', verb: 'stamp set StampX 3' }]);
    expect(only(stepsOf([step('s', { stamp: 'StampX', min: 1 })], w)).mode).toBe('real');
  });

  it('chooseStampWriter reports the route', () => {
    const pb = pbOf([], W([writer(1, 'Death'), writer(2, 'Use')]), { 2: [GEM, 'g'] });
    expect(chooseStampWriter(pb, 'STAMPX', undefined)).toEqual({ via: 'item', writer: writer(2, 'Use') });
    expect(chooseStampWriter(pb, 'nothing', undefined)).toBeNull();
  });
});

describe('stampCount, hasItem, kill', () => {
  it('stampCount: stamp set with need; shortcut (even with a writer on file)', () => {
    const s = only(stepsOf([step('c', { stampCount: 'Kills', need: 15 })], { kills: [writer(100, 'Use')] }));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'stamp set Kills 15' }]);
  });

  it('hasItem: wait 5000 then give flagged ifMissing; shortcut', () => {
    const s = only(stepsOf([step('i', { hasItem: 9 })]));
    expect(s.mode).toBe('shortcut');
    expect(s.actions).toEqual([{ kind: 'wait', ms: 5000 }, { kind: 'shard', verb: 'give 9', ifMissing: true }]);
  });

  it('hasItem with a count gives that many', () => {
    expect(only(stepsOf([step('i', { hasItem: 9, count: 3 })])).actions[1]).toEqual({ kind: 'shard', verb: 'give 9 3', ifMissing: true });
  });

  it('kill: kill w N, mode kill, first wcid of a list', () => {
    const s = only(stepsOf([step('k', { kill: [30, 31], need: 12 })]));
    expect(s.mode).toBe('kill');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'kill 30 12' }]);
    expect(verbs(only(stepsOf([step('k', { kill: 30, need: 1 })])))).toEqual(['shard kill 30']);
  });
});

describe('enter', () => {
  const sets = { dungeon: ['0x01E0'] };
  const enter = (extra: Partial<GuideStep>, g: Partial<Guide> = { landblockSets: sets }, text = 'go in'): PlannedStep =>
    only(stepsOf([step('e', { enter: 'dungeon' }, { text, ...extra })], {}, { 500: [PORTAL, 'Door'] }, g));

  it('a wcid pin: goto step, then walkUse the pin object; real', () => {
    const s = enter({ pin: { wcid: 500 } });
    expect(s.mode).toBe('real');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'goto step G e' }, { kind: 'agent', op: 'walkUse', target: { wcid: 500, name: 'Door' } }]);
  });

  it('a cell pin: goto step only', () => {
    expect(verbs(enter({ pin: { set: 'dungeon', cell: '0x0349', x: 1, y: 2, z: 3 } }))).toEqual(['shard goto step G e']);
  });

  it('an npc: goto step only (the npc is not the destination)', () => {
    expect(verbs(enter({ npc: 77 }))).toEqual(['shard goto step G e']);
  });

  it('exactly one coordinate pair in the text counts as a place; two do not', () => {
    expect(verbs(enter({}, undefined, 'Walk to 48.2N, 88.5W now'))).toEqual(['shard goto step G e']);
    expect(verbs(enter({}, undefined, '(12.3S, 45.6E) is near'))).toEqual(['shard goto step G e']);
    expect(verbs(enter({}, undefined, 'Go to 48.2\u00b0N, 88.5\u00b0W'))).toEqual(['shard goto step G e']);
    expect(verbs(enter({}, undefined, 'From 48.2N, 88.5W to 12.3S, 45.6E'))).toEqual(['shard goto set G dungeon']);
    expect(stepHasPlace(step('x', { manual: true }, { text: 'no place here' }))).toBe(false);
  });

  it('a step whose only places are in its parts counts as having a place', () => {
    const none = { id: 'a', text: 'no place' };
    for (const placedPart of [{ id: 'b', text: 'Walk to 48.2N, 88.5W' }, { id: 'b', text: 'x', npc: 77 }, { id: 'b', text: 'x', pin: { wcid: 500 } }]) {
      expect(verbs(enter({ parts: [none, placedPart] }))).toEqual(['shard goto step G e']);
    }
  });

  it('parts without any place do not count', () => {
    const parts = [{ id: 'a', text: 'no place' }, { id: 'b', text: 'From 48.2N, 88.5W to 12.3S, 45.6E' }];
    expect(verbs(enter({ parts }))).toEqual(['shard goto set G dungeon']);
  });

  it('no pin, npc or coordinate: goto set <guide> <key>; real', () => {
    const s = enter({});
    expect(s.mode).toBe('real');
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'goto set G dungeon' }]);
  });

  it('neither a place nor a set with that key: a gap', () => {
    const s = enter({}, { landblockSets: {} });
    expect(s.mode).toBe('gap');
    expect(s.actions).toEqual([]);
    expect(s.note).toMatch(/no landblock set dungeon/);
  });
});

describe('manual, allOf, anyOf, optional', () => {
  it('manual: no actions, mode skip, no pre; post deferred until the next live step', () => {
    const steps = stepsOf([step('m', { manual: true }), step('t', { talk: 1 })]);
    expect(steps[0].mode).toBe('skip');
    expect(steps[0].actions).toEqual([]);
    expect(steps[0].pre).toEqual({ kind: 'none' });
    expect(steps[0].post).toEqual({ kind: 'deferred', guideId: 'G', stepId: 'm', until: 't' });
    expect(assertionVerb(steps[0].post)).toBeNull();
  });

  it('a manual step skips over skipped optional steps and consecutive manuals when choosing what it waits for; the last one waits for the guide', () => {
    const steps = stepsOf([step('m', { manual: true }), step('o', { talk: 1 }, { optional: true }), step('m2', { manual: true }), step('t', { talk: 1 }), step('m3', { manual: true })]);
    expect(steps[0].post).toMatchObject({ kind: 'deferred', until: 't' });
    expect(steps[2].post).toMatchObject({ kind: 'deferred', until: 't' });
    expect(steps[4].post).toMatchObject({ kind: 'deferred', until: null });
  });

  it('allOf: every leaf in order, step mode the worst leaf', () => {
    const s = only(stepsOf([step('a', { allOf: [{ talk: 1 }, { stamp: 'Nope' }, { kill: 3, need: 2 }] })]));
    expect(s.mode).toBe('shortcut');
    expect(verbs(s)).toEqual(['shard goto npc 1', 'agent walkUse 1', 'shard stamp set Nope', 'shard kill 3 2']);
  });

  it('allOf: kill is worse than real, shortcut worse than kill, gap worst; manual leaves are ignored', () => {
    expect(only(stepsOf([step('a', { allOf: [{ talk: 1 }, { kill: 3, need: 2 }] })])).mode).toBe('kill');
    expect(only(stepsOf([step('a', { allOf: [{ kill: 3, need: 2 }, { stamp: 'S' }] })])).mode).toBe('shortcut');
    expect(only(stepsOf([step('a', { allOf: [{ stamp: 'S' }, { enter: 'nowhere' }] })])).mode).toBe('gap');
    expect(only(stepsOf([step('a', { allOf: [{ talk: 1 }, { manual: true }] })])).mode).toBe('real');
  });

  it('anyOf: the single best leaf whatever its position', () => {
    const s = only(stepsOf([step('a', { anyOf: [{ stamp: 'S' }, { talk: 1 }, { hasItem: 4 }] })]));
    expect(s.mode).toBe('real');
    expect(verbs(s)).toEqual(['shard goto npc 1', 'agent walkUse 1']);
    expect(only(stepsOf([step('a', { anyOf: [{ stamp: 'S' }, { kill: 3, need: 1 }] })])).mode).toBe('kill');
    expect(only(stepsOf([step('a', { anyOf: [{ manual: true }, { stamp: 'S' }] })])).mode).toBe('shortcut');
  });

  it('anyOf: equal modes take the first leaf, but a non-enter real leaf beats an enter leaf', () => {
    expect(verbs(only(stepsOf([step('a', { anyOf: [{ talk: 1 }, { talk: 2 }] })])))).toEqual(['shard goto npc 1', 'agent walkUse 1']);
    const enterFirst = only(stepsOf([step('a', { anyOf: [{ enter: 'hub' }, { talk: 2 }] })], {}, {}, { landblockSets: { hub: ['0x8A02'] } }));
    expect(verbs(enterFirst)).toEqual(['shard goto npc 2', 'agent walkUse 2']);
    const enterOnly = only(stepsOf([step('a', { anyOf: [{ enter: 'hub' }] })], {}, {}, { landblockSets: { hub: ['0x8A02'] } }));
    expect(verbs(enterOnly)).toEqual(['shard goto set G hub']);
  });

  it('optional steps are skipped by default (no assertions, no actions) and planned like any step with includeOptional', () => {
    const steps = [step('o', { talk: 1 }, { optional: true, guided: true })];
    const skipped = only(stepsOf(steps));
    expect(skipped).toMatchObject({ mode: 'skip', optional: true, actions: [], pre: { kind: 'none' }, post: { kind: 'none' } });
    const planned = only(stepsOf(steps, {}, {}, {}, { includeOptional: true }));
    expect(planned).toMatchObject({ mode: 'real', optional: true });
    expect(planned.pre).toEqual({ kind: 'step', guideId: 'G', stepId: 'o', state: 'notdone' });
  });
});

describe('setup', () => {
  const g = (extra: Partial<Guide>): string[] => planGuide(pbOf([guide('G', [step('first', { talk: 1 })], extra)]), 'G').setup.map(describeAction);

  it('reset quests, reset inv, track', () => {
    expect(g({})).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });

  it('requires: stamp leaves are set (respecting min), hasItem leaves are given, between reset inv and track', () => {
    expect(g({ requires: [{ stamp: 'A' }, { stamp: 'B', min: 2 }, { hasItem: 9, count: 2 }, { stampCount: 'C', need: 4 }] })).toEqual([
      'shard reset quests G', 'shard reset inv', 'shard stamp set A', 'shard stamp set B 2', 'shard give 9 2', 'shard stamp set C 4', 'shard track G',
    ]);
  });

  it('requires: allOf expands every leaf, anyOf takes the first', () => {
    expect(g({ requires: [{ allOf: [{ stamp: 'A' }, { hasItem: 9 }] }, { anyOf: [{ stamp: 'X' }, { stamp: 'Y' }] }] })).toEqual([
      'shard reset quests G', 'shard reset inv', 'shard stamp set A', 'shard give 9', 'shard stamp set X', 'shard track G',
    ]);
  });

  it('requires: a condition the shard cannot write is noted, not planned', () => {
    const plan = planGuide(pbOf([guide('G', [step('first', { talk: 1 })], { requires: [{ talk: 5 }] })]), 'G');
    expect(plan.setup.map(describeAction)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
    expect(plan.notes.join()).toMatch(/cannot set up talk/);
  });

  it('untrackOnLeave: goto step <guide> <first step> goes between the prerequisites and track', () => {
    expect(g({ untrackOnLeave: 'area', landblockSets: { area: ['0x1'] }, requires: [{ stamp: 'A' }] })).toEqual([
      'shard reset quests G', 'shard reset inv', 'shard stamp set A', 'shard goto step G first', 'shard track G',
    ]);
  });
});

describe('assertion order', () => {
  it('every live step of the chain is pre notdone, actions, post done, on its own step; none carries assertions in actions', () => {
    const pb = loadPlaybookFile(FIXTURE);
    for (const id of CHAIN) {
      const plan = planGuide(pb, id);
      for (const s of plan.steps.filter((x) => x.mode !== 'skip')) {
        expect(s.pre).toEqual({ kind: 'step', guideId: id, stepId: s.id, state: 'notdone' });
        expect(s.post).toEqual({ kind: 'step', guideId: id, stepId: s.id, state: 'done' });
        expect(s.actions.every((a) => !(a.kind === 'shard' && a.verb.startsWith('assert')))).toBe(true);
      }
      expect(plan.final).toEqual({ kind: 'guide', guideId: id, state: 'complete' });
      expect(plan.setup.every((a) => !(a.kind === 'shard' && a.verb.startsWith('give')))).toBe(true);
    }
  });

  it('assertionVerb renders the shard verb', () => {
    expect(assertionVerb({ kind: 'step', guideId: 'G', stepId: 's', state: 'notdone' })).toBe('assert step G s notdone');
    expect(assertionVerb({ kind: 'guide', guideId: 'G', state: 'complete' })).toBe('assert guide G complete');
    expect(assertionVerb({ kind: 'none' })).toBeNull();
  });
});

describe('wrapped steps', () => {
  const inner = guide('Inner', [
    step('enter', { enter: 'in' }),
    step('opt', { talk: 8 }, { optional: true }),
    step('key', { hasItem: 77 }),
    step('kill', { kill: 40, need: 1 }),
    step('after', { talk: 9 }),
  ], { landblockSets: { in: ['0x1'] } });
  const outer = (extra: Partial<GuideStep> = {}): Guide =>
    guide('Outer', [step('talk', { talk: 1 }), step('wrap', { hasItem: 123 }, { pin: { set: 's', cell: '0x1', x: 0, y: 0, z: 0 }, guide: { id: 'Inner', through: 'kill' }, ...extra }), step('ret', { talk: 1 })], { landblockSets: { s: ['0x2'] } });
  const plan = (o = outer(), opts = {}): Plan => planGuide(pbOf([o, inner]), 'Outer', opts);

  it('only the wrapper step is asserted; sub-steps run through "kill" and carry note unasserted and no assertions', () => {
    const w = plan().steps[1];
    expect(w.pre).toEqual({ kind: 'step', guideId: 'Outer', stepId: 'wrap', state: 'notdone' });
    expect(w.post).toEqual({ kind: 'step', guideId: 'Outer', stepId: 'wrap', state: 'done' });
    expect(w.sub!.map((s) => s.id)).toEqual(['wrap/enter', 'wrap/opt', 'wrap/key', 'wrap/kill']);
    expect(w.sub!.every((s) => s.note!.startsWith('unasserted') && s.pre.kind === 'none' && s.post.kind === 'none')).toBe(true);
    expect(w.note).toMatch(/wraps Inner through kill/);
  });

  it('the wrapper actions are the flattened sub-step actions (the inner enter uses the wrapper step for goto step); the optional sub-step is skipped', () => {
    const w = plan().steps[1];
    expect(verbs(w)).toEqual(['shard goto step Outer wrap', 'wait 5000ms', 'shard give 77 (if missing)', 'wait 1500ms', 'shard kill 40']);
    expect(w.sub!.find((s) => s.id === 'wrap/opt')!.mode).toBe('skip');
    expect(w.mode).toBe('shortcut');
  });

  it('includeOptional plans the optional sub-step too', () => {
    expect(verbs(plan(outer(), { includeOptional: true }).steps[1])).toContain('shard goto npc 8');
  });

  it('a wrapper whose inner guide is missing, or lacks the through step, is planned from its own done, with a note', () => {
    const missing = planGuide(pbOf([outer()]), 'Outer').steps[1];
    expect(missing.sub).toBeUndefined();
    expect(verbs(missing)).toEqual(['wait 5000ms', 'shard give 123 (if missing)']);
    expect(missing.note).toMatch(/Inner is not in the playbook/);
    const nothrough = planGuide(pbOf([outer({ guide: { id: 'Inner', through: 'zzz' } }), inner]), 'Outer').steps[1];
    expect(nothrough.note).toMatch(/has no step zzz/);
  });

  it('the guide mode counts the wrapper once, by its worst sub-step', () => {
    expect(plan().mode).toBe('wired');
  });
});

describe('writer order within a tier (F2)', () => {
  const W = (list: Writer[]): Record<string, Writer[]> => ({ stampx: list });

  it('a bare Use on the step npc beats a Refuse-with-item listed before it: walkUse, no give', () => {
    const s = only(stepsOf([step('s', { stamp: 'StampX' }, { npc: 100 })], W([writer(100, 'Refuse', 55), writer(100, 'Use')]), { 100: [CREATURE, 'A'] }));
    expect(verbs(s)).toEqual(['shard goto npc 100', 'agent walkUse 100 "A"']);
  });

  it('the same holds in the placed tier (no step npc), and Portal ranks with Use', () => {
    expect(verbs(only(stepsOf([step('s', { stamp: 'StampX' })], W([writer(100, 'Give', 55), writer(200, 'Portal')]), { 100: [CREATURE, 'A'], 200: [PORTAL, 'P'] })))).toEqual(['shard goto npc 200', 'agent walkUse 200 "P"']);
  });

  it('a Give/Refuse writer is still chosen when it is the only option, and stampRoutes lists the rest after it', () => {
    const pb = pbOf([], W([writer(100, 'Refuse', 55), writer(100, 'Use'), writer(300, 'Death')]));
    expect(stampRoutes(pb, 'stampx', 100).map((r) => `${r.via}:${r.writer.trigger}`)).toEqual(['placed:Use', 'placed:Refuse', 'death:Death']);
    expect(chooseStampWriter(pbOf([], W([writer(100, 'Refuse', 55)])), 'stampx', 100)?.writer.trigger).toBe('Refuse');
  });
});

describe('placed versus carried writer types (F5)', () => {
  const W = (wcid: number): Record<string, Writer[]> => ({ stampx: [writer(wcid, 'Use')] });
  const asWriter = (type: number): PlannedStep => only(stepsOf([step('s', { stamp: 'StampX' })], W(900), { 900: [type, 'Thing'] }));

  it.each([[8, 'Book'], [21, 'Container'], [55, 'SlumLord'], [56, 'Hook'], [57, 'Storage'], [58, 'BootSpot'], [60, 'Game'], [65, 'AllegianceBindstone'], [53, 'House'], [14, 'Corpse']])(
    'type %i (%s) is placed in the world: goto and walkUse, nothing given', (type) => {
      expect(verbs(asWriter(type))).toEqual(['shard goto npc 900', 'agent walkUse 900 "Thing"']);
    });

  it.each([[1, 'Generic'], [2, 'Clothing'], [6, 'MeleeWeapon'], [9, 'Coin'], [18, 'Food'], [22, 'Key'], [34, 'Scroll'], [35, 'Caster'], [38, 'Gem'], [51, 'Stackable']])(
    'type %i (%s) is a carried item: give it, then useItem', (type) => {
      expect(verbs(asWriter(type))).toEqual(['shard give 900', 'agent useItem 900 "Thing"']);
    });

  it('the carried set holds no creature, portal, door or chest type', () => {
    for (const t of [7, 10, 12, 19, 20, 25, 26]) expect(CARRIED_ITEM_TYPES.has(t)).toBe(false);
  });
});

describe('wrapped steps: waits between detector sub-steps (F3)', () => {
  const inner = guide('Inner', [step('a', { enter: 'in' }), step('b', { kill: 40, need: 1 }), step('c', { stamp: 'Mark' }), step('d', { talk: 9 }), step('e', { talk: 10 })], { landblockSets: { in: ['0x1'] } });
  const outer = guide('Outer', [step('wrap', { hasItem: 123 }, { pin: { set: 's', cell: '0x1', x: 0, y: 0, z: 0 }, guide: { id: 'Inner', through: 'e' } })], { landblockSets: { s: ['0x2'] } });

  it(`a ${SUBSTEP_WAIT_MS} ms wait precedes every live detector sub-step except the first, and no other`, () => {
    const w = planGuide(pbOf([outer, inner]), 'Outer').steps[0];
    expect(SUBSTEP_WAIT_MS).toBe(1500);
    expect(verbs(w)).toEqual([
      'shard goto step Outer wrap', // a: enter (first live, no wait)
      'wait 1500ms', 'shard kill 40', // b: kill
      'shard stamp set Mark', // c: a stamp shortcut is not a detector
      'wait 1500ms', 'shard goto npc 9', 'agent walkUse 9', // d: talk
      'wait 1500ms', 'shard goto npc 10', 'agent walkUse 10', // e: talk
    ]);
  });

  it('the waits are only in the wrapper actions: the sub-steps keep their own actions unchanged', () => {
    const w = planGuide(pbOf([outer, inner]), 'Outer').steps[0];
    expect(w.sub!.flatMap((s) => s.actions).some((a) => a.kind === 'wait')).toBe(false);
  });
});

describe('latches (F1): an earlier action must not satisfy a later step early', () => {
  const noLatch = (p: Plan): void => {
    expect(p.steps.every((s) => s.mode === 'skip' || s.pre.kind === 'step')).toBe(true);
    expect(p.steps.some((s) => s.note?.includes('latched-by'))).toBe(false);
  };

  // HighPriestOfTthuunKillTask: start is stamped by npc 100's Refuse-with-item writer (listed first) or its Use writer; a later step reads the item.
  const highPriest = (writers: Writer[]): Plan =>
    planGuide(pbOf([guide('G', [step('start', { stamp: 'Started' }, { npc: 100 }), step('mid', { talk: 5 }), step('symbol', { hasItem: 71105 }), step('ret', { talk: 6 })])], { started: writers }, { 100: [CREATURE, 'Priest'] }), 'G');

  it('Refuse-with-item and Use on one npc: the Use writer is taken, nothing gives the item, no step is flagged', () => {
    const p = highPriest([writer(100, 'Refuse', 71105, 'Symbol'), writer(100, 'Use')]);
    expect(verbs(p.steps[0])).toEqual(['shard goto npc 100', 'agent walkUse 100 "Priest"']);
    noLatch(p);
  });

  it('only a Refuse-with-item writer exists: nothing avoids the latch, so every pre it makes unreachable is dropped and the guide is not full', () => {
    const p = highPriest([writer(100, 'Refuse', 71105, 'Symbol')]);
    expect(verbs(p.steps[0])).toEqual(['shard give 71105', 'shard goto npc 100', 'agent give 71105 -> 100 "Priest"']);
    expect(p.steps[0].pre.kind).toBe('step'); // the source step itself still asserts notdone
    expect(p.steps[1].pre).toEqual({ kind: 'none' });
    expect(p.steps[1].note).toBe('latched-by:start');
    expect(p.steps[2].pre).toEqual({ kind: 'none' });
    expect(p.steps[2].note).toMatch(/latched-by:start/);
    expect(p.steps[3].pre.kind).toBe('step'); // after the step that latches: not affected
    expect(p.mode).toBe('wired');
    expect(p.notes.join()).toMatch(/latch/);
  });

  it('a Give writer hands its item away again, but the item is in the pack first, so a later hasItem for it still latches', () => {
    // The hit is momentary: `give 71105` puts the item in the pack before the hand-over, and the guide checks after every item change.
    const p = highPriest([writer(100, 'Give', 71105, 'Symbol')]);
    expect(p.steps[2].pre).toEqual({ kind: 'none' });
    expect(p.mode).toBe('wired');
  });

  it('when the best writer would latch, the next route is taken even if the list order alone would not avoid it', () => {
    // Both are Refuse-with-item in the placed tier (no step npc), so neither outranks the other by kind: only the latch check prefers the second.
    const guideSteps = [step('start', { stamp: 'Started' }), step('mid', { talk: 5 }), step('symbol', { hasItem: 71105 })];
    const p = planGuide(pbOf([guide('G', guideSteps)], { started: [writer(100, 'Refuse', 71105), writer(200, 'Refuse', 99)] }), 'G');
    expect(verbs(p.steps[0])).toEqual(['shard give 99', 'shard goto npc 200', 'agent give 99 -> 200']);
    noLatch(p);
  });

  it('items the setup gave count when the writer route is chosen (a Refuse that would push the pack to a later hasItem count is passed over)', () => {
    const p = planGuide(pbOf([guide('G', [step('start', { stamp: 'Started' }), step('mid', { talk: 5 }), step('symbol', { hasItem: 71105, count: 2 })], { requires: [{ hasItem: 71105 }] })], { started: [writer(100, 'Refuse', 71105), writer(200, 'Refuse', 99)] }), 'G');
    expect(verbs(p.steps[0])).toEqual(['shard give 99', 'shard goto npc 200', 'agent give 99 -> 200']);
    noLatch(p);
  });

  it('an item handed away is not counted again later: only the step that reads it is latched, and a later count of 2 is not reached', () => {
    // The hand-in puts one 9 in the pack for a moment (so `have` latches by `hand`); it is then gone, and `have`'s own shortcut gives one more: 1, not 2.
    const p = planGuide(pbOf([guide('G', [step('hand', { handIn: 9, npc: 1 }), step('have', { hasItem: 9 }), step('two', { hasItem: 9, count: 2 })])]), 'G');
    expect(p.steps.map((s) => s.pre.kind)).toEqual(['step', 'none', 'step']);
    expect(p.steps[1].note).toBe('latched-by:hand');
  });

  it('hasItem shortcuts are give-if-missing, so two of them for one wcid do not add up: a later count of 2 keeps its pre', () => {
    const p = planGuide(pbOf([guide('G', [step('a', { hasItem: 9 }), step('b', { hasItem: 9 }), step('c', { hasItem: 9, count: 2 })])]), 'G');
    expect(p.steps.map((s) => s.pre.kind)).toEqual(['step', 'none', 'step']); // b holds as soon as a gives the item; c needs two and nothing gives a second
    expect(p.steps[1].note).toBe('latched-by:a');
  });

  // HeartOfInnocence: requires holds the same stamp as step 0.
  it('setup that satisfies step 0: its pre is dropped, noted latched-by:setup, and the guide is not full', () => {
    const base = (requires: Condition[]): Plan =>
      planGuide(pbOf([guide('G', [step('flag', { stamp: 'Flag' }, { npc: 100 }), step('then', { talk: 5 })], { requires })], { flag: [writer(100, 'Use')] }, { 100: [CREATURE, 'A'] }), 'G');
    const control = base([]);
    expect(control.mode).toBe('full');
    noLatch(control);
    const p = base([{ anyOf: [{ stamp: 'flag' }] }]);
    expect(p.setup.map(describeAction)).toContain('shard stamp set flag');
    expect(p.steps[0].pre).toEqual({ kind: 'none' });
    expect(p.steps[0].note).toBe('latched-by:setup');
    expect(p.steps[1].pre.kind).toBe('step');
    expect(p.mode).toBe('wired');
  });

  it('setup is checked against ALL steps, a later one included, and respects min', () => {
    const base = (min: number): Plan => planGuide(pbOf([guide('G', [step('a', { talk: 1 }), step('b', { talk: 2 }), step('c', { stamp: 'Late', min: 2 })], { requires: [{ stamp: 'Late', min }] })]), 'G');
    expect(base(2).steps.map((s) => s.pre.kind)).toEqual(['none', 'none', 'none']);
    expect(base(1).steps.map((s) => s.pre.kind)).toEqual(['step', 'step', 'step']);
  });

  // A stamp-count shortcut followed by a later step that reads the same stamp.
  it('a stamp-count shortcut that satisfies a later stamp read latches it inside the shortcut step', () => {
    const run = (min: number | undefined): Plan =>
      planGuide(pbOf([guide('G', [step('count', { stampCount: 'X', need: 2 }), step('mid', { talk: 5 }), step('read', min === undefined ? { stamp: 'X' } : { stamp: 'X', min })])]), 'G');
    const p = run(undefined);
    expect(p.steps.map((s) => s.pre.kind)).toEqual(['step', 'none', 'none']);
    expect(p.steps[1].note).toBe('latched-by:count');
    expect(p.mode).toBe('wired');
    expect(run(3).steps.map((s) => s.pre.kind)).toEqual(['step', 'step', 'step']); // need 3 > 2: not satisfied
  });

  it('a hasItem shortcut for an item a later hasItem reads (count respected, optional steps never latched)', () => {
    const mk = (count: number, optional = false): Plan =>
      planGuide(pbOf([guide('G', [step('a', { hasItem: 9, count: 2 }), step('b', { talk: 1 }), step('c', { hasItem: 9, count }, optional ? { optional: true } : {})])]), 'G', { includeOptional: true });
    expect(mk(2).steps.map((s) => s.pre.kind)).toEqual(['step', 'none', 'none']);
    expect(mk(3).steps.map((s) => s.pre.kind)).toEqual(['step', 'step', 'step']);
    expect(mk(2, true).steps.map((s) => s.pre.kind)).toEqual(['step', 'step', 'step']);
  });

  it('the onboarding chain has no latch', () => {
    for (const id of CHAIN) planGuide(loadPlaybookFile(FIXTURE), id).steps.forEach((s) => expect(s.note ?? '').not.toMatch(/latched-by/));
  });
});

describe('allOf inside anyOf: the organic tie-break sees an enter leaf (F6)', () => {
  it('an allOf holding an enter leaf is not organic, so a plain real leaf after it wins the tie', () => {
    const s = only(stepsOf([step('a', { anyOf: [{ allOf: [{ enter: 'hub' }, { talk: 1 }] }, { talk: 2 }] })], {}, {}, { landblockSets: { hub: ['0x8A02'] } }));
    expect(verbs(s)).toEqual(['shard goto npc 2', 'agent walkUse 2']);
  });
});

describe('guide mode', () => {
  const m = (modes: StepMode[]): string => classifyGuide(modes.map((mode) => ({ mode })));
  it('full: only real and kill steps (skips ignored)', () => expect(m(['real', 'kill', 'skip'])).toBe('full'));
  it('wired: a shortcut and no gap', () => expect(m(['real', 'shortcut', 'skip'])).toBe('wired'));
  it('partial-gap: a gap with some real step; a gap beats a shortcut', () => expect(m(['real', 'shortcut', 'gap'])).toBe('partial-gap'));
  it('none: no real or kill step, whatever else is there', () => {
    expect(m(['shortcut', 'skip'])).toBe('none');
    expect(m(['gap'])).toBe('none');
    expect(m([])).toBe('none');
    expect(m(['skip', 'skip'])).toBe('none');
  });
  it('a one-shortcut guide of real steps reports wired, not full (the owner ruling)', () => {
    expect(planGuide(pbOf([guide('G', [step('a', { talk: 1 }), step('b', { stamp: 'X' })])]), 'G').mode).toBe('wired');
    expect(planGuide(pbOf([guide('G', [step('a', { talk: 1 }), step('b', { kill: 2, need: 1 })])]), 'G').mode).toBe('full');
  });
});

// ------------------------------------------------------------------------------------------------------------------------- onboarding chain

describe('onboarding chain', () => {
  const pb = loadPlaybookFile(FIXTURE);
  const modes = (id: string): Array<[string, StepMode]> => planGuide(pb, id).steps.map((s) => [s.id, s.mode]);

  it('TrainingAcademy: greet, training, bellows, sentry real; armor, hive shortcut; wasps skipped', () => {
    expect(modes('TrainingAcademy')).toEqual([['greet', 'real'], ['armor', 'shortcut'], ['training', 'real'], ['wasps', 'skip'], ['bellows', 'real'], ['hive', 'shortcut'], ['sentry', 'real']]);
    expect(planGuide(pb, 'TrainingAcademy').mode).toBe('wired');
  });

  it('TrainingAcademy sentry: the first Sentry writer, the orb given in that step; --optional plans the wasp task', () => {
    const p = planGuide(pb, 'TrainingAcademy');
    expect(p.steps[6].actions.map(describeAction)).toEqual(['shard give 29336', 'shard goto npc 30990', 'agent give 29336 "Protection Orb" -> 30990 "Sentry"']);
    expect(planGuide(pb, 'TrainingAcademy', { includeOptional: true }).steps[3]).toMatchObject({ id: 'wasps', mode: 'real' });
  });

  it('PathwardenHoltburg: crier, barkeep, token real; armor (hasItem anyOf) shortcut', () => {
    expect(modes('PathwardenHoltburg')).toEqual([['crier', 'real'], ['barkeep', 'real'], ['token', 'real'], ['armor', 'shortcut']]);
  });

  it('the four Unbidden Door guides: talk, door, return real; boss shortcut; Shoushi and Sanamar counters shortcut', () => {
    expect(modes('UnbiddenDoorHoltburg')).toEqual([['talk', 'real'], ['door', 'real'], ['boss', 'shortcut'], ['return', 'real']]);
    expect(modes('UnbiddenDoorYaraq')).toEqual([['talk', 'real'], ['door', 'real'], ['boss', 'shortcut'], ['return', 'real']]);
    for (const t of ['Shoushi', 'Sanamar']) {
      expect(modes(`UnbiddenDoor${t}`)).toEqual([['talk', 'real'], ['door', 'real'], ['thin', 'shortcut'], ['boss', 'shortcut'], ['return', 'real']]);
    }
  });

  it('FacilityHub: the gem is a real useItem of the item writer 49563 (not the hub teleport), then the steward; the guide is full', () => {
    const p = planGuide(pb, 'FacilityHub');
    expect(p.steps[0].actions).toEqual([
      { kind: 'shard', verb: 'give 49563' },
      { kind: 'agent', op: 'useItem', target: { wcid: 49563, name: 'Facility Hub Portal Gem' } },
    ]);
    expect(modes('FacilityHub')).toEqual([['gem', 'real'], ['steward', 'real']]);
    expect(p.mode).toBe('full');
  });

  it('Unbidden door step: goto step, then walkUse the door object named by the pin', () => {
    expect(planGuide(pb, 'UnbiddenDoorHoltburg').steps[1].actions).toEqual([
      { kind: 'shard', verb: 'goto step UnbiddenDoorHoltburg door' },
      { kind: 'agent', op: 'walkUse', target: { wcid: 1000086, name: 'Unbidden Door of Holtburg' } },
    ]);
  });

  it('Unbidden return: the anyOf of a hand-in and the Returned stamp plans the hand-in, with the horn given in that step', () => {
    expect(planGuide(pb, 'UnbiddenDoorShoushi').steps[4].actions.map(describeAction)).toEqual([
      'shard give 1000107', 'shard goto npc 1000103', 'agent give 1000107 "Kaede\'s Calling-Horn" -> 1000103 "Ando Shiraiwa"',
    ]);
  });

  it('Academy setup: untrackOnLeave sends the player to the first step before tracking', () => {
    expect(planGuide(pb, 'TrainingAcademy').setup.map(describeAction)).toEqual(['shard reset quests TrainingAcademy', 'shard reset inv', 'shard goto step TrainingAcademy greet', 'shard track TrainingAcademy']);
  });

  it('golden plans for all seven guides', () => {
    const text = planGuides(pb, [...CHAIN].sort()).map((p) => planLines(p).join('\n')).join('\n\n') + '\n';
    expect(text).toBe(readFileSync(GOLDEN, 'utf8'));
  });

  it('planning is a pure function: a frozen playbook plans twice to the same result', () => {
    const frozen = deepFreeze(loadPlaybookFile(FIXTURE));
    for (const id of CHAIN) expect(planGuide(frozen, id)).toEqual(planGuide(frozen, id));
  });
});

// ------------------------------------------------------------------------------------------------------------------------- selection + cli

describe('selection and coverage', () => {
  const pb = pbOf([guide('B1', [step('a', { talk: 1 })], { tier: 'B' }), guide('A2', [step('a', { talk: 1 })]), guide('A1', [step('a', { stamp: 'S' })])]);

  it('selectGuides: ids in the given order, all and tier sorted, unknown ids throw', () => {
    expect(selectGuides(pb, { ids: ['B1', 'A1'] })).toEqual(['B1', 'A1']);
    expect(selectGuides(pb, { all: true })).toEqual(['A1', 'A2', 'B1']);
    expect(selectGuides(pb, { tier: 'A' })).toEqual(['A1', 'A2']);
    expect(selectGuides(pb, { tier: 'C' })).toEqual([]);
    expect(() => selectGuides(pb, { ids: ['A1', 'Nope'] })).toThrow(/Nope/);
    expect(() => selectGuides(pb, {})).toThrow();
  });

  it('coverageRow counts steps by mode', () => {
    const row = coverageRow(planGuide(pbOf([guide('G', [step('a', { talk: 1 }), step('b', { stamp: 'S' }), step('c', { kill: 1, need: 1 }), step('d', { talk: 1 }, { optional: true }), step('e', { enter: 'x' })])]), 'G'));
    expect(row).toEqual({ guideId: 'G', tier: 'A', mode: 'partial-gap', steps: 5, counts: { real: 1, kill: 1, shortcut: 1, skip: 1, gap: 1 } });
  });
});

describe('plan-guides CLI', () => {
  const pb = loadPlaybookFile(FIXTURE);
  const exec = (argv: string[]): { code: number; out: string; err: string } => {
    const out: string[] = [];
    const err: string[] = [];
    const code = run(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, () => pb);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('parseArgs: each selector, --optional, --json; exactly one selector is required', () => {
    expect(parseArgs(['--playbook', 'p', '--guide', 'a, b'])).toMatchObject({ playbook: 'p', selection: { ids: ['a', 'b'] }, optional: false, json: false });
    expect(parseArgs(['--playbook', 'p', '--all', '--optional', '--json'])).toMatchObject({ selection: { all: true }, optional: true, json: true });
    expect(parseArgs(['--playbook', 'p', '--tier', 'B']).selection).toEqual({ tier: 'B' });
    expect(() => parseArgs(['--all'])).toThrow(/--playbook is required/);
    expect(() => parseArgs(['--playbook', 'p'])).toThrow(/exactly one of/);
    expect(() => parseArgs(['--playbook', 'p', '--all', '--tier', 'A'])).toThrow(/exactly one of/);
    expect(() => parseArgs(['--playbook', 'p', '--tier', 'Q'])).toThrow(/A, B or C/);
    expect(() => parseArgs(['--playbook', 'p', '--guide'])).toThrow(UsageError);
    expect(() => parseArgs(['--wibble'])).toThrow(/unknown argument/);
  });

  it('--guide prints those plans in order and a coverage table', () => {
    const { code, out } = exec(['--playbook', 'x', '--guide', 'FacilityHub,PathwardenHoltburg']);
    expect(code).toBe(0);
    expect(out.indexOf('FacilityHub tier=A mode=full')).toBeLessThan(out.indexOf('PathwardenHoltburg tier=A mode=wired'));
    expect(out).toMatch(/guides by mode: full=1 wired=1 partial-gap=0 none=0/);
    expect(out).toMatch(/^TOTAL +6 +5 +0 +1 +0 +0$/m);
  });

  it('--all prints the golden plans verbatim followed by the table; --tier filters', () => {
    const all = exec(['--playbook', 'x', '--all']);
    expect(all.code).toBe(0);
    expect(all.out.startsWith(readFileSync(GOLDEN, 'utf8').trimEnd())).toBe(true);
    expect(exec(['--playbook', 'x', '--tier', 'B']).out).toBe(formatCoverage([]).join('\n'));
  });

  it('--optional changes the plan', () => {
    expect(exec(['--playbook', 'x', '--guide', 'TrainingAcademy']).out).toMatch(/\[3\] wasps skip optional/);
    expect(exec(['--playbook', 'x', '--guide', 'TrainingAcademy', '--optional']).out).toMatch(/\[3\] wasps real optional/);
  });

  it('--json prints the plans and coverage as parseable JSON', () => {
    const j = JSON.parse(exec(['--playbook', 'x', '--guide', 'FacilityHub', '--json']).out);
    expect(j.guidesSha).toBe(pb.guidesSha);
    expect(j.plans).toHaveLength(1);
    expect(j.plans[0].guideId).toBe('FacilityHub');
    expect(j.coverage[0]).toMatchObject({ guideId: 'FacilityHub', mode: 'full', steps: 2 });
  });

  it('exits 2 with a message for an unknown guide, a bad playbook and bad arguments', () => {
    expect(exec(['--playbook', 'x', '--guide', 'Nope'])).toMatchObject({ code: 2, err: expect.stringMatching(/not in the playbook: Nope/) });
    expect(exec(['--playbook', 'x'])).toMatchObject({ code: 2, err: expect.stringMatching(/usage:/) });
    const bad: { code: number; err: string[] } = { code: 0, err: [] };
    bad.code = run(['--playbook', 'x', '--all'], { out: () => {}, err: (l) => bad.err.push(l) }, () => { throw new PlaybookError(['schema: expected 1']); });
    expect(bad.code).toBe(2);
    expect(bad.err.join()).toMatch(/invalid playbook/);
    expect(run(['--playbook', '/nonexistent/playbook.json', '--all'], { out: () => {}, err: () => {} })).toBe(2);
  });

  it('--help exits 0 without reading the playbook', () => {
    expect(run(['--help'], { out: () => {}, err: () => {} }, () => { throw new Error('must not load'); })).toBe(0);
  });
});

describe('describeAction', () => {
  it('renders each action kind', () => {
    const a: Action[] = [
      { kind: 'shard', verb: 'give 5', ifMissing: true },
      { kind: 'wait', ms: 5000 },
      { kind: 'agent', op: 'attack', target: { wcid: 3, name: 'Drudge' } },
      { kind: 'agent', op: 'give', target: { wcid: 3 }, item: { wcid: 4, name: 'Horn' } },
    ];
    expect(a.map(describeAction)).toEqual(['shard give 5 (if missing)', 'wait 5000ms', 'agent attack 3 "Drudge"', 'agent give 4 "Horn" -> 3']);
  });
});

// ------------------------------------------------------------------------------------------------------------- schema 2, travel, pickups

describe('playbook schema 2', () => {
  const v1 = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;
  const v2 = JSON.parse(readFileSync(FIXTURE_V2, 'utf8')) as Record<string, unknown>;
  const withV2 = (extra: Record<string, unknown>): Record<string, unknown> => ({ ...v2, ...extra });

  it('schema 1 and schema 2 both parse; v1 carries no carriers or items; v2 carries them', () => {
    const a = validatePlaybook(v1);
    const b = validatePlaybook(v2);
    expect(a.schema).toBe(1);
    expect('carriers' in a || 'items' in a).toBe(false);
    expect(b.schema).toBe(2);
    expect(b.carriers).toEqual({ capacademypickup: [13239], gauntletsacademypickup: [13240], leggingsacademypickup: [13241] });
    expect(b.items?.['29336']).toEqual([{ kind: 'create', source: 30995, destination: 0 }, { kind: 'quantum', detail: 'unmodelled source' }]);
    expect(loadPlaybookFile(FIXTURE_V2).guides).toEqual(a.guides);
  });

  it('rejects other schema numbers; accepts a v2 playbook with carriers and items absent and unknown source kinds', () => {
    expect(playbookIssues({ ...v1, schema: 3 })).toEqual([expect.stringMatching(/expected 1 or 2, found 3/)]);
    expect(playbookIssues({ ...v1, schema: 2 })).toEqual([]);
    expect(playbookIssues(withV2({ items: { '5': [{ kind: 'quantum', detail: 'x' }], '6': [] } }))).toEqual([]);
  });

  it('v2 validation errors name the offending key', () => {
    expect(playbookIssues(withV2({ carriers: [] }))).toEqual([expect.stringMatching(/^carriers: an object/)]);
    expect(playbookIssues(withV2({ carriers: { Mixed: [1] } }))).toEqual([expect.stringMatching(/carriers\.Mixed: the key must be lowercase/)]);
    expect(playbookIssues(withV2({ carriers: { ok: [1, 0] } }))).toEqual([expect.stringMatching(/carriers\.ok: an array of wcids/)]);
    expect(playbookIssues(withV2({ carriers: { ok: 5 } }))).toEqual([expect.stringMatching(/carriers\.ok: an array of wcids/)]);
    expect(playbookIssues(withV2({ items: 'x' }))).toEqual([expect.stringMatching(/^items: an object/)]);
    expect(playbookIssues(withV2({ items: { abc: [] } }))).toEqual([expect.stringMatching(/items\.abc: the key must be a decimal wcid/)]);
    expect(playbookIssues(withV2({ items: { '7': {} } }))).toEqual([expect.stringMatching(/items\.7: an array of sources/)]);
    expect(playbookIssues(withV2({ items: { '7': [{ kind: 5 }, 'x', { kind: '' }] } }))).toHaveLength(3);
    expect(() => parsePlaybook(JSON.stringify(withV2({ items: { '7': [{}] } })))).toThrow(PlaybookError);
  });

  it('a give source\'s optional `for` must be a positive integer (the handed item\'s wcid); absent is fine', () => {
    expect(playbookIssues(withV2({ items: { '7': [{ kind: 'give', source: 5 }, { kind: 'give', source: 5, for: 11 }] } }))).toEqual([]);
    for (const bad of ['11', 0, -3, 1.5, null]) {
      expect(playbookIssues(withV2({ items: { '7': [{ kind: 'give', source: 5, for: bad }] } })), JSON.stringify(bad)).toEqual([expect.stringMatching(/items\.7\[0\]\.for: a positive integer/)]);
    }
    expect(playbookIssues(withV2({ items: { '7': [{ kind: 'create', source: 5, for: 'x' }] } }))).toEqual([]);   // only a give source carries `for`
  });
});

describe('travel and pickups', () => {
  const stamp = (n: string): Condition => ({ stamp: n });
  const src = (kind: string, extra: Record<string, unknown> = {}): ItemSource => ({ kind, ...extra });
  const v2pb = (steps: GuideStep[], extra: Partial<Playbook> = {}, writers: Record<string, Writer[]> = {}, weenies: Record<number, [number, string]> = {}): Playbook => ({ ...pbOf([guide('G', steps)], writers, weenies), schema: 2, ...extra });
  const planOf = (pb: Playbook, opts: { travel?: boolean; pickups?: boolean } = {}): Plan => planGuide(pb, 'G', opts);
  const GOTO: Action = { kind: 'shard', verb: 'goto npc 7' };

  it('travel: a step goto becomes navto + travel with the original goto as fallback; the setup goto stays a teleport', () => {
    const pb = pbOf([guide('G', [step('a', { talk: 7 })], { untrackOnLeave: 'x', landblockSets: { x: ['0x0001'] } })], {}, { 7: [CREATURE, 'Bob'] });
    const plan = planOf(pb, { travel: true });
    expect(plan.setup.map(describeAction)).toContain('shard goto step G a');
    expect(plan.steps[0].actions).toEqual([
      { kind: 'shard', verb: 'navto npc 7' },
      { kind: 'agent', op: 'travel', timeoutMs: TRAVEL_TIMEOUT_MS, fallback: GOTO },
      { kind: 'agent', op: 'walkUse', target: { wcid: 7, name: 'Bob' } },
    ]);
    expect(plan.steps[0].travel).toBe(true);
    expect(plan.steps[0].pickup).toBeUndefined();
  });

  it('travel covers goto step and goto set, in wrapped sub-steps too, and never rewrites give or kill', () => {
    const inner = guide('Inner', [step('i1', { enter: 'k' }), step('i2', { kill: 3, need: 1 })], { landblockSets: { k: ['0x0002'] } });
    const outer = guide('G', [step('w', { allSteps: true }, { guide: { id: 'Inner', through: 'i2' }, npc: 5 }), step('e', { enter: 'z' })], { landblockSets: { z: ['0x0003'] } });
    const pb = pbOf([outer, inner]);
    const plan = planOf(pb, { travel: true });
    const verbsOf = (s: PlannedStep): string[] => s.actions.filter((a) => a.kind === 'shard').map((a) => (a as { verb: string }).verb);
    expect(verbsOf(plan.steps[0])).toEqual(['navto step G w', 'kill 3']);
    expect(verbsOf(plan.steps[0].sub![0])).toEqual(['navto step G w']);
    expect(verbsOf(plan.steps[1])).toEqual(['navto set G z']);
    expect(plan.steps[0].actions.find((a) => a.kind === 'agent')).toMatchObject({ op: 'travel', fallback: { verb: 'goto step G w' } });
  });

  it('options off: plans are identical to the defaults and a v2 playbook plans like its v1 twin (goldens untouched)', () => {
    const v1 = loadPlaybookFile(FIXTURE);
    const v2 = loadPlaybookFile(FIXTURE_V2);
    for (const id of CHAIN) {
      expect(planGuide(v2, id)).toEqual(planGuide(v1, id));
      expect(planGuide(v1, id, { travel: false, pickups: false })).toEqual(planGuide(v1, id));
    }
    const out: string[] = [];
    run(['--playbook', 'x', '--all'], { out: (l) => out.push(l), err: () => {} }, () => v2);
    expect(out.join('\n').startsWith(readFileSync(GOLDEN, 'utf8').trimEnd())).toBe(true);
    expect(out.join('\n')).not.toMatch(/travel|pickups/);
  });

  it('golden plans for the v2 onboarding fixture with --travel, --pickups and both', () => {
    const pb = loadPlaybookFile(FIXTURE_V2);
    const exec = (argv: string[]): string => {
      const out: string[] = [];
      expect(run(['--playbook', 'x', '--all', ...argv], { out: (l) => out.push(l), err: () => {} }, () => pb)).toBe(0);
      return out.join('\n') + '\n';
    };
    expect(exec(['--travel'])).toBe(goldenV2('travel'));
    expect(exec(['--pickups'])).toBe(goldenV2('pickups'));
    expect(exec(['--travel', '--pickups'])).toBe(goldenV2('travel-pickups'));
  });

  it('pickups: a stamp with no usable writer becomes a pickup of its carrier, with the exact Phase 1 stamp set as fallback', () => {
    const pb = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: { '500': [src('placed', { landblock: '0x0363' })] } });
    const phase1 = planOf(pb).steps[0];
    const plan = planOf(pb, { pickups: true }).steps[0];
    expect(plan.actions).toEqual([{ kind: 'shard', verb: 'goto item 500' }, { kind: 'agent', op: 'pickUp', target: { wcid: 500 }, fallback: phase1.actions[0], expectStamp: 'Foo' }]);
    expect(phase1.actions).toEqual([{ kind: 'shard', verb: 'stamp set Foo' }]);
    expect(plan.mode).toBe('shortcut');
    expect(plan.pickup).toBe(true);
    expect(plan.travel).toBeUndefined();
    const both = planOf(pb, { pickups: true, travel: true }).steps[0];
    expect(both.actions.map(describeAction)).toEqual(['shard navto item 500', `agent travel (${TRAVEL_TIMEOUT_MS}ms) [fallback: shard goto item 500]`, 'agent pickUp 500 (expects stamp Foo) [fallback: shard stamp set Foo]']);
  });

  it('pickups: a stamp with a usable writer keeps the writer route', () => {
    const pb = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: { '500': [src('placed')] } }, { foo: [writer(7, 'Use')] }, { 7: [CREATURE, 'Bob'] });
    expect(planOf(pb, { pickups: true }).steps[0]).toEqual(planOf(pb).steps[0]);
  });

  it('pickups: a carrier needs a placed or generated source; treasure, create, give, recipe, unknown kinds and an unknown or empty list keep the Phase 1 shortcut', () => {
    for (const sources of [[src('treasure', { source: 's', profile: 'p' })], [src('create', { source: 's', destination: 'd' })], [src('give', { source: 's' })], [src('recipe', { recipe: 1 })], [src('mystery', { detail: 'x' })], []]) {
      const pb = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: { '500': sources } });
      expect(planOf(pb, { pickups: true })).toEqual(planOf(pb));
    }
    const unknown = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: {} });
    expect(planOf(unknown, { pickups: true })).toEqual(planOf(unknown));
    expect(planOf(pbOf([guide('G', [step('a', stamp('Foo'))])]), { pickups: true })).toEqual(planOf(pbOf([guide('G', [step('a', stamp('Foo'))])])));
  });

  it('pickups: the carrier is the lowest wcid with a ground source, whatever the list order', () => {
    const items = { '300': [src('treasure', { source: 's', profile: 'p' })], '400': [src('generated', { source: 'g' })], '500': [src('placed')], '600': [src('placed')] };
    const a = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [600, 500, 400, 300] }, items });
    const b = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [300, 400, 500, 600] }, items });
    expect(pickCarrier(a, 'FOO')).toBe(400);
    expect(pickCarrier(b, 'Foo')).toBe(400);
    expect(planOf(a, { pickups: true })).toEqual(planOf(b, { pickups: true }));
    expect(planOf(a, { pickups: true }).steps[0].actions[0]).toEqual({ kind: 'shard', verb: 'goto item 400' });
    expect(pickCarrier(v2pb([], { carriers: { foo: [1] }, items: { '1': [] } }), 'foo')).toBeNull();
  });

  it('pickups: a hasItem leaf with a ground source becomes a pickup whose fallback is the Phase 1 give ifMissing; other sources keep the shortcut', () => {
    const pb = v2pb([step('a', { hasItem: 800 })], { items: { '800': [src('generated', { source: 'g' })] } }, {}, { 800: [GENERIC, 'Thing'] });
    const phase1 = planOf(pb).steps[0];
    const plan = planOf(pb, { pickups: true }).steps[0];
    expect(phase1.actions.map(describeAction)).toEqual(['wait 5000ms', 'shard give 800 (if missing)']);
    expect(plan.actions).toEqual([{ kind: 'shard', verb: 'goto item 800' }, { kind: 'agent', op: 'pickUp', target: { wcid: 800, name: 'Thing' }, fallback: phase1.actions[1], ifMissing: true }]);
    const treasureOnly = v2pb([step('a', { hasItem: 800 })], { items: { '800': [src('treasure', { source: 's', profile: 'p' })] } });
    expect(planOf(treasureOnly, { pickups: true })).toEqual(planOf(treasureOnly));
    const stack = v2pb([step('a', { hasItem: 800, count: 3 })], { items: { '800': [src('placed')] } });
    expect(planOf(stack, { pickups: true })).toEqual(planOf(stack));
  });

  it('pickups keep the latch effects of the Phase 1 leaf, so latch notes and the pre assertion do not change', () => {
    const steps = [step('a', { stamp: 'Foo' }), step('b', { hasItem: 800 })];
    const pb = v2pb(steps, { carriers: { foo: [500] }, items: { '500': [src('placed')], '800': [src('placed')] } });
    const off = planOf(pb);
    const on = planOf(pb, { pickups: true });
    expect(on.steps.map((s) => [s.pre, s.post, s.note, s.mode])).toEqual(off.steps.map((s) => [s.pre, s.post, s.note, s.mode]));
    expect(on.mode).toBe(off.mode);
  });

  it('coverage: travel and pickups columns appear only for the modes that were on', () => {
    const pb = loadPlaybookFile(FIXTURE_V2);
    const plan = planGuide(pb, 'TrainingAcademy', { travel: true, pickups: true });
    expect(coverageRow(plan)).not.toHaveProperty('travel');
    expect(coverageRowFor(plan, { travel: true, pickups: true })).toMatchObject({ travel: 5, pickups: 1, steps: 7 });
    expect(coverageRowFor(plan, { pickups: true })).toMatchObject({ pickups: 1 });
    expect(coverageRowFor(plan, { pickups: true })).not.toHaveProperty('travel');
    expect(parseArgs(['--playbook', 'p', '--all', '--travel', '--pickups'])).toMatchObject({ travel: true, pickups: true });
    expect(parseArgs(['--playbook', 'p', '--all'])).toMatchObject({ travel: false, pickups: false });
    const table = formatCoverage([coverageRowFor(plan, { travel: true })]);
    expect(table[0]).toMatch(/gap {2}travel$/);
  });

  it('pickups: a placed-only carrier is still a pickup, flagged expectStamp so the executor can fall back when the stamp does not appear', () => {
    const pb = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: { '500': [src('placed', { landblock: '0x0363' })] } });
    expect(planOf(pb, { pickups: true }).steps[0].actions[1]).toMatchObject({ op: 'pickUp', expectStamp: 'Foo', fallback: { verb: 'stamp set Foo' } });
  });

  it('pickups: a generated carrier beats a placed one, then the lowest wcid wins', () => {
    const items = { '100': [src('placed')], '200': [src('placed')], '700': [src('generated', { source: 'g' })], '800': [src('generated', { source: 'g' })] };
    expect(pickCarrier(v2pb([], { carriers: { foo: [100, 200, 800, 700] }, items }), 'foo')).toBe(700);
    expect(pickCarrier(v2pb([], { carriers: { foo: [200, 100] }, items }), 'foo')).toBe(100);
    expect(pickCarrier(v2pb([], { carriers: { foo: [800, 100] }, items }), 'foo')).toBe(800);
    expect(pickCarrier(v2pb([], { carriers: { foo: [100] }, items: { '100': [src('placed'), src('generated', { source: 'g' })], '50': [src('placed')] } }), 'foo')).toBe(100);
  });

  it('pickups: a hasItem item that also has a create or give source keeps the Phase 1 wait before an ifMissing pickup', () => {
    for (const other of [src('create', { source: 1, destination: 0 }), src('give', { source: 1 })]) {
      const pb = v2pb([step('a', { hasItem: 800 })], { items: { '800': [other, src('placed')] } });
      const acts = planOf(pb, { pickups: true }).steps[0].actions;
      expect(acts.map(describeAction)).toEqual(['wait 5000ms', 'shard goto item 800', 'agent pickUp 800 (if missing) [fallback: shard give 800 (if missing)]']);
    }
    const placedOnly = v2pb([step('a', { hasItem: 800 })], { items: { '800': [src('placed')] } });
    expect(planOf(placedOnly, { pickups: true }).steps[0].actions.some((a) => a.kind === 'wait')).toBe(false);
  });

  it('hasItem + travel + pickups: wait, navto item, travel (goto item fallback), ifMissing pickUp', () => {
    const pb = v2pb([step('a', { hasItem: 800 })], { items: { '800': [src('create', { source: 1, destination: 0 }), src('generated', { source: 'g' })] } });
    expect(planOf(pb, { pickups: true, travel: true }).steps[0].actions.map(describeAction)).toEqual([
      'wait 5000ms', 'shard navto item 800', `agent travel (${TRAVEL_TIMEOUT_MS}ms) [fallback: shard goto item 800]`, 'agent pickUp 800 (if missing) [fallback: shard give 800 (if missing)]',
    ]);
  });

  it('--pickups on a schema 1 playbook prints a one-line stderr notice and still plans', () => {
    const err: string[] = [];
    const code = run(['--playbook', 'x', '--guide', 'TrainingAcademy', '--pickups'], { out: () => {}, err: (l) => err.push(l) }, () => loadPlaybookFile(FIXTURE));
    expect(code).toBe(0);
    expect(err).toEqual([expect.stringMatching(/^note: --pickups has no effect on a schema 1 playbook/)]);
    const err2: string[] = [];
    run(['--playbook', 'x', '--guide', 'TrainingAcademy', '--pickups'], { out: () => {}, err: (l) => err2.push(l) }, () => loadPlaybookFile(FIXTURE_V2));
    expect(err2).toEqual([]);
  });

  it('gateStampReader ignores pickUp and travel targets: an item wcid is not an NPC whose writers get erased', () => {
    const pb = v2pb([step('a', stamp('Foo'))], { carriers: { foo: [500] }, items: { '500': [src('placed')] } }, { zzz: [writer(500, 'Use')] });
    const plan = planOf(pb, { pickups: true, travel: true });
    expect(plan.steps[0].actions.some((a) => a.kind === 'agent' && a.op === 'pickUp')).toBe(true);
    expect(gateStampReader(pb, new Map([['G', plan]]))('G')).toEqual([]);
  });

  // ---- pickupQuests: the erase list follows the items a plan obtains, from the playbook's data only ----

  const sorted = (xs: string[]): string[] => [...xs].sort();

  it('pickupQuests: every item a strict or pickup plan obtains adds its quest (cut at @, lowercase) to the gate list; an item the plan never touches adds none', () => {
    const items = {
      '500': [src('create', { source: 9001, destination: 9, chance: 1 })],            // corpse loot: fightLoot
      '501': [src('placed', { landblock: '0x0363' })],                                 // ground: pickUp
      '502': [src('generated', { source: 7 })],                                        // generator: pickUp
      '503': [src('give', { source: 77 })],                                            // given by an NPC: only a condition names it
      '999': [src('placed')],                                                          // no step wants it
    };
    const pickupQuests = { '500': 'LootQuest@a note', '501': 'GroundQuest', '502': 'GenQuest', '503': 'GiveQuest', '999': 'NeverWanted' };
    const pb = v2pb([step('a', { hasItem: 500 }), step('b', { hasItem: 501 }), step('c', { hasItem: 502 }), step('d', { hasItem: 503 })], { items, pickupQuests });
    for (const opts of [{ strict: true, travel: true }, { pickups: true }, {}]) {
      const plan = planGuide(pb, 'G', opts);
      const gate = gateStampReader(pb, new Map([['G', plan]]))('G');
      expect(gate, JSON.stringify(opts)).toEqual(sorted(['lootquest', 'groundquest', 'genquest', 'givequest']));
    }
    // the strict plan really loots and picks up (so the erases above are for items the plan obtains, not only conditions)
    const strict = planGuide(pb, 'G', { strict: true, travel: true });
    const acts = strict.steps.flatMap((s) => s.actions);
    expect(acts.some((a) => a.kind === 'fightLoot' && a.item === 500)).toBe(true);
    expect(acts.some((a) => a.kind === 'agent' && a.op === 'pickUp' && a.target.wcid === 501)).toBe(true);
  });

  it('pickupQuests: a playbook without the field gives exactly the gate list it always gave', () => {
    const base = v2pb([step('a', { hasItem: 500 })], { items: { '500': [src('create', { source: 9001, destination: 9, chance: 1 })] } }, { zzz: [writer(500, 'Use')] });
    expect(base.pickupQuests).toBeUndefined();
    const plan = planGuide(base, 'G', { strict: true, travel: true });
    expect(gateStampReader(base, new Map([['G', plan]]))('G')).toEqual([]);
    const withField = { ...base, pickupQuests: { '500': 'Q' } };
    expect(gateStampReader(withField, new Map([['G', plan]]))('G')).toEqual(['q']);
  });

  it('pickupQuests: validated (decimal wcid keys, non-empty names) and kept by validatePlaybook; an older playbook still loads', () => {
    const raw = JSON.parse(readFileSync(FIXTURE_V2, 'utf8')) as Record<string, unknown>;
    expect(validatePlaybook(raw).pickupQuests).toBeUndefined();
    expect(validatePlaybook({ ...raw, pickupQuests: { '13089': 'CarpWing' } }).pickupQuests).toEqual({ '13089': 'CarpWing' });
    expect(playbookIssues({ ...raw, pickupQuests: { x: 'Q', '5': '' } })).toEqual(expect.arrayContaining([expect.stringContaining('pickupQuests.x'), expect.stringContaining('pickupQuests.5')]));
    expect(playbookIssues({ ...raw, pickupQuests: [] })).toEqual([expect.stringContaining('pickupQuests')]);
  });

  it('pickupQuests on the TrainingAcademy-shaped fixture: the three one-time pickups are in the gate list for the strict and the pickup plan', () => {
    const base = loadPlaybookFile(FIXTURE_V2);
    const pb: Playbook = {
      ...base,
      items: { ...base.items, '13089': [src('create', { source: 12704, destination: 9, chance: 0.3 })], '12710': [src('create', { source: 12703, destination: 9, chance: 1 })] },
      pickupQuests: { '13089': 'CarpWing', '12710': 'BellowsNewbiePickedUp', '29336': 'ProtectionOrb' },
    };
    for (const opts of [{ strict: true, travel: true, pickups: true, includeOptional: true }, { pickups: true, includeOptional: true }]) {
      const gate = gateStampReader(pb, new Map([['TrainingAcademy', planGuide(pb, 'TrainingAcademy', opts)]]))('TrainingAcademy');
      expect(gate, JSON.stringify(opts)).toEqual(expect.arrayContaining(['carpwing', 'bellowsnewbiepickedup', 'protectionorb']));
    }
  });

  // The whole shipped playbook (a few hundred guides): for every guide, every item its plan obtains that has a pickup quest gets an erase. The playbook is exported by
  // ACE (`questguides-playbook`); DW_FULL_PLAYBOOK points at one, the test is skipped without it.
  it.skipIf(!process.env.DW_FULL_PLAYBOOK)('whole playbook: every item every guide plans to obtain that has a pickup quest is erased in setup', () => {
    const pb = loadPlaybookFile(process.env.DW_FULL_PLAYBOOK as string);
    expect(Object.keys(pb.pickupQuests ?? {}).length, 'the exported playbook carries pickupQuests').toBeGreaterThan(0);
    const modes = [{ strict: true, travel: true, pickups: true, includeOptional: true }, { pickups: true }, {}];
    const touched = new Set<string>();
    let guidesAffected = 0;
    let itemAssertions = 0;
    for (const id of Object.keys(pb.guides)) {
      let affected = false;
      for (const opts of modes) {
        const plan = planGuide(pb, id, opts);
        const gate = new Set(gateStampReader(pb, new Map([[id, plan]]))(id));
        // an independent oracle: the items named by the plan's own actions and the guide's own conditions
        const wanted = new Set<number>();
        for (const a of plan.steps.flatMap((s) => s.actions)) {
          if (a.kind === 'fightLoot') wanted.add(a.item);
          if (a.kind === 'agent' && a.op === 'pickUp') wanted.add(a.target.wcid);
        }
        for (const s of pb.guides[id].steps) { const m = JSON.stringify(s.done).matchAll(/"hasItem":(\d+)/g); for (const x of m) wanted.add(Number(x[1])); }
        for (const w of wanted) {
          const q = pb.pickupQuests?.[String(w)];
          if (q === undefined) continue;
          itemAssertions++;
          touched.add(`${w}`);
          affected = true;
          expect(gate.has(q.split('@')[0].toLowerCase()), `${id} (${JSON.stringify(opts)}): item ${w} quest ${q} is erased in setup`).toBe(true);
        }
      }
      if (affected) guidesAffected++;
    }
    console.log(`whole playbook: ${Object.keys(pb.guides).length} guides, ${guidesAffected} with a pickup-quest item, ${touched.size} distinct items, ${itemAssertions} assertions`);
  });

  it('describeAction renders travel and pickUp with their fallbacks', () => {
    expect(describeAction({ kind: 'agent', op: 'travel', timeoutMs: 5, fallback: { kind: 'shard', verb: 'goto npc 1' } })).toBe('agent travel (5ms) [fallback: shard goto npc 1]');
    expect(describeAction({ kind: 'agent', op: 'pickUp', target: { wcid: 4, name: 'Cap' }, fallback: { kind: 'shard', verb: 'give 4', ifMissing: true } })).toBe('agent pickUp 4 "Cap" [fallback: shard give 4 (if missing)]');
    expect(describeAction({ kind: 'agent', op: 'pickUp', target: { wcid: 4 }, ifMissing: true, expectStamp: 'S', fallback: { kind: 'shard', verb: 'stamp set S' } })).toBe('agent pickUp 4 (if missing) (expects stamp S) [fallback: shard stamp set S]');
  });
});
