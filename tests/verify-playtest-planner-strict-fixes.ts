/**
 * tools/playtest planner, strict mode: three fixes found in the 2026-12-17 strict runs. Pure: no browser, no shard.
 *
 *  1. A strict `enter` step walks the guide's landblock set (`navto set` + travel: the server's Nav carries the walker through the portal), never `goto step`,
 *     which stops at the portal's entrance (Mnemosyne `site`, StoneTool `vault`: "arrived after 0.9 s", then the assert polled 90 s).
 *  2. The setup `goto step` only names a first step that has a place; otherwise the giver, otherwise nothing (GemOfImpulse: `ERR noplacement`).
 *  3. A stamp several placed copies of one writer write (TrainingAcademy `sentry`: four per-town Sentries taking the same Orb) is one `navto npc W1,W2,..` and a
 *     `give` / `walkUse` carrying `candidates`, so the SERVER picks the copy (the executor half is in verify-playtest-executor.ts).
 *
 * Golden plans come from tests/fixtures/playtest/playbook-strict-fixes.json: the four guides cut out of the exported playbook with every writer, item and weenie
 * they reference. The whole-playbook invariants run only when DW_FULL_PLAYBOOK points at an exported playbook.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadPlaybookFile, type Condition, type Guide, type GuideStep, type Playbook, type Writer } from '../tools/playtest/playbook.ts';
import { gateStampReader, stepReadsDetector, stepStampReader } from '../tools/playtest/run-data.ts';
import { stampReaders } from '../tools/playtest/run-guides.ts';
import { describeAction, MAX_NAVTO_WCIDS, planGuide, stepHasPlace, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'playtest', 'playbook-strict-fixes.json');
const KIT = { strict: true, weaponWcid: 4001 };
const lines = (s: PlannedStep | Action[]): string[] => (Array.isArray(s) ? s : s.actions).map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;
const real = loadPlaybookFile(FIXTURE);
const planReal = (id: string): Plan => planGuide(real, id, KIT);

// ------------------------------------------------------------------------------------------------------------------------------------- tiny builders

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (steps: GuideStep[], extra: Partial<Guide> = {}): Guide => ({ id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true }, ...extra });
const writer = (wcid: number, trigger: string, itemWcid: number | null = null): Writer => ({ wcid, trigger, itemWcid, itemName: null });
function pbOf(g: Guide, o: { writers?: Record<string, Writer[]>; weenies?: Record<string, { type: number; name: string | null }> } = {}): Playbook {
  // Every writer is one NPC named 'Npc' unless the case says otherwise: copies of one NPC share a name, which is what makes them siblings.
  const weenies: Record<string, { type: number; name: string | null }> = { '600': { type: 10, name: 'Npc' } };
  for (const ws of Object.values(o.writers ?? {})) for (const w of ws) weenies[String(w.wcid)] = { type: 10, name: 'Npc' };
  Object.assign(weenies, o.weenies ?? {});
  return { schema: 2, guidesSha: '0123456789abcdef', guides: { G: g }, dropped: [], writers: o.writers ?? {}, weenies, carriers: {}, items: {} };
}
const planG = (pb: Playbook, o: Record<string, unknown> = {}): Plan => planGuide(pb, 'G', { strict: true, ...o });

// ------------------------------------------------------------------------------------------------------------------------------- fix 1: strict enter

describe('strict enter walks the landblock set', () => {
  it('Mnemosyne `site` (a guide-text coordinate, so a place exists): navto set + travel, not navto step', () => {
    expect(lines(stepOf(planReal('Mnemosyne'), 'site'))).toEqual(['shard navto set Mnemosyne site', 'agent travel (600000ms) [arrive in landblocks 0x029D]']);
  });

  it('StoneTool `vault`: navto set + travel', () => {
    expect(lines(stepOf(planReal('StoneTool'), 'vault'))).toEqual(['shard navto set StoneTool vault', 'agent travel (600000ms) [arrive in landblocks 0x0137]']);
  });

  it('GemOfImpulse `area` and `tunnels` (no place of their own) walk their sets too', () => {
    const p = planReal('GemOfImpulse');
    expect(lines(stepOf(p, 'area'))).toEqual(['shard navto set GemOfImpulse area', 'agent travel (600000ms) [arrive in landblocks 0x02D2]']);
    expect(lines(stepOf(p, 'tunnels'))).toEqual(['shard navto set GemOfImpulse tunnels', 'agent travel (600000ms) [arrive in landblocks 0x02C6]']);
  });

  it('a pin with a wcid no longer adds a walkUse in strict (the route already goes through the portal); the travel has no fallback', () => {
    const g = guideOf([step('e', { enter: 'in' }, { pin: { wcid: 700 } })], { landblockSets: { in: ['0x0137'] } });
    const s = planG(pbOf(g)).steps[0];
    expect(s.actions).toEqual([{ kind: 'shard', verb: 'navto set G in' }, { kind: 'agent', op: 'travel', timeoutMs: 600000, arriveIn: [0x0137] }]);
    expect(s.mode).toBe('real');
  });

  it('the enter travel carries EVERY landblock of the set (an entry that is not a landblock id dropped)', () => {
    const many = guideOf([step('e', { enter: 'in' })], { landblockSets: { in: ['0x0137', '0x01E2', 'zz'] } });
    expect(planG(pbOf(many)).steps[0].actions[1]).toEqual({ kind: 'agent', op: 'travel', timeoutMs: 600000, arriveIn: [0x0137, 0x01e2] });
  });

  it('a landblock string is read as the SERVER reads it: 0x is hex, a bare number is decimal (482 is 0x01E2, not 0x482); a sign, a fraction, text and an id past 0xFFFF are dropped', () => {
    const g = guideOf([step('e', { enter: 'in' })], { landblockSets: { in: ['0x01E2', '482', ' 0X0137 ', '-1', '1.5', 'zz', '0x10000', '0x'] } });
    expect(planG(pbOf(g)).steps[0].actions[1]).toEqual({ kind: 'agent', op: 'travel', timeoutMs: 600000, arriveIn: [0x01e2, 482, 0x0137] });
  });

  it('a set with no usable landblock id (empty, or every entry unparsable) is a GAP, not a plain travel that would walk to the server\'s spot', () => {
    for (const set of [[], ['zz'], ['-3', '0x']]) {
      const g = guideOf([step('e', { enter: 'in' })], { landblockSets: { in: set } });
      const s = planG(pbOf(g)).steps[0];
      expect(s.mode, JSON.stringify(set)).toBe('gap');
      expect(s.actions, JSON.stringify(set)).toEqual([]);
      expect(s.note, JSON.stringify(set)).toContain('no usable landblock id');
    }
  });

  it('REALM: the server\'s enter detector needs the guide\'s realm and the client does not know its realm, so a realm != 0 guide keeps the plain travel (no arriveIn); realm 0 and an absent realm carry it', () => {
    const plain = { kind: 'agent', op: 'travel', timeoutMs: 600000 };
    const mk = (extra: Partial<Guide>) => guideOf([step('e', { enter: 'in' })], { landblockSets: { in: ['0x0137'] }, ...extra });
    expect(planG(pbOf(mk({ realm: 1 }))).steps[0].actions).toEqual([{ kind: 'shard', verb: 'navto set G in' }, plain]);
    expect(planG(pbOf(mk({ realm: 7 }))).steps[0].actions[1]).toEqual(plain);
    expect(planG(pbOf(mk({ realm: 0 }))).steps[0].actions[1]).toEqual({ ...plain, arriveIn: [0x0137] });
    expect(planG(pbOf(mk({}))).steps[0].actions[1]).toEqual({ ...plain, arriveIn: [0x0137] });
    // The realm that counts is the realm of the guide whose set it is (a wrapped inner guide), not the outer one.
    const inner = guideOf([step('i', { enter: 'k' })], { id: 'Inner', landblockSets: { k: ['0x0002'] }, realm: 1 });
    const outer = guideOf([step('w', { allSteps: true }, { guide: { id: 'Inner', through: 'i' }, npc: 5 })]);
    const pb = pbOf(outer);
    pb.guides.Inner = inner;
    expect(planG(pb).steps[0].actions[1]).toEqual(plain);
  });

  it('only an enter-set leaf carries arriveIn: a kill, a talk and a placed enter in a guide with no such set plan plain travels', () => {
    const g = guideOf([step('k', { kill: 600, need: 1 }), step('e', { enter: 'nowhere' }, { npc: 600 })], { landblockSets: { in: ['0x0137'] } });
    const acts = planG(pbOf(g)).steps.flatMap((s) => s.actions);
    expect(acts.filter((a) => a.kind === 'agent' && a.op === 'travel' && a.arriveIn !== undefined)).toEqual([]);
  });

  it('describeAction names the landblocks a travel is for', () => {
    expect(describeAction({ kind: 'agent', op: 'travel', timeoutMs: 600000, arriveIn: [0x0137, 0x01e2] })).toBe('agent travel (600000ms) [arrive in landblocks 0x0137,0x01E2]');
  });

  it('a key the guide has no set for keeps the old routes: a placed step goes to its place, an unplaced one is a gap', () => {
    const placed = guideOf([step('e', { enter: 'nowhere' }, { npc: 600 })]);
    expect(lines(planG(pbOf(placed)).steps[0])).toEqual(['shard navto step G e', 'agent travel (600000ms)']);
    const bare = guideOf([step('e', { enter: 'nowhere' })]);
    expect(planG(pbOf(bare)).steps[0].mode).toBe('gap');
  });

  it('a wrapped inner enter resolves the INNER guide set, as before', () => {
    const inner = guideOf([step('i', { enter: 'k' })], { id: 'Inner', landblockSets: { k: ['0x0002'] } });
    const outer = guideOf([step('w', { allSteps: true }, { guide: { id: 'Inner', through: 'i' }, npc: 5 })]);
    const pb = pbOf(outer);
    pb.guides.Inner = inner;
    expect(lines(planG(pb).steps[0])).toEqual(['shard navto set Inner k', 'agent travel (600000ms) [arrive in landblocks 0x0002]']);
  });

  it('non-strict is unchanged: a placed enter is `goto step` (plus walkUse of a pinned portal), an unplaced one `goto set`', () => {
    const pinned = guideOf([step('e', { enter: 'in' }, { pin: { wcid: 700 } })], { landblockSets: { in: ['0x0137'] } });
    expect(lines(planGuide(pbOf(pinned), 'G').steps[0])).toEqual(['shard goto step G e', 'agent walkUse 700']);
    const bare = guideOf([step('e', { enter: 'in' })], { landblockSets: { in: ['0x0137'] } });
    expect(lines(planGuide(pbOf(bare), 'G').steps[0])).toEqual(['shard goto set G in']);
    // The non-strict travel mode keeps its navto + fallback travel, with no arriveIn.
    expect(planGuide(pbOf(bare), 'G', { travel: true }).steps[0].actions).toEqual([{ kind: 'shard', verb: 'navto set G in' }, { kind: 'agent', op: 'travel', timeoutMs: 600000, fallback: { kind: 'shard', verb: 'goto set G in' } }]);
  });
});

// -------------------------------------------------------------------------------------------------------------------------- fix 2: setup goto

describe('the strict setup goto names a first step that has a place', () => {
  it('GemOfImpulse (first step has no place, the guide has a giver): goto npc <giver>, no goto step', () => {
    const p = planReal('GemOfImpulse');
    expect(lines(p.setup)).toEqual(['shard reset quests GemOfImpulse', 'shard reset inv', 'shard give 4001', 'shard goto npc 8370', 'shard track GemOfImpulse']);
  });

  it('a first step with a place keeps `goto step` (Mnemosyne: one coordinate pair in its text; TrainingAcademy: an npc)', () => {
    expect(lines(planReal('Mnemosyne').setup)).toContain('shard goto step Mnemosyne site');
    expect(lines(planReal('TrainingAcademy').setup)).toContain('shard goto step TrainingAcademy greet');
  });

  it('a first step whose only places are in its parts keeps `goto step`; with no placed part it goes to the giver', () => {
    const done = { allOf: [{ stamp: 'PageA' }, { stamp: 'PageB' }] };
    const unplaced = [{ id: 'a', text: 'no place' }, { id: 'b', text: 'From 48.2N, 88.5W to 12.3S, 45.6E' }];
    const gotos = (parts: NonNullable<GuideStep['parts']>): string[] => {
      const g = guideOf([step('pages', done, { text: 'Gather the pages.', parts })], { giver: { wcid: 601 } });
      return lines(planG(pbOf(g)).setup).filter((v) => v.startsWith('shard goto'));
    };
    for (const placed of [{ id: 'b', text: 'Walk to 48.2N, 88.5W' }, { id: 'b', text: 'x', npc: 77 }, { id: 'b', text: 'x', pin: { wcid: 500 } }]) {
      expect(gotos([unplaced[0]!, placed])).toEqual(['shard goto step G pages']);
    }
    expect(gotos(unplaced)).toEqual(['shard goto npc 601']);
  });

  it('no place and no giver: no goto at all, and track stays last', () => {
    const g = guideOf([step('a', { talk: 600 }, { text: 'Find the old man.' })]);
    expect(stepHasPlace(g.steps[0])).toBe(false);
    expect(lines(planG(pbOf(g)).setup)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });

  it('a guide with a giver but a null giver field is treated as having none', () => {
    const g = guideOf([step('a', { talk: 600 }, { text: 'Find the old man.' })], { giver: null });
    expect(lines(planG(pbOf(g)).setup)).toEqual(['shard reset quests G', 'shard reset inv', 'shard track G']);
  });

  it('the goto is still at most one, placed before track, with a weapon and requires gives', () => {
    const g = guideOf([step('a', { talk: 600 }, { text: 'Find the old man.' })], { giver: { wcid: 601 }, requires: [{ hasItem: 77 }] });
    const verbs = lines(planG(pbOf(g), { weaponWcid: 4001 }).setup);
    expect(verbs.filter((v) => v.startsWith('shard goto'))).toEqual(['shard goto npc 601']);
    expect(verbs.indexOf('shard goto npc 601')).toBeLessThan(verbs.indexOf('shard track G'));
  });

  it('an untrackOnLeave guide outside strict keeps its goto step as it was', () => {
    const g = guideOf([step('a', { talk: 600 }, { text: 'Find the old man.' })], { giver: { wcid: 601 }, untrackOnLeave: 'x' });
    expect(lines(planGuide(pbOf(g), 'G').setup)).toContain('shard goto step G a');
  });
});

// -------------------------------------------------------------------------------------------------------------------- fix 3: placed writer copies

describe('a stamp written by several placed copies of one writer', () => {
  const SENTRIES = [30990, 30992, 30993, 30994];
  const sentry = stepOf(planReal('TrainingAcademy'), 'sentry');

  it('TrainingAcademy `sentry`: one navto over all four Sentries, then a give carrying all four as candidates', () => {
    expect(sentry.actions).toEqual([
      { kind: 'shard', verb: 'navto npc 30990,30992,30993,30994' },
      { kind: 'agent', op: 'travel', timeoutMs: 600000 },
      { kind: 'agent', op: 'give', target: { wcid: 30990, name: 'Sentry' }, item: { wcid: 29336, name: 'Protection Orb' }, candidates: SENTRIES.map((wcid) => ({ wcid, name: 'Sentry' })) },
    ]);
    expect(lines(sentry).at(-1)).toBe('agent give 29336 "Protection Orb" -> one of 30990, 30992, 30993, 30994 "Sentry"');
    expect(sentry.mode).toBe('real');
  });

  const COPIES = [writer(10, 'Give', 50), writer(11, 'Give', 50), writer(12, 'Give', 50)];
  const withWriters = (ws: Writer[], stepExtra: Partial<GuideStep> = {}, extraGuide: Partial<Guide> = {}): Plan =>
    planG(pbOf(guideOf([step('s', { stamp: 'Done' }, stepExtra)], extraGuide), { writers: { done: ws }, weenies: { '50': { type: 22, name: 'Orb' } } }), {});
  // item 50 has no source in the playbook, so setup gives it: the leaf is a real hand-in either way
  const actionsOf = (p: Plan): Action[] => p.steps[0].actions;

  it('three copies: one navto naming all, in the exporter order, and the candidates match', () => {
    const a = actionsOf(withWriters(COPIES));
    expect(a[0]).toEqual({ kind: 'shard', verb: 'navto npc 10,11,12' });
    expect(a[a.length - 1]).toMatchObject({ op: 'give', target: { wcid: 10 }, candidates: [{ wcid: 10 }, { wcid: 11 }, { wcid: 12 }] });
  });

  it('a step that names its npc keeps the single-wcid path: no candidates key at all', () => {
    const a = actionsOf(withWriters(COPIES, { npc: 11 }));
    expect(a.find((x) => x.kind === 'shard')).toEqual({ kind: 'shard', verb: 'navto npc 11' });
    const give = a[a.length - 1];
    expect(give).toMatchObject({ op: 'give', target: { wcid: 11 } });
    expect('candidates' in give).toBe(false);
  });

  it('different NPCs that share a stamp, a trigger and an item are not copies: the single-wcid path, no candidates', () => {
    // the Training Academy has such pairs (a Guard and a Training Master, a Greeter and a Society Greeter): their emotes can differ in ways the playbook cannot show
    const pb = pbOf(guideOf([step('s', { stamp: 'Done' })]), { writers: { done: [writer(10, 'Give', 50), writer(11, 'Give', 50)] }, weenies: { '50': { type: 22, name: 'Orb' }, '10': { type: 10, name: 'Guard' }, '11': { type: 10, name: 'Master' } } });
    const a = planG(pb).steps[0].actions;
    expect(a.some((x) => x.kind === 'shard' && x.verb === 'navto npc 10')).toBe(true);
    expect(a.some((x) => 'candidates' in x)).toBe(false);
  });

  it('a writer with no known name is never a copy of another: nothing is assumed from a missing name', () => {
    const pb = pbOf(guideOf([step('s', { stamp: 'Done' })]), { writers: { done: [writer(10, 'Give', 50), writer(11, 'Give', 50)] }, weenies: { '50': { type: 22, name: 'Orb' }, '10': { type: 10, name: null }, '11': { type: 10, name: null } } });
    expect(planG(pb).steps[0].actions.some((x) => 'candidates' in x)).toBe(false);
  });

  it('a lone writer keeps the single-wcid path', () => {
    const a = actionsOf(withWriters([writer(10, 'Give', 50)]));
    expect(a.some((x) => x.kind === 'shard' && x.verb === 'navto npc 10')).toBe(true);
    expect('candidates' in a[a.length - 1]).toBe(false);
  });

  it('only true siblings count: another trigger, another item, a carried item type and a repeated wcid are left out', () => {
    const ws = [writer(10, 'Give', 50), writer(11, 'Refuse', 50), writer(12, 'Give', 51), writer(13, 'Give', 50), writer(13, 'Give', 50), writer(14, 'Give', 50)];
    const pb = pbOf(guideOf([step('s', { stamp: 'Done' })]), { writers: { done: ws }, weenies: { '50': { type: 22, name: 'Orb' }, '14': { type: 22, name: 'Carried Thing' } } });
    const a = planG(pb).steps[0].actions;
    expect(a[0]).toEqual({ kind: 'shard', verb: 'navto npc 10,13' });
    expect((a[a.length - 1] as { candidates: Array<{ wcid: number }> }).candidates.map((c) => c.wcid)).toEqual([10, 13]);
  });

  it('a bare Use writer with several copies is the same shape on walkUse', () => {
    const a = actionsOf(withWriters([writer(20, 'Use'), writer(21, 'Use')]));
    expect(a).toEqual([
      { kind: 'shard', verb: 'navto npc 20,21' },
      { kind: 'agent', op: 'travel', timeoutMs: 600000 },
      { kind: 'agent', op: 'walkUse', target: { wcid: 20, name: 'Npc' }, candidates: [{ wcid: 20, name: 'Npc' }, { wcid: 21, name: 'Npc' }] },
    ]);
  });

  it(`more copies than the server takes are cut to the first ${MAX_NAVTO_WCIDS}, the writer kept in, and the step says so`, () => {
    const many = Array.from({ length: MAX_NAVTO_WCIDS + 3 }, (_, i) => writer(100 + i, 'Use'));
    const p = withWriters(many);
    const a = actionsOf(p);
    expect((a[0] as { verb: string }).verb.split(' ')[2].split(',')).toHaveLength(MAX_NAVTO_WCIDS);
    expect((a[a.length - 1] as { candidates: unknown[] }).candidates).toHaveLength(MAX_NAVTO_WCIDS);
    expect(p.steps[0].note).toContain(`first ${MAX_NAVTO_WCIDS}`);
    expect(withWriters(COPIES).steps[0].note ?? '').not.toContain('placed copies');
  });

  it('non-strict is unchanged: the first writer, goto npc, no candidates', () => {
    const pb = pbOf(guideOf([step('s', { stamp: 'Done' })]), { writers: { done: COPIES }, weenies: { '50': { type: 22, name: 'Orb' } } });
    const a = planGuide(pb, 'G').steps[0].actions;
    expect(a.some((x) => x.kind === 'shard' && x.verb === 'goto npc 10')).toBe(true);
    expect(a.some((x) => 'candidates' in x)).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------------------- the readers the executor is handed

describe('stamp readers', () => {
  const inner = guideOf([step('i', { stamp: 'Mark' })], { id: 'Inner' });
  const g = guideOf([
    step('stampy', { stamp: 'Mark' }), step('entry', { enter: 'in' }), step('kills', { kill: 5, need: 1 }), step('talky', { talk: 6 }), step('hand', { handIn: 7, npc: 6 }), step('item', { hasItem: 8 }),
    step('mixed', { allOf: [{ stamp: 'Mark' }, { enter: 'in' }] }), step('wrap', { allSteps: true }, { guide: { id: 'Inner', through: 'i' }, npc: 5 }),
    step('wrapEnter', { enter: 'in' }, { guide: { id: 'Inner', through: 'i' }, npc: 5 }),
  ], { landblockSets: { in: ['0x1'] } });
  const pb = pbOf(g);
  pb.guides.Inner = inner;

  it('stepReadsDetector: true only for a step with an enter, kill, talk, hand-in or item leaf; false for a stamp step, a wrapper step and an unknown id', () => {
    const d = stepReadsDetector(pb);
    expect(['entry', 'kills', 'talky', 'hand', 'item', 'mixed'].map((id) => d('G', id))).toEqual([true, true, true, true, true, true]);
    expect(['stampy', 'wrap', 'wrapEnter', 'nope'].map((id) => d('G', id))).toEqual([false, false, false, false]); // a step that links a guide is never a detector, whatever its own done reads
    expect(d('Nope', 'entry')).toBe(false);
  });

  it('stepStampReader answers null for a wrapper and an unknown id too (why readStamps alone cannot tell them from a detector)', () => {
    const r = stepStampReader(pb);
    expect([r('G', 'wrap'), r('G', 'wrapEnter'), r('G', 'nope'), r('G', 'entry')]).toEqual([null, null, null, null]);
    expect(r('G', 'stampy')).toEqual(['Mark']);
  });

  it('stampReaders hands the executor readsDetector', () => {
    expect(stampReaders(pb, []).readsDetector).toBeTypeOf('function');
  });

  it('gateStampReader reads EVERY candidate of an action: a stamp only the second copy writes is erased in setup too', () => {
    const ws = { done: [writer(10, 'Give', 50), writer(11, 'Give', 50)], extra: [writer(11, 'Use')] };
    const pbc = pbOf(guideOf([step('s', { stamp: 'Done' })]), { writers: ws, weenies: { '50': { type: 22, name: 'Orb' } } });
    const plan = planG(pbc);
    expect(plan.steps[0].actions.some((a) => 'candidates' in a)).toBe(true);
    expect(gateStampReader(pbc, new Map([['G', plan]]))('G')).toEqual(['done', 'extra']);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- whole playbook

/** The stamps a step's condition reads (stamp and stampCount leaves, at any depth). */
function stampsOf(c: Condition, out: Set<string> = new Set()): Set<string> {
  if ('stamp' in c) out.add(c.stamp.toLowerCase());
  else if ('stampCount' in c) out.add(c.stampCount.toLowerCase());
  else if ('allOf' in c) c.allOf.forEach((x) => stampsOf(x, out));
  else if ('anyOf' in c) c.anyOf.forEach((x) => stampsOf(x, out));
  return out;
}
const isPureEnter = (c: Condition): c is { enter: string } => 'enter' in c;

