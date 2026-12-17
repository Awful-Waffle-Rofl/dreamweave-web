/**
 * The data side of lever doors: the playbook's optional `leverDoors` (tools/playtest/playbook.ts: good, absent, malformed), and how a walk's structured stop reaches the strict
 * runner (ac_walk_to's tool data -> session.ts walkAnswer -> AgentPort.walkTo `reason`), plus the door state read (doorOpenIn) the lever step confirms a swing with.
 */
import { describe, expect, it } from 'vitest';
import { parsePlaybook, playbookIssues, validatePlaybook } from '../tools/playtest/playbook.ts';
import { doorOpenIn, stopReasonOf, travelAnswer, walkAnswer } from '../tools/playtest/session.ts';
import { parseTravelText, result, travelOutput } from '../tools/ac-agent/tools.ts';

const base = () => ({ schema: 2, guidesSha: '0123456789abcdef', guides: {}, dropped: [], writers: {}, weenies: {}, carriers: {}, items: {} });
const door = (over: Record<string, unknown> = {}) => ({
  wcid: 12345, reset: 30, skipped: 0,
  openers: [{ guid: 1879048208, wcid: 4001, kind: 'use', cell: 30409996, x: 10.5, y: 3, z: -6, via: [] }, { guid: 1879048224, wcid: 4002, kind: 'walk', cell: 30409996, x: 12.5, y: 8.25, z: -6, via: [1879048210] }],
  ...over,
});
const withLevers = (m: unknown) => ({ ...base(), leverDoors: m });

describe('playbook leverDoors', () => {
  it('a playbook without the field is valid and parses with no leverDoors key (behaves exactly as before)', () => {
    expect(playbookIssues(base())).toEqual([]);
    const pb = validatePlaybook(base());
    expect('leverDoors' in pb).toBe(false);
  });

  it('a good map (a door with a use and a walk opener, a leaf, an all-traps door) validates and is kept as given', () => {
    const m = { '1879048193': door(), '1879048194': { leafOf: 1879048193 }, '1879048195': door({ openers: [], skipped: 2 }) };
    expect(playbookIssues(withLevers(m))).toEqual([]);
    const pb = parsePlaybook(JSON.stringify(withLevers(m)));
    expect(pb.leverDoors).toEqual(m);
  });

  it.each([
    ['not an object', [], /leverDoors: an object keyed by door guid/],
    ['a non-decimal key', { abc: door() }, /leverDoors\.abc: the key must be a decimal guid/],
    ['an entry that is not an object', { '5': 7 }, /leverDoors\.5: an entry must be an object/],
    ['a leaf with no parent guid', { '5': { leafOf: 'x' } }, /leverDoors\.5\.leafOf/],
    ['openers not an array', { '5': door({ openers: {} }) }, /leverDoors\.5\.openers: an array/],
    ['a bad kind', { '5': door({ openers: [{ guid: 1, wcid: 1, kind: 'pull', cell: 1, x: 0, y: 0, z: 0, via: [] }] }) }, /openers\[0\]\.kind: must be "use" or "walk"/],
    ['a missing coordinate', { '5': door({ openers: [{ guid: 1, wcid: 1, kind: 'use', cell: 1, x: 0, y: 0, via: [] }] }) }, /openers\[0\]\.z: a number/],
    ['a non-guid via', { '5': door({ openers: [{ guid: 1, wcid: 1, kind: 'use', cell: 1, x: 0, y: 0, z: 0, via: ['a'] }] }) }, /openers\[0\]\.via/],
    ['a negative reset', { '5': door({ reset: -1 }) }, /leverDoors\.5\.reset/],
    ['no wcid', { '5': door({ wcid: 0 }) }, /leverDoors\.5\.wcid/],
  ])('malformed: %s is rejected with a named path', (_n, m, re) => {
    const issues = playbookIssues(withLevers(m));
    expect(issues.some((i) => re.test(i)), issues.join(' | ')).toBe(true);
    expect(() => validatePlaybook(withLevers(m))).toThrow();
  });
});

