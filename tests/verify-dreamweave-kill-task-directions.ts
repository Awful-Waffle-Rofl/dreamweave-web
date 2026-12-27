/**
 * DreamWeave Kill Tasks: Directions to a task's NPC (quests/killTaskDirections.ts) through the whole client session: the nav wire,
 * the trip watch, the real kill task, quest tracker and pin stores, the quest's own Directions, the gold quest pin's watch and the route's cyan pin.
 * Simulated clock only, made-up tasks only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KILL_TASK_NAV_INDICATOR, NAV_ROUTE, NavClearReason, NavOp, NavStepFlag, NavStepKind, buildNavRequestMessage, parseNavRoute,
  type NavStep,
} from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { TeleportHandoff, navPositionReader, type ServerTeleport } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import { grayWaypoint } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { navRouteMapPins } from '../packages/renderer/src/dreamweave/nav/navMapPins.js';
import { MovementSync, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import type { NavState } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import type { WatchPos } from '../packages/renderer/src/dreamweave/nav/navWatch.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { feedPinRadar, type PinRadarFeed } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { questMapPin } from '../packages/renderer/src/dreamweave/pins/pinMapView.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import type { QuestTrackerUpdate, TrackerPin, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestDirections, buildLegBox } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { KillTaskDirections } from '../packages/renderer/src/dreamweave/quests/killTaskDirections.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, QuestPinWatch } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import { full, ktRig, ktRow } from './_harness/killTasks.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const goldenLine = (name: string): Uint8Array => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return fromHex(m[2]!);
  }
  throw new Error(`golden line ${name} missing`);
};

const golden = parseNavRoute(goldenLine('snapshot'));
if (!golden.ok) throw new Error('golden snapshot does not parse');
const [recall, portal, walkStep] = golden.msg.steps as [NavStep, NavStep, NavStep];
const dungeonLanding: WatchPos = { cell: recall.toCell, x: recall.toX, y: recall.toY, z: recall.toZ };
const townLanding: WatchPos = { cell: portal.toCell, x: portal.toX, y: portal.toY, z: portal.toZ };
const target: WatchPos = { cell: walkStep.cell, x: walkStep.x, y: walkStep.y, z: walkStep.z };
const somewhere: WatchPos = { cell: 0x20200001, x: 10, y: 10, z: 0 };
const elsewhere: WatchPos = { cell: 0x50500001, x: 10, y: 10, z: 0 };

const QUEST_PIN: TrackerPin = { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0x30300001, x: 50, y: 60, z: 3, realmId: 1, label: 'Sample Greeter', place: '' };
const STEP: TrackerStep = { state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing' };
const trackerMsg = (stepText = 'Do a thing', currentStep = 0): QuestTrackerUpdate => ({
  version: 6, kind: 'tracker', serverNowUnix: 1000, steps: [{ ...STEP, state: currentStep === 0 ? 'current' : 'done', text: stepText }, { ...STEP, state: currentStep === 1 ? 'current' : 'todo' }],
  pin: QUEST_PIN, subSteps: null,
  quest: {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep, availableAtUnix: 0, questId: 'SampleQuest', title: 'Sample Quest', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
  },
});

const movement = new MovementSync({ sendMessage: () => {} }, () => 1);
const bodyAt = (at: WatchPos, inDungeon: boolean): PlayerPosition => {
  const indoors = (at.cell & 0xffff) >= 0x100;
  return {
    worldX: ((at.cell >>> 24) & 0xff) * 192 + at.x, worldZ: ((at.cell >>> 16) & 0xff) * 192 + at.y, groundY: at.z, playerYaw: 0,
    landblock: inDungeon ? at.cell : 0, localX: 0, localY: 0, localZ: 0,
    inDungeon, surfaceCell: indoors && !inDungeon ? at.cell : 0, onGround: true,
  };
};

interface Sent { op: number; indicator: number; id: number; guide: string | null }
const read = (b: Uint8Array): Sent => ({
  op: b[8]!, indicator: b[9]!, id: b[10]! | (b[11]! << 8),
  guide: b[8] === NavOp.StartGuide ? new TextDecoder().decode(b.subarray(14, 14 + (b[12]! | (b[13]! << 8)))) : null,
});

/** A client session with a clock, a player, two hunts and a tracked quest, and a server that says only what the test makes it say. */
function rig(opts: { list?: boolean; pinHidden?: boolean } = {}) {
  let now = 1000;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const sent: Uint8Array[] = [];
  const said: string[] = [];
  const pins = new PinStore();
  const tracker = new QuestTrackerStore(() => now);
  const kt = ktRig();
  let place: WatchPos | null = { ...somewhere };
  let busy = false;
  const teleports = new TeleportHandoff(() => {});
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {}, say: (t) => { said.push(t); },
    body: { inWorld: () => place !== null, movement: () => movement, position: () => bodyAt(place!, (place!.cell & 0xffff) >= 0x100) },
    teleports, pins, tracker,
    now: () => now,
    after: (fn, ms) => { const e = { at: now + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
    every: (fn, ms) => {
      let cancelled = false;
      const next = (at: number): void => { timers.push({ at, fn: () => { if (cancelled) return; next(at + ms); fn(); }, live: true }); };
      next(now + ms);
      return () => { cancelled = true; };
    },
  });
  const kills = new KillTaskDirections({ store: kt.store, nav: () => session, tripRunning: () => busy });
  const quest = new QuestDirections({
    nav: () => session.store.state,
    start: () => session.feed.startNav(0, 'questDirections'),
    stop: () => { session.feed.stopNav('questDirections'); },
    now: () => now,
    tripRunning: () => busy,
  });
  const watch = new QuestPinWatch({ isDreamWeave: () => true, store: tracker, panel: { pinHidden: opts.pinHidden === true }, directions: quest });
  const pass = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((e) => e.live && e.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at; due.live = false; due.fn();
    }
    now = until;
  };
  const route = (payload: Uint8Array) => session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload } });
  const requests = (): Sent[] => sent.filter((b) => b[8] !== NavOp.Subscribe).map(read);
  const last = (): Sent => requests()[requests().length - 1]!;
  /** A golden message answering the last request (or the one `over` names). */
  const say = (name: string, over: { indicator?: number; current?: number; id?: number; reason?: number } = {}): void => {
    const b = Uint8Array.from(goldenLine(name));
    b[5] = over.indicator ?? last().indicator;
    b[12] = over.current ?? 0;
    if (over.reason !== undefined) b[13] = over.reason;
    const id = over.id ?? last().id;
    b[14] = id & 255; b[15] = id >> 8;
    route(b);
  };
  const hunt = ktRow('SampleHunt', full());
  const other = ktRow('SampleChoice', full());
  session.onLoginComplete();
  tracker.apply(trackerMsg());
  if (opts.list !== false) kt.list(hunt, other);
  return {
    session, kills, quest, watch, kt, tracker, pins, said, requests, last, say, pass, hunt, other,
    busy: (v: boolean) => { busy = v; },
    /** Takes the golden route's two jumps, so its final walk is the current leg (a held route always starts at its first leg). */
    advance(): void { this.teleport(dungeonLanding); this.teleport(townLanding); },
    go: (at: WatchPos | null) => { place = at ? { ...at } : null; },
    teleport(to: WatchPos, tunnelMs = 1000): void {
      place = null;
      teleports.take({ landblock: to.cell, x: to.x, y: to.y, z: to.z, rw: 1, rx: 0, ry: 0, rz: 0 } satisfies ServerTeleport, true);
      pass(tunnelMs);
      place = { ...to };
      pass(2000);
    },
    /** One frame of the client: the gold and the cyan pin as every reader gets them, and the quest button. */
    gold: () => watch.get(),
    cyan: () => kills.pin(),
    questOn: () => quest.active,
    get state() { return session.store.state; },
  };
}

