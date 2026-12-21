/**
 * DreamWeave quest Directions: the leg -> sub-step model (2a, 2b, 2c), the local toggle and its resets, the gold quest pin's target while
 * Directions are on, and the rule that the gray Nav-to marker (world beam, radar ring, map dots) is never fed a QUEST route (indicator 0)
 * while player-pin routes (1-5) still feed it. The route is the contract's golden snapshot parsed through parseNavRoute (a server-shaped
 * [Recall, Portal, Walk] route), re-labelled as the quest's indicator. The DOM side is in verify-dreamweave-quests-pins-nav.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { landblockX, landblockY } from '@ac/shared';
import { NavStore, type NavState } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import { NavClearReason, NavStepFlag, parseNavRoute, type NavRouteMsg } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { NavWaypointOverlay } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { QUEST_NAV_INDICATOR, grayWaypoint, nextWaypoint } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { navMapPins } from '../packages/renderer/src/dreamweave/nav/navMapPins.js';
import { START_WAIT_MS } from '../packages/renderer/src/dreamweave/nav/navFeed.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { appendNavRadarDot } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { buildStepsView, NAV_PENDING_TEXT } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { QuestPinWatch, currentStepIndexOfState } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import { QuestDirections, buildLegBox, isQuestRoute, legLetter } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { DIRECTIONS_ICON_SHAPES, directionsLabel } from '../packages/renderer/src/dreamweave/quests/directionsIcon.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): string => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return m[2]!;
  }
  throw new Error(`golden line ${name} missing`);
};
const parsed = parseNavRoute(fromHex(goldenLine('snapshot')));
if (!parsed.ok || parsed.msg.kind !== 'snapshot') throw new Error('golden snapshot does not parse');
const GOLDEN: NavRouteMsg = parsed.msg;
const GOLD_OUT = 0xa9b4001c;
const DUNGEON_LB = 0x0007ffff;

/** The golden route as a route held for `indicator` with `current` as the current leg. */
const route = (indicator: number, current: number): NavState => {
  const s = new NavStore();
  s.apply({ ...GOLDEN, indicator, current });
  return s.state;
};
const NONE: NavState = { kind: 'none' };

// ---- quest tracker fixtures
const quest = (over: Partial<TrackerQuest> = {}): TrackerQuest => ({
  hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
  currentStep: 0, availableAtUnix: 0, questId: 'Mite_Maze', title: 'Mite Maze', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
  reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
});
const step = (over: Partial<TrackerStep> = {}): TrackerStep => ({
  state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing', ...over,
});
const BASE: TrackerPin = { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 1, label: 'Greeter', place: '' };
const tstate = (q: Partial<TrackerQuest>, steps: TrackerStep[], pin: TrackerPin | null = BASE): TrackerState =>
  ({ quest: quest(q), steps, pin, serverNowUnix: 1000, skewSec: 0 });

// ---- harness for QuestDirections: a mutable nav state and a clock
function rig(initial: NavState = NONE) {
  let nav: NavState = initial;
  let now = 0;
  let startOk = true;
  const calls: string[] = [];
  let trip = false;
  const d = new QuestDirections({ nav: () => nav, start: () => { calls.push('start'); return startOk; }, stop: () => { calls.push('stop'); }, now: () => now, tripRunning: () => trip });
  return { d, calls, setTrip: (v: boolean) => { trip = v; }, setNav: (n: NavState) => { nav = n; }, tick: (ms: number) => { now += ms; }, failStarts: () => { startOk = false; } };
}

describe('legLetter', () => {
  it('a, b, c ... z, then aa, ab; never negative', () => {
    expect([0, 1, 2, 25, 26, 27, 51, 52].map(legLetter)).toEqual(['a', 'b', 'c', 'z', 'aa', 'ab', 'az', 'ba']);
    expect(legLetter(-3)).toBe('a');
  });
});