describe('how the walk\'s stop reaches the runner', () => {
  const reason = { kind: 'lever-only', doors: [{ guid: 1879048193, name: 'Iron Door' }] };

  it('the tool layer carries AgentApi.walkTo\'s `reason` beside the text as data; a result without one has no data', () => {
    const o = result({ ok: false, message: 'stopped 9.0 m short: ...', reason });
    expect(o.data).toEqual({ reason });
    expect(o.isError).toBe(true);
    expect(result({ ok: true, message: 'arrived' }).data).toBeUndefined();
    expect(result({ ok: true, message: 'looted', taken: [5] }).data).toEqual({ taken: [5] });
    expect(result({ ok: false, message: 'x', reason: 'a string, not a stop' }).data).toBeUndefined();
  });

  it('walkAnswer gives AgentPort.walkTo the reason with its doors; a plain failure has none; ok stays tied to isError', () => {
    expect(walkAnswer({ text: 'no', isError: true, data: { reason } })).toEqual({ ok: false, text: 'no', reason });
    expect(walkAnswer({ text: 'no', isError: true })).toEqual({ ok: false, text: 'no' });
    expect(walkAnswer({ text: 'arrived' })).toEqual({ ok: true, text: 'arrived' });
    const locked = { kind: 'locked-door', doors: [{ guid: 9, name: 'Oak Door' }], missing: 'no key' };
    expect(walkAnswer({ text: 'no', isError: true, data: { reason: locked } }).reason).toEqual(locked);
  });

  it('a failed trip\'s TravelOutcome.blocker rides ac_travel\'s data and becomes AgentPort.travel().blocker; a trip without one has neither', () => {
    const blocker = { kind: 'lever-only' as const, doors: [{ guid: 1879048193, name: 'Iron Door' }] };
    const failed = { result: 'failed' as const, reason: 'stuck' as const, stepsDone: 1, elapsedMs: 2500, lastStep: null, detail: 'no way on at step 2' };
    const withIt = travelOutput({ ...failed, blocker });
    expect(withIt.data).toEqual({ blocker });
    expect(travelAnswer(withIt, parseTravelText(withIt.text))).toEqual({ ok: false, text: withIt.text, reason: 'stuck', elapsedMs: 2500, blocker });
    const without = travelOutput(failed);
    expect(without.data).toBeUndefined();
    expect(travelAnswer(without, parseTravelText(without.text)).blocker).toBeUndefined();
    const arrived = travelOutput({ result: 'arrived', reason: null, stepsDone: 3, elapsedMs: 1000, lastStep: null, detail: 'arrived' });
    expect(travelAnswer(arrived, parseTravelText(arrived.text))).toMatchObject({ ok: true, reason: null });
  });

  it('stopReasonOf rejects a shape that is not a stop and fills a missing door name', () => {
    expect(stopReasonOf({ reason: { kind: 'x', doors: [] } })).toBeUndefined();
    expect(stopReasonOf({ reason: { kind: 'lever-only' } })).toBeUndefined();
    expect(stopReasonOf({ reason: { kind: 'lever-only', doors: [{ guid: 4 }] } })).toEqual({ kind: 'lever-only', doors: [{ guid: 4, name: '' }] });
    expect(stopReasonOf({ blocker: reason }, 'blocker')).toEqual(reason);
  });

  it('doorOpenIn reads a door\'s state out of an observe answer: open, shut, or null when it is not listed', () => {
    const obs = { nearby: [{ guid: 1, open: true }, { guid: 2, open: false }, { guid: 3 }] };
    expect(doorOpenIn(obs, 1)).toBe(true);
    expect(doorOpenIn(obs, 2)).toBe(false);
    expect(doorOpenIn(obs, 3)).toBeNull();
    expect(doorOpenIn(obs, 99)).toBeNull();
    expect(doorOpenIn(null, 1)).toBeNull();
  });
});