describe('op 3 on the wire', () => {
  it('builds the StartGuide of the contract', () => {
    const b = buildNavRequestMessage(NavOp.StartGuide, KILL_TASK_NAV_INDICATOR, 0x1234, 'SampleHunt');
    expect(hex(b.subarray(4))).toBe(hex(goldenLine('req_start_guide')));
    expect(b.subarray(0, 4)).toEqual(buildNavRequestMessage(NavOp.Start, 0).subarray(0, 4));
    expect(NavOp.StartGuide).toBe(3);
    expect(KILL_TASK_NAV_INDICATOR).toBe(6);
  });

  it('accepts an answer on indicator 6 and refuses one on 7', () => {
    const six = parseNavRoute(goldenLine('cleared_guide_gone'));
    expect(six.ok && six.msg).toMatchObject({ kind: 'cleared', indicator: 6, reason: NavClearReason.TargetGone, requestId: 0x1234 });
    const seven = goldenLine('cleared_guide_gone');
    seven[5] = 7;
    expect(parseNavRoute(seven)).toMatchObject({ ok: false, error: { reason: 'entry' } });
  });

  it('a guide id that is empty or over 48 bytes sends nothing', () => {
    const r = rig();
    expect(r.session.feed.startGuide('')).toBe(false);
    expect(r.session.feed.startGuide('x'.repeat(49))).toBe(false);
    expect(r.requests()).toEqual([]);
    expect(r.session.feed.startGuide('x'.repeat(48))).toBe(true);
    expect(r.last().guide).toBe('x'.repeat(48));
  });
});