describe('buildLegBox: the leg -> sub-step model', () => {
  it('a quest route gives one row per leg labelled <step><letter>, with done / current / ahead from the nav store', () => {
    const v = buildLegBox('2', route(0, 1));
    if (!v || v.kind !== 'route') throw new Error('expected a route box');
    expect(v.rows.map((r) => r.label)).toEqual(['2a', '2b', '2c']);
    expect(v.rows.map((r) => r.state)).toEqual(['done', 'current', 'ahead']);
    expect(v.rows.map((r) => r.text)).toEqual(['Recall: /dn Drift Network', 'Take Portal to Holtburg', 'Walk to Pin 2']);
    expect(v.rows.map((r) => r.distance)).toEqual(['', '10 m', '5 m']);
    expect(v.rows[1]!.title).toBe('Portal: 2/3 Take Portal to Holtburg (10 m)');
    expect(v.rows[0]!.title).toBe('Recall: 1/3 Recall: /dn Drift Network');
    expect(v.rows.map((r) => r.locked)).toEqual(GOLDEN.steps.map((st) => (st.flags & NavStepFlag.Locked) !== 0));
  });
  it('advancing the store advances the current leg; finished legs are done', () => {
    const states = [0, 1, 2].map((c) => buildLegBox('1', route(0, c))).map((v) => (v !== null && v.kind === 'route' ? v.rows.map((r) => r.state) : []));
    expect(states).toEqual([['current', 'ahead', 'ahead'], ['done', 'current', 'ahead'], ['done', 'done', 'current']]);
  });
  it('the step number is the quest step it sits under', () => {
    const v = buildLegBox('11', route(0, 0));
    expect(v !== null && v.kind === 'route' && v.rows[0]!.label).toBe('11a');
  });
  it('pending shows the planning line; a refusal shows its note; Stopped, none and disabled show nothing', () => {
    expect(buildLegBox('1', { kind: 'pending', indicator: 0 })).toEqual({ kind: 'pending', text: NAV_PENDING_TEXT });
    expect(buildLegBox('1', { kind: 'cleared', indicator: 0, reason: NavClearReason.NoRoute })).toEqual({ kind: 'note', text: 'No known route by portal.' });
    expect(buildLegBox('1', { kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped })).toBeNull();
    expect(buildLegBox('1', NONE)).toBeNull();
    expect(buildLegBox('1', { kind: 'disabled' })).toBeNull();
  });
  it('a PLAYER pin route (indicator 1-5) never builds sub-steps for a quest step', () => {
    for (const i of [1, 2, 5]) expect(buildLegBox('1', route(i, 1))).toBeNull();
    expect(buildLegBox('1', { kind: 'pending', indicator: 3 })).toBeNull();
  });
});

describe('isQuestRoute', () => {
  it('true only for a pending or active route of indicator 0', () => {
    expect(isQuestRoute(route(0, 0))).toBe(true);
    expect(isQuestRoute({ kind: 'pending', indicator: 0 })).toBe(true);
    expect(isQuestRoute(route(2, 0))).toBe(false);
    expect(isQuestRoute({ kind: 'cleared', indicator: 0, reason: 0 })).toBe(false);
    expect(isQuestRoute(NONE)).toBe(false);
  });
});

describe('currentStepIndexOfState matches the step the panel calls current', () => {
  const cases: Array<[string, TrackerState]> = [
    ['a step the server marked current', tstate({}, [step({ state: 'done' }), step({ state: 'current' }), step()])],
    ['the quest block index when the server marks none', tstate({ currentStep: 2 }, [step({ state: 'done' }), step({ state: 'done' }), step(), step()])],
    ['the first todo when neither names one', tstate({ currentStep: 9 }, [step({ state: 'done' }), step(), step()])],
    ['a completed quest', tstate({ complete: true }, [step({ state: 'done' }), step({ state: 'done' })])],
    ['all steps done, not complete', tstate({ currentStep: 9 }, [step({ state: 'done' }), step({ state: 'done' })])],
    ['a hidden step before the current one', tstate({}, [step({ state: 'hidden' }), step({ state: 'current' })])],
  ];
  for (const [name, st] of cases) {
    it(name, () => {
      const want = buildStepsView(buildTrackerView(st, false, 0), false).currentIndex;
      expect(currentStepIndexOfState(st)).toBe(want);
    });
  }
  it('no tracker or no quest is -1', () => {
    expect(currentStepIndexOfState(null)).toBe(-1);
    expect(currentStepIndexOfState(tstate({ hasQuest: false }, []))).toBe(-1);
  });
});

