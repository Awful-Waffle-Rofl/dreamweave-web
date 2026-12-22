/**
 * DreamWeave Nav-to route follower, decision half (dreamweave/nav/navFollow.ts). The route data is the contract's golden
 * snapshot, parsed through parseNavRoute (a server-shaped route: [Recall, Portal, Walk], indicator 2, current 1, realm 1);
 * the Talk and Gem steps, which the golden has none of, are the golden's own Portal step with the kind and label the server's
 * NavStepText gives them (Docs/WebClient/nav-route-v1.md "Label").
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NavClearReason, NavStepFlag, NavStepKind, parseNavRoute, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { NavStore } from './_harness/navMessageStore.js';
import { type NavState } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import {
  ELEVATED_GOAL_M, CONFIRM_JUMP_MS, MAX_TRIES, TRAVEL_FAIL_REASONS, decideFollow, parseGem, parseRecall, portalName, stepKey, stepPoint,
  type FollowAction, type FollowLast, type FollowMe,
} from '../packages/renderer/src/dreamweave/nav/navFollow.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): string => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return m[2]!;
  }
  throw new Error(`golden line ${name} missing`);
};
const parsed = parseNavRoute(fromHex(goldenLine('snapshot')));
if (!parsed.ok) throw new Error('golden snapshot does not parse');
const GOLDEN: NavRouteMsg = parsed.msg;
const [RECALL, PORTAL, WALK] = GOLDEN.steps as [NavStep, NavStep, NavStep];

const routeState = (steps: NavStep[], current: number, indicator = 2): NavState => {
  const s = new NavStore();
  s.apply({ ...GOLDEN, indicator, steps, current });
  return s.state;
};
const goldenAt = (current: number): NavState => routeState(GOLDEN.steps, current);
const ME: FollowMe = { x: 60, y: 7 * 192 - 80, z: 0, realm: 1 };
const decide = (state: NavState, over: Partial<{ indicator: number | null; me: FollowMe | null; last: FollowLast | null; groundAt: (x: number, y: number) => number | null }> = {}): FollowAction =>
  decideFollow({ state, indicator: 2, me: ME, last: null, ...over });
const last = (over: Partial<FollowLast>): FollowLast => ({ step: 1, action: 'usePortal', result: 'ok', tries: 1, waitedMs: 0, ...over });
const clearedState = (reason: number, indicator = 2): NavState => {
  const s = new NavStore();
  s.apply({ kind: 'snapshot', indicator, serverNowUnix: 0, current: 0, reason: 0, requestId: 0, steps: GOLDEN.steps });
  s.apply({ kind: 'cleared', indicator, serverNowUnix: 0, current: 0, reason, requestId: 0, steps: [] });
  return s.state;
};
const failedReason = (a: FollowAction): string => (a.kind === 'failed' ? a.reason : `(${a.kind})`);

describe('nav follow: each step kind of the golden route', () => {
  it('Recall (a typed command): the command word, where it lands', () => {
    const a = decide(goldenAt(0));
    expect(a).toMatchObject({ kind: 'recall', step: 0, command: '/dn', spell: null, label: 'Recall: /dn Drift Network' });
    expect(a.kind === 'recall' && a.to).toEqual({ cell: 0x00070145, x: 70, y: -85, z: 0 });
  });

  it('Portal: its name, the place it stands (global metres) and where it lands', () => {
    const a = decide(goldenAt(1));
    expect(a).toMatchObject({ kind: 'usePortal', step: 1, name: 'Portal to Holtburg', locked: false, indoor: true });
    // cell 0x00070145 is landblock (0x00, 0x07): y is 7 * 192 + (-80)
    expect(a.kind === 'usePortal' && a.point).toEqual({ x: 60, y: 7 * 192 - 80, z: 0 });
    expect(a.kind === 'usePortal' && a.to).toEqual({ cell: 0xa9b4001c, x: 96, y: 48, z: 12 });
    expect(a.kind === 'usePortal' && a.distanceM).toBeCloseTo(0, 5);
  });

  it('Walk (the final step): the target point, aimed within WALK_WITHIN_M', () => {
    const a = decide(goldenAt(2));
    expect(a).toMatchObject({ kind: 'walk', step: 2, within: 3, indoor: false, label: 'Walk to Pin 2' });
    expect(a.kind === 'walk' && a.point).toEqual({ x: 0xa9 * 192 + 100.5, y: 0xb4 * 192 + 50.25, z: 12 });
    expect(a.kind === 'walk' && a.within).toBe(3);
  });

  it('Talk: the NPC name, from the label the server builds', () => {
    const talk: NavStep = { ...PORTAL, kind: NavStepKind.Talk, label: 'Talk to Marae Lassel' };
    expect(decide(routeState([talk, WALK], 0))).toMatchObject({ kind: 'talk', step: 0, name: 'Marae Lassel', indoor: true });
  });

  it('Gem: the item name; a Recall spell: the spell name', () => {
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    expect(decide(routeState([gem, WALK], 0))).toMatchObject({ kind: 'useGem', item: 'Stamped Mines Gem' });
    const spell: NavStep = { ...RECALL, label: 'Recall: Lifestone Recall' };
    expect(decide(routeState([spell, WALK], 0))).toMatchObject({ kind: 'recall', command: null, spell: 'Lifestone Recall' });
  });

  it('a quest-gated portal is flagged and its name loses the suffix', () => {
    const gated: NavStep = { ...PORTAL, flags: NavStepFlag.Locked | NavStepFlag.Indoor, label: 'Take Gate (quest-gated)' };
    expect(decide(routeState([gated], 0))).toMatchObject({ kind: 'usePortal', name: 'Gate', locked: true });
    expect(portalName('Take Gate (quest-gated)')).toBe('Gate');
  });

  it('the label parsers read the contract vectors', () => {
    expect(parseRecall('Recall: /mp Marketplace')).toEqual({ command: '/mp', spell: null });
    expect(parseRecall('Recall: Facility Hub Recall')).toEqual({ command: null, spell: 'Facility Hub Recall' });
    expect(parseRecall('Walk to Pin 2')).toBeNull();
    expect(parseGem('Use Stamped Mines Gem')).toBe('Stamped Mines Gem');
    expect(parseGem('Take X')).toBeNull();
  });
});

describe('nav follow: route lifecycle', () => {
  it('no route yet or a plan in flight: wait', () => {
    expect(decide({ kind: 'none' })).toEqual({ kind: 'wait', why: 'pending' });
    expect(decide({ kind: 'pending', indicator: 2 })).toEqual({ kind: 'wait', why: 'pending' });
  });

  it('every Cleared reason maps to its outcome', () => {
    const cases: Array<[number, string]> = [
      [NavClearReason.Stopped, 'stopped'], [NavClearReason.TargetGone, 'targetgone'], [NavClearReason.NoRoute, 'noroute'],
      [NavClearReason.OtherRealm, 'otherrealm'], [NavClearReason.NotHere, 'nothere'], [NavClearReason.GraphFailed, 'noroute'],
      [NavClearReason.Disabled, 'disabled'], [NavClearReason.None, 'noroute'],
    ];
    for (const [reason, want] of cases) expect(failedReason(decide(clearedState(reason)))).toBe(want);
    expect(decide(clearedState(NavClearReason.Arrived))).toEqual({ kind: 'done' });
  });

  it('Disabled ends the trip', () => {
    expect(failedReason(decide({ kind: 'disabled' }))).toBe('disabled');
  });

  it('another indicator\'s route or end is foreign, not this trip\'s', () => {
    expect(decide(goldenAt(1), { indicator: 3 })).toEqual({ kind: 'wait', why: 'foreign' });
    expect(decide(clearedState(NavClearReason.Arrived, 4), { indicator: 3 })).toEqual({ kind: 'wait', why: 'foreign' });
    expect(decide(goldenAt(1), { indicator: null })).toMatchObject({ kind: 'usePortal' });
  });

  it('the server advancing the step changes the answer; re-sending the same step does not', () => {
    const at1 = goldenAt(1);
    expect(decide(at1)).toEqual(decide(goldenAt(1)));
    expect(stepKey(at1)).toBe(stepKey(goldenAt(1)));
    expect(stepKey(at1)).not.toBe(stepKey(goldenAt(2)));
    expect(decide(goldenAt(2)).kind).toBe('walk');
    expect(stepKey({ kind: 'pending', indicator: 2 })).toBeNull();
  });

  it('stepPoint reads landblock-local metres into the agent frame', () => {
    expect(stepPoint(WALK)).toEqual({ x: 0xa9 * 192 + 100.5, y: 0xb4 * 192 + 50.25, z: 12 });
  });
});

describe('nav follow: failures the follower reports itself', () => {
  it('a step of a kind this client does not know', () => {
    const odd = { ...WALK, kind: 9 as unknown as NavStepKind };
    expect(failedReason(decide(routeState([odd], 0)))).toBe('unknown-step');
  });

  it('a recall or gem label it cannot read', () => {
    expect(failedReason(decide(routeState([{ ...RECALL, label: 'Cast something' }], 0)))).toBe('unknown-step');
    expect(failedReason(decide(routeState([{ ...RECALL, kind: NavStepKind.Gem, label: 'Cast something' }], 0)))).toBe('unknown-step');
  });

  it('the step\'s realm is not judged here: the client does not know its own (the trip watch reads the pin\'s flag)', () => {
    expect(decide(goldenAt(1), { me: { ...ME, realm: 7 } }).kind).toBe('usePortal');
  });

  it('the reasons are a closed set that includes every one the follower can return', () => {
    expect(new Set(TRAVEL_FAIL_REASONS).size).toBe(TRAVEL_FAIL_REASONS.length);
    for (const r of ['noroute', 'otherrealm', 'stuck', 'elevated-goal', 'timeout', 'portal', 'missing-item', 'unknown-step', 'cancelled']) expect(TRAVEL_FAIL_REASONS).toContain(r);
  });
});

describe('nav follow: after an action was tried', () => {
  it('a jump that reported ok waits for the server, then tries again once, then fails with its kind\'s reason', () => {
    const s = goldenAt(1);
    expect(decide(s, { last: last({ waitedMs: 100 }) })).toEqual({ kind: 'wait', why: 'confirm-jump' });
    expect(decide(s, { last: last({ waitedMs: CONFIRM_JUMP_MS }) }).kind).toBe('usePortal');
    expect(failedReason(decide(s, { last: last({ waitedMs: CONFIRM_JUMP_MS, tries: MAX_TRIES }) }))).toBe('portal');
  });

  it('the final walk that reported ok on the target\'s floor is done, at once', () => {
    const s = goldenAt(2);
    const w: FollowLast = { step: 2, action: 'walk', result: 'ok', tries: 1, waitedMs: 0 };
    const at = stepPoint(WALK);
    expect(decide(s, { last: w, me: { ...ME, z: at.z } })).toEqual({ kind: 'done' });
    expect(decide(s, { last: w, me: { ...ME, z: at.z - ELEVATED_GOAL_M + 0.1 } })).toEqual({ kind: 'done' });
  });

  it('ok a floor below is not done: walked once more carrying the height, then elevated-goal', () => {
    const s = goldenAt(2);
    const at = stepPoint(WALK);
    const w = (tries: number): FollowLast => ({ step: 2, action: 'walk', result: 'ok', tries, waitedMs: 0 });
    const me = { ...ME, z: at.z - 9 };
    expect(decide(s, { last: w(1), me })).toMatchObject({ kind: 'walk', elevated: true });
    expect(failedReason(decide(s, { last: w(MAX_TRIES), me }))).toBe('elevated-goal');
  });

  it('the floor is the trip\'s own target\'s when it has one', () => {
    const s = goldenAt(2);
    const w: FollowLast = { step: 2, action: 'walk', result: 'ok', tries: 1, waitedMs: 0 };
    const at = stepPoint(WALK);
    const up = { state: s, indicator: null, me: { ...ME, z: at.z + 20 }, last: w };
    expect(decideFollow({ ...up, target: { cell: WALK.cell, x: WALK.x, y: WALK.y, z: at.z + 20 } })).toEqual({ kind: 'done' });
    expect(decideFollow(up).kind).toBe('walk');
  });

  it('the watch\'s own give-ups end the trip, each saying which', () => {
    const says = (reason: number): string => {
      const a = decide({ kind: 'cleared', indicator: 2, reason });
      return a.kind === 'failed' && a.reason === 'noroute' ? a.detail.split(':')[0]! : a.kind;
    };
    expect([NavClearReason.NoRoute, NavClearReason.NotReady, NavClearReason.TooSoon, 200, 201].map(says))
      .toEqual(['no route', 'not ready', 'not ready', 'route lost', 'no answer']);
  });

  it('a refused or stuck attempt is retried once, then ends the trip', () => {
    const s = goldenAt(1);
    expect(decide(s, { last: last({ result: 'refused' }) }).kind).toBe('usePortal');
    expect(failedReason(decide(s, { last: last({ result: 'refused', tries: 2 }) }))).toBe('portal');
    const w = goldenAt(2);
    expect(failedReason(decide(w, { last: last({ step: 2, action: 'walk', result: 'stuck', tries: 2 }) }))).toBe('stuck');
    expect(failedReason(decide(w, { last: last({ step: 2, action: 'walk', result: 'timeout', tries: 2 }) }))).toBe('timeout');
  });

  it('a walk whose goal is at a height it found no way to ends at once as elevated-goal, with no second walk and not as stuck', () => {
    const s = goldenAt(2);
    expect(failedReason(decide(s, { last: last({ step: 2, action: 'walk', result: 'elevated' }) }))).toBe('elevated-goal');
    expect(failedReason(decide(s, { last: last({ step: 2, action: 'walk', result: 'stuck', tries: 2 }) }))).toBe('stuck');
  });

  it('attacked ends a walk at once (a player decides what to do)', () => {
    expect(failedReason(decide(goldenAt(2), { last: last({ step: 2, action: 'walk', result: 'attacked' }) }))).toBe('attacked');
  });

  it('a gem not carried or a recall not known ends the trip at once; a portal not in view yet is looked for again', () => {
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    expect(failedReason(decide(routeState([gem, WALK], 0), { last: last({ step: 0, action: 'useGem', result: 'missing' }) }))).toBe('missing-item');
    expect(failedReason(decide(goldenAt(0), { last: last({ step: 0, action: 'recall', result: 'missing' }) }))).toBe('missing-item');
    expect(decide(goldenAt(1), { last: last({ result: 'missing' }) }).kind).toBe('usePortal');
    expect(failedReason(decide(goldenAt(1), { last: last({ result: 'missing', tries: 2 }) }))).toBe('portal');
  });

  it('a quest-gated portal that was not found or did not take is not tried a second time', () => {
    const gated: NavStep = { ...PORTAL, flags: NavStepFlag.Locked | NavStepFlag.Indoor, label: 'Take Gate (quest-gated)' };
    const s = routeState([gated, WALK], 0);
    const l = (result: FollowLast['result']): FollowLast => last({ step: 0, result });
    expect(failedReason(decide(s, { last: l('refused') }))).toBe('portal');
    expect(failedReason(decide(s, { last: l('missing') }))).toBe('portal');
    // an ungated one still gets its second try, and a gated one that went through still waits for the server
    expect(decide(routeState([PORTAL, WALK], 0), { last: l('refused') }).kind).toBe('usePortal');
    expect(decide(s, { last: l('ok') })).toEqual({ kind: 'wait', why: 'confirm-jump' });
  });

  it('a record for another step or another kind of action is ignored', () => {
    expect(decide(goldenAt(1), { last: last({ step: 0, result: 'refused', tries: 2 }) }).kind).toBe('usePortal');
    expect(decide(goldenAt(1), { last: last({ action: 'talk', result: 'refused', tries: 2 }) }).kind).toBe('usePortal');
  });
});

describe('nav follow: a step at a height of its own carries it (elevated)', () => {
  // The golden Walk step is on the ground by its own number (z 12); the terrain under it is given.
  const at = stepPoint(WALK);
  it('a walk to a step far above the terrain under it carries z; the same step at ground height does not', () => {
    const roof = decide(goldenAt(2), { groundAt: () => at.z - 15 });
    expect(roof).toMatchObject({ kind: 'walk', elevated: true, point: { z: at.z } });
    const ground = decide(goldenAt(2), { groundAt: () => at.z });
    expect(ground).toMatchObject({ kind: 'walk', elevated: false });
  });

  it('asks the terrain under the STEP\'s own x,y (global metres), and a step ELEVATED_GOAL_M off counts, one just under does not', () => {
    const asked: Array<[number, number]> = [];
    decide(goldenAt(2), { groundAt: (x, y) => { asked.push([x, y]); return at.z; } });
    expect(asked).toEqual([[at.x, at.y]]);
    expect(decide(goldenAt(2), { groundAt: () => at.z - ELEVATED_GOAL_M })).toMatchObject({ elevated: true });
    expect(decide(goldenAt(2), { groundAt: () => at.z - ELEVATED_GOAL_M + 0.01 })).toMatchObject({ elevated: false });
  });

  it('an indoor step (a room above or under the ground) is never elevated, however far the terrain is from its height', () => {
    const upstairs: NavStep = { ...WALK, flags: WALK.flags | NavStepFlag.Indoor };
    expect(decide(routeState([upstairs], 0), { groundAt: () => at.z - 15 })).toMatchObject({ kind: 'walk', indoor: true, elevated: false });
    const room: NavStep = { ...WALK, cell: (WALK.cell & 0xffff0000) | 0x0105 };
    expect(decide(routeState([room], 0), { groundAt: () => at.z + 15 })).toMatchObject({ kind: 'walk', indoor: true, elevated: false });
  });

  it('a host that cannot say (no terrain, or null under the point) says nothing is elevated', () => {
    expect(decide(goldenAt(2))).toMatchObject({ kind: 'walk', elevated: false });
    expect(decide(goldenAt(2), { groundAt: () => null })).toMatchObject({ kind: 'walk', elevated: false });
  });
});

describe('a final walk ended by an attack', () => {
  it('is never arrival, in use range or not', () => {
    const last: FollowLast = { step: 2, action: 'walk', result: 'attacked', tries: 1, waitedMs: 0 };
    const a = decideFollow({ state: goldenAt(2), indicator: null, me: ME, last, inUseRange: () => true });
    expect(a).toMatchObject({ kind: 'failed', reason: 'attacked' });
  });
});