describe('a kill task trip', () => {
  it('a press asks with op 3 on indicator 6, shows the pending line, then the legs', () => {
    const r = rig();
    const v0 = r.kills.version();
    r.kills.toggle('SampleHunt');
    expect(r.requests()).toEqual([{ op: NavOp.StartGuide, indicator: 6, id: 1, guide: 'SampleHunt' }]);
    expect(r.kills.activeId()).toBe('SampleHunt');
    expect(r.kills.legs()).toEqual({ kind: 'pending', text: 'Planning route...' });
    const v1 = r.kills.version();
    expect(v1).toBeGreaterThan(v0);
    r.say('snapshot');
    expect(r.kills.version()).toBeGreaterThan(v1);
    const box = r.kills.legs();
    expect(box?.kind === 'route' && box.rows.map((x) => [x.label, x.text, x.state])).toEqual([
      ['a', recall.label, 'current'], ['b', portal.label, 'ahead'], ['c', walkStep.label, 'ahead'],
    ]);
    expect(r.kills.legs()).toBe(box); // unchanged state: the same object
    const v2 = r.kills.version();
    expect(r.kills.version()).toBe(v2);
  });

  it('the quest panel draws nothing under its own step for it', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    expect(buildLegBox('1', r.state)).toBeNull();
  });

  it('a second press stops it: nothing is shown and nothing more is sent', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.kills.toggle('SampleHunt');
    expect(r.kills.activeId()).toBeNull();
    expect(r.kills.legs()).toBeNull();
    r.teleport(elsewhere);
    r.pass(30_000);
    expect(r.requests()).toHaveLength(1);
  });

  it('a wrong teleport asks again with op 3 and the same id', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.teleport(elsewhere);
    expect(r.requests()).toEqual([
      { op: NavOp.StartGuide, indicator: 6, id: 1, guide: 'SampleHunt' },
      { op: NavOp.StartGuide, indicator: 6, id: 2, guide: 'SampleHunt' },
    ]);
    expect(r.kills.activeId()).toBe('SampleHunt');
  });

  it('"not ready" and "no answer" ask again with op 3 and the same id', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('cleared_guide_gone', { reason: NavClearReason.NotReady });
    r.pass(2500);
    expect(r.last()).toEqual({ op: NavOp.StartGuide, indicator: 6, id: 2, guide: 'SampleHunt' });
    r.pass(10_500); // unanswered: sent once more with the same request id
    expect(r.requests()).toHaveLength(3);
    expect(r.last()).toEqual({ op: NavOp.StartGuide, indicator: 6, id: 2, guide: 'SampleHunt' });
    r.pass(10_500);
    expect(r.requests()).toHaveLength(3);
    expect(r.kills.legs()).toEqual({ kind: 'note', text: 'No answer from the server. Click the name to try again.' });
  });

  it('a gated leg is asked again with op 3 when the quest tracker moves', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    const gated = Uint8Array.from(goldenLine('snapshot'));
    gated[5] = 6; gated[12] = 0; gated[14] = 1; gated[15] = 0;
    gated[16 + 3] = NavStepFlag.Locked | NavStepFlag.NoWaypoint | NavStepFlag.ToIndoor; // entry 0: u16 length, kind, flags
    r.session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload: gated } });
    expect(r.state.kind === 'route' && r.state.steps[0]!.flags & NavStepFlag.Locked).toBeTruthy();
    r.pass(3000);
    r.tracker.apply(trackerMsg('Do a thing (1)'));
    r.pass(3000);
    expect(r.last()).toEqual({ op: NavOp.StartGuide, indicator: 6, id: 2, guide: 'SampleHunt' });
    expect(r.kills.activeId()).toBe('SampleHunt');
  });

  it('arriving ends it with the arrival note for 8 s; a press during the note asks again', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.teleport(dungeonLanding);
    r.teleport(townLanding);
    r.go(target);
    r.pass(500);
    expect(r.kills.legs()).toEqual({ kind: 'note', text: 'You have arrived.' });
    expect(r.kills.activeId()).toBe('SampleHunt'); // the note sits under this task's NPC
    r.kills.toggle('SampleHunt');
    expect(r.requests()).toHaveLength(2);
    expect(r.kills.legs()?.kind).toBe('pending');
  });

  it('a refusal shows the existing text under the NPC for 8 s, and nothing in chat', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('cleared_guide_gone', { reason: NavClearReason.TargetGone });
    expect(r.kills.legs()).toEqual({ kind: 'note', text: 'Target is gone.' });
    expect(r.kills.activeId()).toBe('SampleHunt');
    r.pass(7900);
    expect(r.kills.legs()?.kind).toBe('note');
    const v = r.kills.version();
    r.pass(200);
    expect(r.kills.legs()).toBeNull();
    expect(r.kills.activeId()).toBeNull();
    expect(r.kills.version()).toBeGreaterThan(v);
    expect(r.said).toEqual([]);
  });

  it('never reads a pin: pin changes neither end it nor move it', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.pins.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [] });
    r.pass(5000);
    r.tracker.apply(trackerMsg('moved on', 1));
    r.pass(5000);
    expect(r.kills.activeId()).toBe('SampleHunt');
    expect(r.state.kind).toBe('route');
    expect(r.requests()).toHaveLength(1);
    expect(r.said).toEqual([]);
  });
});