describe('QuestDirections: toggle and resets', () => {
  it('toggle on asks the nav for the quest route; toggle off stops a live quest route and clears', () => {
    const { d, calls, setNav } = rig();
    expect(d.active).toBe(false);
    d.toggle('Q', 1);
    expect(calls).toEqual(['start']);
    expect(d.active).toBe(true);
    expect(d.step).toEqual({ questId: 'Q', stepIndex: 1, subIndex: -1 });
    setNav(route(0, 0));
    d.sync('Q', 1);
    d.toggle('Q', 1);
    expect(calls).toEqual(['start', 'stop']);
    expect(d.active).toBe(false);
  });
  it('toggle off after the route has ended on its own sends no Stop (nothing is running)', () => {
    const { d, calls, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 0));
    d.sync('Q', 1);
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Arrived });
    d.toggle('Q', 1); // still active here: no sync has seen the clear yet
    expect(calls).toEqual(['start']);
  });
  it('the version bumps on every change so the panel redraws', () => {
    const { d } = rig();
    const v0 = d.version;
    d.toggle('Q', 0);
    expect(d.version).toBeGreaterThan(v0);
    const v1 = d.version;
    d.cancel(false);
    expect(d.version).toBeGreaterThan(v1);
    const v2 = d.version;
    d.cancel(false); // nothing to cancel
    expect(d.version).toBe(v2);
  });
  it('the step completing (the current step moves on) ends it and stops the route', () => {
    const { d, calls, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    d.sync('Q', 1);
    d.sync('Q', 2);
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start', 'stop']);
  });
  it('another tracked quest ends it too; no tracked quest (-1) too', () => {
    const a = rig();
    a.d.toggle('Q', 1); a.setNav(route(0, 0)); a.d.sync('Q', 1);
    a.d.sync('Other', 1);
    expect(a.d.active).toBe(false);
    const b = rig();
    b.d.toggle('Q', 1); b.setNav(route(0, 0)); b.d.sync('Q', 1);
    b.d.sync('', -1);
    expect(b.d.active).toBe(false);
    expect(b.calls).toEqual(['start', 'stop']);
  });
  it('arrival (the route clears after it was live) ends it without a Stop', () => {
    const { d, calls, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 2));
    d.sync('Q', 1);
    expect(d.active).toBe(true);
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Arrived });
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start']);
  });
  it('another indicator taking over the nav ends it without a Stop (that route is not ours to stop)', () => {
    const { d, calls, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 0));
    d.sync('Q', 1);
    setNav(route(3, 0));
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start']);
    const e = rig();
    e.d.toggle('Q', 1);
    e.setNav({ kind: 'pending', indicator: 4 }); // a player pin's plan in flight before ours was answered
    e.d.sync('Q', 1);
    expect(e.d.active).toBe(false);
  });
  it('the feature going off ends it', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav({ kind: 'disabled' });
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
  it('waits for the answer, then gives up after START_WAIT_MS', () => {
    const { d, tick } = rig();
    d.toggle('Q', 1);
    tick(START_WAIT_MS - 1);
    d.sync('Q', 1);
    expect(d.active).toBe(true);
    tick(1);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
  it('a refusal that arrives (a fresh Cleared) ends it at once; a Cleared that was already held when asked does not', () => {
    const old: NavState = { kind: 'cleared', indicator: 0, reason: NavClearReason.NoRoute };
    const a = rig();
    a.setNav(old);
    a.d.toggle('Q', 1);
    a.d.sync('Q', 1);
    expect(a.d.active).toBe(true); // that note is from before this click
    const b = rig();
    b.setNav(old);
    b.d.toggle('Q', 1);
    b.setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.NoRoute }); // a new object: the answer
    b.d.sync('Q', 1);
    expect(b.d.active).toBe(false);
  });
  it('pending counts as the quest route being in flight', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav({ kind: 'pending', indicator: 0 });
    d.sync('Q', 1);
    expect(d.active).toBe(true);
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    d.sync('Q', 1);
    expect(d.active).toBe(false); // seen live, then gone
  });
});