// The exported playbook (`questguides-playbook`, schema 2 with items); DW_FULL_PLAYBOOK points at one, the invariants are skipped without it.
describe.skipIf(!process.env.DW_FULL_PLAYBOOK)('whole playbook: strict plan invariants', () => {
  // Loaded in beforeAll: vitest still runs the body of a skipped describe, and the env var is unset then.
  let pb: Playbook;
  const plans = new Map<string, Plan>();
  beforeAll(() => {
    pb = loadPlaybookFile(process.env.DW_FULL_PLAYBOOK as string);
    for (const id of Object.keys(pb.guides)) plans.set(id, planGuide(pb, id, KIT));
  });
  const verbOf = (a: Action): string => (a.kind === 'shard' ? a.verb : '');

  it('no pure `enter` step whose guide has the set plans as only navto step + travel (it navtos the set)', () => {
    const bad: string[] = [];
    let seen = 0;
    for (const [id, plan] of plans) {
      for (const gs of pb.guides[id].steps) {
        const d = gs.done;
        if (gs.guide !== undefined || !('enter' in d) || !(d.enter in pb.guides[id].landblockSets)) continue;
        seen++;
        const acts = plan.steps.find((s) => s.id === gs.id)!.actions;
        const walksSet = acts.some((a) => verbOf(a) === `navto set ${id} ${d.enter}`);
        const onlyStepWalk = acts.every((a) => a.kind === 'agent' || verbOf(a).startsWith('navto step '));
        if (!walksSet || onlyStepWalk) bad.push(`${id}/${gs.id}`);
      }
    }
    console.log(`whole playbook: ${seen} pure-enter steps with a set, ${new Set([...plans.keys()].filter((id) => pb.guides[id].steps.some((s) => isPureEnter(s.done)))).size} guides with one`);
    expect(seen).toBeGreaterThan(100);
    expect(bad, `${bad.length} pure enter steps do not navto their set: ${bad.slice(0, 8).join(', ')}`).toEqual([]);
  });

  it('no setup `goto step` names a step without a place', () => {
    const bad: string[] = [];
    let setupGotos = 0;
    for (const [id, plan] of plans) {
      for (const a of plan.setup) {
        const m = /^goto step (\S+) (\S+)$/.exec(verbOf(a));
        if (m === null) continue;
        setupGotos++;
        const gs = pb.guides[m[1]].steps.find((s) => s.id === m[2])!;
        if (!stepHasPlace(gs)) bad.push(`${id}: ${m[2]}`);
      }
    }
    console.log(`whole playbook: ${setupGotos} setup goto-step verbs`);
    expect(bad, `${bad.length} setup gotos name a placeless step: ${bad.slice(0, 8).join(', ')}`).toEqual([]);
  });

  it('every placed-writer navto names all the sibling writers (up to the server cap), and the action carries them', () => {
    const bad: string[] = [];
    let steps = 0;
    const guides = new Set<string>();
    for (const [id, plan] of plans) {
      for (const ps of plan.steps) {
        const gs = pb.guides[id].steps.find((s) => s.id === ps.id);
        if (gs === undefined || gs.npc !== undefined || gs.guide !== undefined) continue;
        const stamps = stampsOf(gs.done);
        ps.actions.forEach((a, i) => {
          if (a.kind !== 'agent' || (a.op !== 'give' && a.op !== 'walkUse')) return;
          // the writers of a stamp this step reads that this action's target is one of: the target is the writer the plan chose
          for (const st of stamps) {
            const ws = pb.writers[st] ?? [];
            const me = ws.find((w) => w.wcid === a.target.wcid && (a.op === 'give' ? w.itemWcid === a.item?.wcid : w.itemWcid === null));
            if (me === undefined) continue;
            const nameOf = (wcid: number): string | null | undefined => pb.weenies[String(wcid)]?.name;
            const sibs = [...new Set(ws.filter((w) => w.trigger === me.trigger && w.itemWcid === me.itemWcid && nameOf(w.wcid) != null && nameOf(w.wcid) === nameOf(me.wcid)).map((w) => w.wcid))];
            if (sibs.length < 2) continue;
            steps++;
            guides.add(id);
            const nav = ps.actions.slice(0, i).reverse().map(verbOf).find((v) => v.startsWith('navto npc '));
            const named = nav === undefined ? [] : nav.slice('navto npc '.length).split(',').map(Number);
            const want = sibs.slice(0, MAX_NAVTO_WCIDS);
            // `me` is the chosen writer, so it leads; the rest follow in the exporter's order. Compare as sets: the cap may drop later ones.
            if (!want.every((w) => named.includes(w)) || (a.candidates ?? []).map((c) => c.wcid).sort().join() !== named.slice().sort().join()) bad.push(`${id}/${ps.id} (${st})`);
          }
        });
      }
    }
    console.log(`whole playbook: ${steps} multi-copy writer steps in ${guides.size} guides`);
    expect(steps).toBeGreaterThan(4);
    expect(bad, `${bad.length} placed-writer steps do not name every sibling: ${bad.slice(0, 8).join(', ')}`).toEqual([]);
  });
});