describe('the row it was started for', () => {
  const ends: Array<[string, (r: ReturnType<typeof rig>) => void]> = [
    ['turned in', (r) => r.kt.change({ ...r.hunt, state: 'turnedIn' })],
    ['taken again', (r) => r.kt.change({ ...r.hunt, state: 'inProgress' })],
    ['gone', (r) => r.kt.change({ ...r.hunt, state: 'gone' })],
    ['missing from a new list', (r) => r.kt.list(r.other)],
  ];
  for (const [name, happen] of ends) {
    it(`${name}: the trip ends silently and asks no more`, () => {
      const r = rig();
      r.kills.toggle('SampleHunt');
      r.say('snapshot');
      happen(r);
      expect(r.kills.activeId()).toBeNull();
      expect(r.kills.legs()).toBeNull();
      expect(r.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.Stopped });
      r.teleport(elsewhere);
      r.pass(30_000);
      expect(r.requests()).toHaveLength(1);
      expect(r.said).toEqual([]);
      expect(r.gold()).toEqual(QUEST_PIN);
    });
  }

  it('the turn-in also ends a trip still being planned, and its late answer draws nothing', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    const id = r.last().id;
    r.kt.change({ ...r.hunt, state: 'turnedIn' });
    r.say('snapshot', { indicator: 6, id });
    expect(r.state.kind).not.toBe('route');
    expect(r.kills.activeId()).toBeNull();
  });

  it('a new whole list with the row unchanged, or more kills in the same state, does not end it', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.kt.list({ ...r.hunt }, { ...r.other });
    r.kt.part(0, 2, { ...r.other });
    r.kt.part(1, 2, { ...r.hunt, counters: [{ have: 60, need: 50, label: 'Sample Beast' }] });
    r.kt.change({ ...r.other, state: 'turnedIn' });
    expect(r.kills.activeId()).toBe('SampleHunt');
    expect(r.state.kind).toBe('route');
  });

  it('a session change leaves nothing of the last character\'s trip', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.session.teardown();
    r.kills.reset();
    r.kt.store.clear();
    expect(r.kills.activeId()).toBeNull();
    expect(r.kills.legs()).toBeNull();
    expect(r.kills.pin()).toBeNull();
    r.session.onLoginComplete();
    r.kt.list(ktRow('SampleHunt', full()));
    r.teleport(elsewhere);
    r.pass(30_000);
    expect(r.requests()).toHaveLength(1);
    expect(r.kills.activeId()).toBeNull();
  });

  it('the session ending ends it even before main.ts says so', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.kt.store.clear();
    expect(r.kills.activeId()).toBeNull();
    expect(r.state.kind).toBe('cleared');
  });

  it('sends nothing on a server without kill tasks (no list this session), and nothing for an unknown or unroutable row', () => {
    const r = rig({ list: false });
    r.kills.toggle('SampleHunt');
    expect(r.requests()).toEqual([]);
    expect(r.kills.activeId()).toBeNull();
    r.kt.list(ktRow('SampleHunt', { directions: false }));
    r.kills.toggle('SampleHunt');
    r.kills.toggle('NoSuchHunt');
    expect(r.requests()).toEqual([]);
  });
});