describe('QuestDirections: a route held when Directions are asked for', () => {
  it('a player-pin route still held (the server has not answered yet) does not cancel the request; the quest route then arrives and is followed', () => {
    const held = route(2, 1);
    const { d, calls, setNav } = rig(held);
    d.toggle('Q', 1);
    d.sync('Q', 1); // the first frame: the OLD route is still what the store holds
    expect(d.active).toBe(true);
    expect(calls).toEqual(['start']);
    setNav({ kind: 'pending', indicator: 0 });
    d.sync('Q', 1);
    expect(d.active).toBe(true);
    setNav(route(0, 2));
    expect(d.pinFor(BASE, 'Q', 1)!.label).toBe('Walk to Pin 2');
    expect(d.active).toBe(true);
  });
  it('a DIFFERENT player route arriving after the request (another indicator took over) still ends it', () => {
    const { d, setNav } = rig(route(2, 1));
    d.toggle('Q', 1);
    d.sync('Q', 1);
    setNav(route(3, 0)); // a new object
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
  it('a held player route that never gets an answer is given up on after START_WAIT_MS', () => {
    const { d, tick } = rig(route(2, 1));
    d.toggle('Q', 1);
    tick(START_WAIT_MS);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
});

describe('QuestDirections: no ownerless quest route', () => {
  it('toggling off before the server answered sends Stop, so the Pending that follows does not run unowned', () => {
    const { d, calls } = rig();
    d.toggle('Q', 1);
    d.toggle('Q', 1); // still no Pending
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start', 'stop']);
  });
  it('a step change while the Start is unanswered also sends Stop', () => {
    const { d, calls } = rig();
    d.toggle('Q', 1);
    d.sync('Q', 2);
    expect(calls).toEqual(['start', 'stop']);
  });
  it('a late route after the wait ran out is adopted (the gold pin follows it), and sends no Stop', () => {
    const { d, calls, setNav, tick } = rig();
    d.toggle('Q', 1);
    tick(START_WAIT_MS);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    setNav(route(0, 2));
    expect(d.pinFor(BASE, 'Q', 1)!.label).toBe('Walk to Pin 2');
    expect(d.active).toBe(true);
    expect(d.step).toEqual({ questId: 'Q', stepIndex: 1, subIndex: -1 });
    expect(calls).toEqual(['start']);
  });
  it('a quest route nobody asked for here (a typed /navto quest) is adopted for the tracked step; with no tracked step it is not', () => {
    const a = rig(route(0, 1));
    a.d.sync('', -1);
    expect(a.d.active).toBe(false);
    a.d.sync('Q', 1);
    expect(a.d.active).toBe(true);
    // Stepping on then stops it like any request.
    a.d.sync('Q', 2);
    expect(a.d.active).toBe(false);
    expect(a.calls).toEqual(['stop']);
  });
  it('a PLAYER route is never adopted', () => {
    const { d } = rig(route(2, 1));
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
  it('after our own Stop the old route (held until its Cleared arrives) is not adopted again; a later new route is', () => {
    const { d, setNav, tick, calls } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    d.sync('Q', 1);
    d.toggle('Q', 1); // off: Stop goes out, the store still holds the route
    expect(calls).toEqual(['start', 'stop']);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    d.sync('Q', 1);
    tick(5000);
    setNav(route(0, 0));
    d.sync('Q', 1);
    expect(d.active).toBe(true);
  });
  it('A: a Cleared that takes longer than the blackout does not re-adopt the route the player just stopped', () => {
    const { d, setNav, tick } = rig();
    d.toggle('Q', 1);
    const held = route(0, 1);
    setNav(held);
    d.sync('Q', 1);
    d.toggle('Q', 1); // off
    tick(2500); // past the 2 s blackout, the route is still held
    d.sync('Q', 1);
    expect(d.pinFor(BASE, 'Q', 1)).toBe(BASE);
    expect(d.active).toBe(false);
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    d.sync('Q', 1);
    expect(d.active).toBe(false);
  });
  it('B: a dropped Stop leaves the route held, and one click still turns Directions off for good (no extra Start, no re-adoption)', () => {
    const { d, calls, setNav, tick } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    d.sync('Q', 1);
    d.toggle('Q', 1);
    for (let i = 0; i < 20; i++) { tick(500); d.sync('Q', 1); } // 10 s, the route never clears
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start', 'stop']);
  });
  it('B/A positive: a NEW route object after the Stop (a typed /navto quest, not the old one) is adopted once the blackout is over', () => {
    const { d, setNav, tick } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    d.sync('Q', 1);
    d.toggle('Q', 1);
    tick(3000);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    setNav(route(0, 0)); // a different object
    d.sync('Q', 1);
    expect(d.active).toBe(true);
  });
  it('the ignored object is forgotten once the store holds no quest route, so a later route is adopted even within the same object lifetime rules', () => {
    const { d, setNav, tick } = rig();
    d.toggle('Q', 1);
    const held = route(0, 1);
    setNav(held);
    d.sync('Q', 1);
    d.toggle('Q', 1);
    setNav(NONE);
    d.sync('Q', 1);
    tick(3000);
    setNav(held); // the very same object reappearing is a test artefact; after NONE it is no longer ignored
    d.sync('Q', 1);
    expect(d.active).toBe(true);
  });
  it('C: a quest or step change while an unowned quest route is held does not adopt that route for the new step, however long it stays', () => {
    const a = rig(route(0, 1));
    a.d.sync('Q', 1); // adopted for step 1
    expect(a.d.active).toBe(true);
    a.d.sync('Q', 2); // the step moves on: Stop goes out, the old route stays held
    expect(a.calls).toEqual(['stop']);
    a.tick(3000);
    a.d.sync('Q', 2);
    expect(a.d.active).toBe(false);
  });
  it('C: a route held UNOWNED (inside the blackout) when the tracked step changes belongs to the old step and is not adopted for the new one', () => {
    const { d, setNav, tick } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    d.sync('Q', 1);
    d.toggle('Q', 1); // Stop goes out; the blackout starts
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    d.sync('Q', 1);
    const late = route(0, 2); // a new route object inside the blackout: not adopted yet
    setNav(late);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    d.sync('Q2', 0); // another quest is tracked while it is held
    tick(3000);
    d.sync('Q2', 0);
    expect(d.active).toBe(false);
    expect(d.pinFor(BASE, 'Q2', 0)).toBe(BASE);
  });
  it('a Start that did not go out leaves Directions off at once', () => {
    const { d, calls, failStarts } = rig();
    failStarts();
    const v = d.version;
    d.toggle('Q', 1);
    expect(d.active).toBe(false);
    expect(d.version).toBe(v);
    expect(calls).toEqual(['start']);
  });
});

describe('QuestDirections: a route the travel controller owns', () => {
  it('adopts no quest route while a trip runs, and so sends no Stop when the tracked step changes', () => {
    const { d, calls, setTrip } = rig(route(0, 0));
    setTrip(true);
    d.sync('Q', 0);
    expect(d.active).toBe(false);
    d.sync('Q', 1);
    d.sync('Q', 2);
    expect(d.active).toBe(false);
    expect(calls).toEqual([]);
  });
  it('a route adopted before the trip began is dropped without a Stop when the step changes mid-trip', () => {
    const { d, calls, setTrip } = rig(route(0, 0));
    d.sync('Q', 0);
    expect(d.active).toBe(true);
    setTrip(true);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    expect(calls).toEqual([]);
  });
  it('a button-started request sends no Stop on a step change while a trip runs', () => {
    const { d, calls, setNav, setTrip } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 0));
    d.sync('Q', 1);
    setTrip(true);
    d.sync('Q', 2);
    expect(d.active).toBe(false);
    expect(calls).toEqual(['start']);
  });
  it('with no trip running the button still starts, follows and stops its route as before', () => {
    const { d, calls, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 0));
    d.sync('Q', 1);
    d.sync('Q', 2);
    expect(calls).toEqual(['start', 'stop']);
  });
  it('a route adopted before the trip and dropped mid-trip is not adopted again for the new step once the trip ends', () => {
    const { d, calls, setTrip, tick } = rig(route(0, 0));
    d.sync('Q', 0);
    setTrip(true);
    d.sync('Q', 1); // dropped, no Stop
    setTrip(false);
    tick(5000);
    d.sync('Q', 1); // the same route object is still held
    expect(d.active).toBe(false);
    expect(calls).toEqual([]);
  });
  it('a route held with no request while a trip runs and the step moves on is not adopted after the trip ends', () => {
    const { d, calls, setTrip, tick } = rig(route(0, 0));
    setTrip(true);
    d.sync('Q', 0);
    d.sync('Q', 1);
    setTrip(false);
    tick(5000);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    expect(calls).toEqual([]);
  });
  it('a route adopted with no trip running is stopped when the step moves on (the player path)', () => {
    const { d, calls } = rig(route(0, 0));
    d.sync('Q', 0);
    d.sync('Q', 1);
    expect(d.active).toBe(false);
    expect(calls).toEqual(['stop']);
  });
});

describe('QuestDirections.pinFor: the gold pin targets the current leg', () => {
  it('a server re-plan (Pending) keeps the pin on the last known leg, then the new route takes over', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 2));
    const leg = d.pinFor(BASE, 'Q', 1)!;
    setNav({ kind: 'pending', indicator: 0 });
    expect(d.pinFor(BASE, 'Q', 1)).toBe(leg);
    expect(d.active).toBe(true);
    setNav(route(0, 1));
    expect(d.pinFor(BASE, 'Q', 1)!.label).toBe('Take Portal to Holtburg');
  });
  it('a Pending with no leg known yet (the first plan) or after a no-waypoint leg shows the step target', () => {
    const first = rig();
    first.d.toggle('Q', 1);
    first.setNav({ kind: 'pending', indicator: 0 });
    expect(first.d.pinFor(BASE, 'Q', 1)).toBe(BASE);
    const recall = rig();
    recall.d.toggle('Q', 1);
    recall.setNav(route(0, 2));
    recall.d.pinFor(BASE, 'Q', 1);
    recall.setNav(route(0, 0)); // the recall leg has no waypoint
    expect(recall.d.pinFor(BASE, 'Q', 1)).toBe(BASE);
    recall.setNav({ kind: 'pending', indicator: 0 });
    expect(recall.d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
  it('off: the step target, the same object (a player route held does not move it)', () => {
    const { d, setNav } = rig();
    setNav(route(2, 2));
    expect(d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
  it('on with a route: the current leg waypoint, in the gold pin shape, advancing leg by leg', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 2)); // the final Walk
    const p = d.pinFor(BASE, 'Q', 1)!;
    expect(p).not.toBe(BASE);
    expect([p.mode, p.routeWaypoint, p.gated, p.otherRealm, p.cellId >>> 0, p.x, p.y, p.z, p.realmId, p.label]).toEqual(['beam', true, false, false, GOLD_OUT, 100.5, 50.25, 12, 1, 'Walk to Pin 2']);
    setNav(route(0, 1)); // the indoor portal leg
    const q = d.pinFor(BASE, 'Q', 1)!;
    expect(q.mode).toBe('indoor');
    expect(q.label).toBe('Take Portal to Holtburg');
    expect(q).not.toBe(p);
  });
  it('the same leg returns the SAME object frame after frame (the beam overlay caches by identity)', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 2));
    const a = d.pinFor(BASE, 'Q', 1);
    setNav(route(0, 2)); // a new nav state object with the same leg
    expect(d.pinFor(BASE, 'Q', 1)).toBe(a);
  });
  it('a leg with no waypoint (the recall) keeps the step target', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 0));
    expect(d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
  it('pending (no route yet) keeps the step target', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav({ kind: 'pending', indicator: 0 });
    expect(d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
  it('a player pin route is never the quest pin\'s target', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(2, 2));
    expect(d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
  it('an unreachable or absent base is never replaced', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 2));
    const un = { ...BASE, mode: 'unreachable' as const };
    expect(d.pinFor(un, 'Q', 1)).toBe(un);
    expect(d.pinFor(null, 'Q', 1)).toBeNull();
  });
  it('returns to the step target after the last leg (arrival), on step completion, and on toggle off', () => {
    const arrive = rig();
    arrive.d.toggle('Q', 1); arrive.setNav(route(0, 2));
    expect(arrive.d.pinFor(BASE, 'Q', 1)).not.toBe(BASE);
    arrive.setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Arrived });
    expect(arrive.d.pinFor(BASE, 'Q', 1)).toBe(BASE);
    const done = rig();
    done.d.toggle('Q', 1); done.setNav(route(0, 2));
    done.d.pinFor(BASE, 'Q', 1);
    const next = { ...BASE, label: 'Next step' };
    expect(done.d.pinFor(next, 'Q', 2)).toBe(next);
    expect(done.d.active).toBe(false);
    const off = rig();
    off.d.toggle('Q', 1); off.setNav(route(0, 2));
    off.d.pinFor(BASE, 'Q', 1);
    off.d.toggle('Q', 1);
    expect(off.d.pinFor(BASE, 'Q', 1)).toBe(BASE);
  });
});