describe('one route at a time', () => {
  it('a kill task route turns the quest\'s Directions off, and the quest button switches back', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0);
    r.say('snapshot');
    r.gold();
    expect(r.questOn()).toBe(true);
    r.kills.toggle('SampleHunt');
    expect(r.questOn()).toBe(false); // off at once, before any frame
    expect(r.quest.step).toBeNull();
    r.gold();
    r.say('snapshot');
    r.quest.toggle('SampleQuest', 0);
    expect(r.requests().map((s) => [s.op, s.indicator])).toEqual([[1, 0], [3, 6], [1, 0]]);
    expect(r.questOn()).toBe(true);
    expect(r.kills.activeId()).toBeNull();
    expect(r.kills.legs()).toBeNull();
  });

  it('pressing the quest button right after a kill press, with no frame between, starts the quest route', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0);
    r.say('snapshot');
    r.kills.toggle('SampleHunt');
    r.quest.toggle('SampleQuest', 0);
    expect(r.requests().map((s) => [s.op, s.indicator])).toEqual([[1, 0], [3, 6], [1, 0]]);
    expect(r.questOn()).toBe(true);
  });

  it('a quest request that ends late does not stop the kill task route', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0); // unanswered
    r.kills.toggle('SampleHunt');
    r.tracker.apply(trackerMsg('next', 1)); // the step changes in the same frame
    r.gold();
    expect(r.kills.activeId()).toBe('SampleHunt');
    expect(r.state.kind).toBe('pending');
  });

  it('an answer to the other kind of route, or to the task before, is not taken', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0);
    const questId = r.last().id;
    r.kills.toggle('SampleHunt');
    const huntId = r.last().id;
    r.say('snapshot', { indicator: 0, id: questId });
    expect(r.state.kind).toBe('pending');
    r.kills.toggle('SampleChoice');
    expect(r.last()).toMatchObject({ op: NavOp.StartGuide, indicator: 6, guide: 'SampleChoice' });
    expect(r.last().id).not.toBe(huntId);
    r.say('snapshot', { indicator: 6, id: huntId });
    expect(r.state.kind).toBe('pending');
    r.say('snapshot', { indicator: 6, id: 0 }); // no server that knows op 3 answers without the id
    expect(r.state.kind).toBe('pending');
    r.say('snapshot');
    expect(r.state.kind).toBe('route');
    expect(r.kills.activeId()).toBe('SampleChoice');
  });

  it('after switching tasks, what is asked again is the new task', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.kills.toggle('SampleChoice'); // while the first route is held
    r.say('snapshot');
    r.teleport(elsewhere);
    expect(r.last().guide).toBe('SampleChoice');
    r.say('cleared_guide_gone', { reason: NavClearReason.TooSoon });
    r.kills.toggle('SampleHunt'); // while the second is waiting to be asked again
    r.say('cleared_guide_gone', { reason: NavClearReason.TooSoon });
    r.pass(2500);
    expect(r.last()).toMatchObject({ op: NavOp.StartGuide, guide: 'SampleHunt' });
  });

  it('a player pin route replaces it silently, and it replaces a player pin route', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.session.feed.startNav(2);
    expect(r.kills.activeId()).toBeNull();
    expect(r.kills.legs()).toBeNull();
    r.kills.toggle('SampleHunt');
    expect(r.last()).toMatchObject({ op: NavOp.StartGuide, indicator: 6 });
    expect(r.kills.activeId()).toBe('SampleHunt');
  });

  it('during an Auto Play trip a press starts it, and Stop leaves the route to the follower, as Directions does', () => {
    const r = rig();
    r.session.feed.startNav(2, 'travel', true);
    r.busy(true);
    r.kills.toggle('SampleHunt');
    expect(r.last()).toMatchObject({ op: NavOp.StartGuide, indicator: 6 });
    r.say('snapshot');
    r.kills.toggle('SampleHunt');
    expect(r.kills.activeId()).toBeNull();
    expect(r.state.kind).toBe('route');
    r.busy(false);
  });
});