describe('QuestPinWatch with directions', () => {
  function watchRig(tracker: TrackerState | null, hidden = false) {
    const r = rig();
    const store = { tracker, disabled: false };
    const watch = new QuestPinWatch({ isDreamWeave: () => true, store, panel: { pinHidden: hidden }, directions: r.d });
    return { ...r, watch, store };
  }
  it('feeds the base through, swaps in the leg while on, and bumps its version on each change', () => {
    const w = watchRig(tstate({}, [step({ state: 'current' })]));
    const base = w.watch.get()!;
    expect(base.label).toBe('Greeter');
    const v0 = w.watch.version;
    w.d.toggle('Mite_Maze', 0);
    w.setNav(route(0, 2));
    const leg = w.watch.get()!;
    expect(leg.label).toBe('Walk to Pin 2');
    expect(w.watch.version).toBeGreaterThan(v0);
    expect(w.watch.get()).toBe(leg);
    w.setNav(route(0, 1));
    expect(w.watch.get()!.label).toBe('Take Portal to Holtburg');
  });
  it('the step completing resets it even with the pin hidden (the watch still tells directions the step)', () => {
    const w = watchRig(tstate({}, [step({ state: 'current' }), step()]), true);
    w.d.toggle('Mite_Maze', 0);
    w.setNav(route(0, 1));
    expect(w.watch.get()).toBeNull(); // hidden: no gold pin at all, leg or not
    w.store.tracker = tstate({ currentStep: 1 }, [step({ state: 'done' }), step({ state: 'current' })]);
    w.watch.get();
    expect(w.d.active).toBe(false);
  });
  it('without a directions dep it is the plain effective pin', () => {
    const store = { tracker: tstate({}, [step({ state: 'current' })]), disabled: false };
    const watch = new QuestPinWatch({ isDreamWeave: () => true, store, panel: { pinHidden: false } });
    expect(watch.get()!.label).toBe('Greeter');
  });
});