describe('the route has a pin of its own', () => {
  const dots = (r: ReturnType<typeof rig>): RadarDot[] => {
    const w = pinWorld({ cellId: walkStep.cell, x: walkStep.x, y: walkStep.y, z: walkStep.z });
    const state = r.state;
    const f: PinRadarFeed = {
      isDreamWeave: true, store: null, viewer: { x: w.x - 20, y: walkStep.z, z: w.z - 20 }, playerInDungeon: false, dungeonLandblockId: 0,
      currentSurfaceCellId: walkStep.cell, questPin: r.gold(), killTaskPin: r.cyan(), nav: state.kind === 'route' ? { state, playerRealm: null } : null,
    };
    const out: RadarDot[] = [];
    feedPinRadar(out, f);
    return out;
  };
  const WALK_PIN = { cellId: walkStep.cell, x: walkStep.x, y: walkStep.y, z: walkStep.z, label: walkStep.label, mode: 'beam' };

  it('the cyan pin stands at the current leg while the gold one stays on the quest\'s target', () => {
    const r = rig();
    expect(r.gold()).toEqual(QUEST_PIN);
    expect(r.cyan()).toBeNull();
    const goldVersion = r.watch.version;
    r.kills.toggle('SampleHunt');
    expect(r.cyan()).toBeNull(); // planning the first route: nowhere to point yet
    r.say('snapshot');
    r.advance();
    const before = r.kills.pinVersion;
    const pin = r.cyan()!;
    expect(pin).toMatchObject(WALK_PIN);
    expect(r.kills.pinVersion).toBe(before + 1);
    expect(r.cyan()).toBe(pin); // the same object while the leg holds
    expect(r.kills.pinVersion).toBe(before + 1);
    expect(r.gold()).toEqual(QUEST_PIN);
    expect(r.watch.version).toBe(goldVersion);
    expect(grayWaypoint(r.state)).toBeNull();
    expect(dots(r).map((d) => d.color)).toEqual([QUEST_PIN_COLOR, KILL_TASK_PIN_COLOR]);
    expect(questMapPin(pin, walkStep.cell, KILL_TASK_PIN_COLOR)).toMatchObject({ color: KILL_TASK_PIN_COLOR, kind: 'quest' });
    expect(navRouteMapPins(r.state, null).map((p) => p.kind)).not.toContain('nav');
    r.kills.toggle('SampleHunt');
    expect(r.cyan()).toBeNull();
    expect(r.kills.pinVersion).toBe(before + 2);
    expect(r.gold()).toEqual(QUEST_PIN);
  });

  it('a route that replaces the quest\'s Directions puts the gold pin back on the step\'s target', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0);
    r.say('snapshot');
    r.gold();
    r.advance();
    expect(r.gold()).toMatchObject({ cellId: walkStep.cell });
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    expect(r.gold()).toEqual(QUEST_PIN);
    expect(r.cyan()).not.toBeNull();
  });

  it('a player pin route keeps its gray dot and has no cyan pin', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.advance();
    expect(grayWaypoint(r.state)).not.toBeNull();
    expect(navRouteMapPins(r.state, null).map((p) => p.kind)).toContain('nav');
    expect(r.gold()).toEqual(QUEST_PIN);
    expect(r.cyan()).toBeNull();
  });

  it('a re-plan keeps the last leg, and a new task does not show the old one', () => {
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.teleport(dungeonLanding);
    const leg = r.cyan()!;
    expect(leg).toMatchObject({ cellId: portal.cell });
    r.teleport(elsewhere);
    expect(r.state.kind).toBe('pending');
    expect(r.cyan()).toBe(leg);
    r.kills.toggle('SampleChoice');
    expect(r.cyan()).toBeNull();
  });

  it('a recall leg shows the route\'s end, unless that is in another realm', () => {
    expect(recall.kind).toBe(NavStepKind.Recall);
    expect(recall.flags & NavStepFlag.NoWaypoint).not.toBe(0);
    const r = rig();
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    expect(r.cyan()).toMatchObject(WALK_PIN);

    const state: NavState = { kind: 'route', indicator: KILL_TASK_NAV_INDICATOR, current: 0, steps: [recall, portal, { ...walkStep, realm: recall.realm + 1 }] };
    const away = new KillTaskDirections({
      store: r.kt.store, tripRunning: () => false, nav: () => ({ store: { state }, feed: { startGuide: () => true, stopNav: () => {} } }),
    });
    expect(away.pin()).toBeNull();
  });

  it('shows with the quest pin hidden and with no quest tracked', () => {
    const r = rig({ pinHidden: true });
    r.kills.toggle('SampleHunt');
    r.say('snapshot');
    r.advance();
    expect(r.gold()).toBeNull();
    expect(r.cyan()).toMatchObject(WALK_PIN);
    r.tracker.clear();
    expect(r.cyan()).toMatchObject(WALK_PIN);
  });

  it('the quest\'s own route still carries the quest pin along its legs', () => {
    const r = rig();
    r.quest.toggle('SampleQuest', 0);
    r.say('snapshot');
    r.gold();
    r.advance();
    expect(r.gold()).toMatchObject({ cellId: walkStep.cell });
    expect(navRouteMapPins(r.state, null).map((p) => p.kind)).not.toContain('nav');
    expect(somewhere.cell).not.toBe(target.cell);
  });
});