describe('QuestDirections: the quest target is in another realm', () => {
  // The server's shape for a target in another realm (QuestPinResolver: Unreachable + OtherRealm).
  const OTHER: TrackerPin = { ...BASE, mode: 'unreachable', otherRealm: true, label: 'In another realm', realmId: 1 };
  it('a pin in another realm with Directions on and a live route shows the current leg, advancing leg by leg', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    expect(d.pinFor(OTHER, 'Q', 1)!.label).toBe('Take Portal to Holtburg');
    setNav(route(0, 2));
    const p = d.pinFor(OTHER, 'Q', 1)!;
    expect(p.label).toBe('Walk to Pin 2');
    expect(p.otherRealm).toBe(false);
  });
  it('the route clearing ends it: the pin is null again', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    expect(d.pinFor(OTHER, 'Q', 1)).not.toBeNull();
    setNav({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    expect(d.pinFor(OTHER, 'Q', 1)).toBeNull();
  });
  it('a plain unreachable pin (not other-realm) is still never replaced by a leg', () => {
    const { d, setNav } = rig();
    const U: TrackerPin = { ...BASE, mode: 'unreachable', label: 'Use a portal gem or recall' };
    d.toggle('Q', 1);
    setNav(route(0, 1));
    expect(d.pinFor(U, 'Q', 1)).toBe(U);
  });
  it('a hidden pin does not return a retained leg while the route re-plans (Pending)', () => {
    const { d, setNav } = rig();
    d.toggle('Q', 1);
    setNav(route(0, 1));
    expect(d.pinFor(OTHER, 'Q', 1)).not.toBeNull(); // lastPin is now retained
    setNav({ kind: 'pending', indicator: 0 });
    expect(d.pinFor(OTHER, 'Q', 1)).not.toBeNull(); // shown: Pending keeps the leg
    expect(d.pinFor(null, 'Q', 1)).toBeNull(); // hidden or disabled: base is null, no leg
  });
  it('Directions off, no route yet or a changed step: null, as before', () => {
    const off = rig();
    off.setNav(route(2, 1)); // not ours, Directions never asked for
    expect(off.d.pinFor(OTHER, 'Q', 1)).toBeNull();
    const wait = rig();
    wait.d.toggle('Q', 1);
    expect(wait.d.pinFor(OTHER, 'Q', 1)).toBeNull(); // asked, no route yet
    const moved = rig();
    moved.d.toggle('Q', 1);
    moved.setNav(route(0, 1));
    expect(moved.d.pinFor(OTHER, 'Q', 2)).toBeNull(); // the step moved on
  });
  it('through the watch: the leg shows, then null with Directions off; hidden or disabled never shows a leg', () => {
    const tr = tstate({}, [step({ state: 'current' })], OTHER);
    const r = rig();
    const watch = new QuestPinWatch({ isDreamWeave: () => true, store: { tracker: tr, disabled: false }, panel: { pinHidden: false }, directions: r.d });
    expect(watch.get()).toBeNull();
    r.d.toggle('Mite_Maze', 0);
    r.setNav(route(0, 1));
    expect(watch.get()!.label).toBe('Take Portal to Holtburg');
    r.d.toggle('Mite_Maze', 0);
    expect(watch.get()).toBeNull();
    const h = rig();
    const hw = new QuestPinWatch({ isDreamWeave: () => true, store: { tracker: tr, disabled: false }, panel: { pinHidden: true }, directions: h.d });
    h.d.toggle('Mite_Maze', 0); h.setNav(route(0, 1));
    expect(hw.get()).toBeNull();
    const dis = rig();
    const dw = new QuestPinWatch({ isDreamWeave: () => true, store: { tracker: tr, disabled: true }, panel: { pinHidden: false }, directions: dis.d });
    dis.d.toggle('Mite_Maze', 0); dis.setNav(route(0, 1));
    expect(dw.get()).toBeNull();
  });
});

describe('the gray Nav-to marker is not fed a quest route', () => {
  it('grayWaypoint: null for indicator 0, the waypoint for 1-5 and for a missing indicator', () => {
    expect(QUEST_NAV_INDICATOR).toBe(0);
    expect(nextWaypoint(route(0, 2))).not.toBeNull(); // the data is there; the gray marker just must not draw it
    expect(grayWaypoint(route(0, 2))).toBeNull();
    for (const i of [1, 2, 5]) expect(grayWaypoint(route(i, 2))).toEqual(nextWaypoint(route(i, 2)));
    expect(grayWaypoint(NONE)).toBeNull();
  });
  const setup = () => {
    const overlay = new NavWaypointOverlay(new MarkerRecord(), () => ({ width: 100, height: 50 }));
    const camera = { far: 4000, pos: [0, 0, 0] };
    const w = pinWorld({ cellId: GOLD_OUT, x: 100.5, y: 50.25, z: 12 });
    camera.pos[0] = w.x - 340; camera.pos[1] = w.y; camera.pos[2] = w.z;
    return { overlay, camera, v: { x: w.x - 340, y: w.y, z: w.z } };
  };
  it('NavWaypointOverlay draws nothing for a quest route but draws a player route', () => {
    const q = setup();
    q.overlay.update(route(0, 2), q.v, false, GOLD_OUT, 1, q.camera);
    expect(q.overlay.mode).not.toBe('beam');
    expect(q.overlay.beam.on).toBe(false);
    const p = setup();
    p.overlay.update(route(2, 2), p.v, false, GOLD_OUT, 1, p.camera);
    expect(p.overlay.mode).toBe('beam');
    expect(p.overlay.beam.on).toBe(true);
  });
  it('the radar gets no gray ring for a quest route, and still gets one for a player route', () => {
    const w = pinWorld({ cellId: GOLD_OUT, x: 100.5, y: 50.25, z: 12 });
    const v = { x: w.x - 30, y: 12, z: w.z - 40 };
    const out: RadarDot[] = [];
    expect(appendNavRadarDot(out, route(0, 2), v, GOLD_OUT, 1)).toBe(false);
    expect(out).toHaveLength(0);
    expect(appendNavRadarDot(out, route(2, 2), v, GOLD_OUT, 1)).toBe(true);
    expect(out).toHaveLength(1);
    void landblockX; void landblockY;
  });
  it('the map: dots=false leaves out the hollow nav circles but keeps the legs and jumps; the default keeps them', () => {
    const state = route(0, 2);
    const withDots = navMapPins(state, null, 1);
    const without = navMapPins(state, null, 1, false);
    expect(withDots.some((p) => p.kind === 'nav')).toBe(true);
    expect(without.some((p) => p.kind === 'nav')).toBe(false);
    expect(without.filter((p) => p.kind !== 'nav')).toEqual(withDots.filter((p) => p.kind !== 'nav'));
  });
});

describe('the Directions icon', () => {
  it('is a fork: a stem, two branches and two arrowheads, no circle; and the label flips with the state', () => {
    expect(DIRECTIONS_ICON_SHAPES.map(([tag]) => tag)).toEqual(['path', 'path', 'path', 'path', 'path']);
    expect(directionsLabel(false, 'Greeter')).toBe('Directions to Greeter');
    expect(directionsLabel(true, 'Greeter')).toBe('Stop directions to Greeter');
  });
});

void DUNGEON_LB;
