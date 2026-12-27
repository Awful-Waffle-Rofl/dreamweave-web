/**
 * A whole Auto Play trip with nothing faked between the agent surface and the wire: travel() (agentTravel.ts), the real travel
 * controller, the real nav session (wireNav, navFeed, navWatch, navStore), the real position reader and MovementSync frame.
 * The test is the server's messages and the body: a portal or a walk moves it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAgentTravel, type AgentTravelHostHooks, type AgentTravelOptions } from '../packages/renderer/src/dreamweave/autoplay/agentTravel.js';
import { DEFAULT_TRAVEL_LIMITS, type HostResult, type TravelHost, type TravelOutcome } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';
import { DEFAULT_GATE_MAX_HOLD_MS } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { TELEPORT_ANIM_WARM_HOLD_MAX_TIME } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.js';
import { FakeHost } from './_harness/agentFake.js';
import { TeleportHandoff } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import type { WatchPos } from '../packages/renderer/src/dreamweave/nav/navWatch.js';
import { NAV_ROUTE, NavClearReason, NavOp, NavStepKind, parseNavRoute } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import type { QuestTrackerUpdate, TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { MovementSync, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';

const goldenLine = (name: string): Uint8Array => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return Uint8Array.from(m[2]!.match(/../g)!, (b) => parseInt(b, 16));
  }
  throw new Error(`golden line ${name} missing`);
};

/** The golden snapshot (recall, portal, walk) with its recall made a portal: a two-portal trip. */
function twoPortals(): Uint8Array {
  const golden = goldenLine('snapshot');
  const first = parseNavRoute(golden);
  if (!first.ok) throw new Error('golden snapshot does not parse');
  for (let i = 0; i < golden.length; i++) {
    if (golden[i] !== NavStepKind.Recall) continue;
    const b = Uint8Array.from(golden);
    b[i] = NavStepKind.Portal;
    const r = parseNavRoute(b);
    if (r.ok && r.msg.steps[0]!.kind === NavStepKind.Portal && r.msg.steps[0]!.label === first.msg.steps[0]!.label) return b;
  }
  throw new Error('the first step\'s kind byte was not found');
}
const ROUTE = twoPortals();
const parsed = parseNavRoute(ROUTE);
if (!parsed.ok) throw new Error('two-portal route does not parse');
const [first, second, last] = parsed.msg.steps as [typeof parsed.msg.steps[0], typeof parsed.msg.steps[0], typeof parsed.msg.steps[0]];
const landings: WatchPos[] = [first, second].map((s) => ({ cell: s.toCell, x: s.toX, y: s.toY, z: s.toZ }));
const target: WatchPos = { cell: last.cell, x: last.x, y: last.y, z: last.z };
const below: WatchPos = { ...target, z: target.z - 9 };
const somewhere: WatchPos = { cell: 0x20200001, x: 10, y: 10, z: 0 };

const global = (p: WatchPos): { x: number; y: number; z: number } => ({ x: ((p.cell >>> 24) & 0xff) * 192 + p.x, y: ((p.cell >>> 16) & 0xff) * 192 + p.y, z: p.z });
const movement = new MovementSync({ sendMessage: () => {} }, () => 1);
const bodyAt = (at: WatchPos): PlayerPosition => {
  const indoors = (at.cell & 0xffff) >= 0x100;
  const g = global(at);
  return { worldX: g.x, worldZ: g.y, groundY: g.z, playerYaw: 0, landblock: indoors ? at.cell : 0, localX: 0, localY: 0, localZ: 0, inDungeon: indoors, surfaceCell: 0, onGround: true };
};

const questPin = (at: WatchPos, otherRealm = false): TrackerPin => ({ mode: 'beam', gated: false, routeWaypoint: false, otherRealm, cellId: at.cell, x: at.x, y: at.y, z: at.z, realmId: 1, label: 'Greeter', place: '' });
const trackerMsg = (pin: TrackerPin | null, n: number): QuestTrackerUpdate => ({
  version: 6, kind: 'tracker', serverNowUnix: 1000 + n, steps: [], pin, subSteps: null,
  quest: {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: 'Q', title: 'Q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
  },
});

/** The server: `once` echoes the request id and says nothing more; `today` sends id 0 and keeps talking. */
/**
 * `portal`: what the next use of a portal does instead of landing where planned. `item`: a thing at the target with this use
 * radius, seen by the real agent API from the floor below (the host's inUseRange is the real travel host's).
 */
function rig(mode: 'once' | 'today', portal: Array<'refused' | 'stuck' | WatchPos> = [], item: number | null = null) {
  let hooks: AgentTravelHostHooks | null = null;
  const seen = new FakeHost();
  seen.me = { ...seen.me, cell: target.cell, x: below.x, y: below.y, z: below.z };
  if (item !== null) seen.add({ guid: 0x80000601, name: 'Silver Gem', itemType: 0x800, cell: target.cell, x: target.x, y: target.y, z: target.z, useRadius: item, radius: 0.3, height: 0.2 });
  const eyes = createAgentTravelHost(new AgentApi(seen));
  let place: WatchPos | null = { ...somewhere };
  let walking: { resolve(r: HostResult): void; elevated: boolean } | null = null;
  const walks: boolean[] = [];
  const sent: Uint8Array[] = [];
  const said: string[] = [];
  const tracker = new QuestTrackerStore(() => Date.now());
  let trackerSeq = 0;
  const teleports = new TeleportHandoff(() => {});
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {}, say: (t) => { said.push(t); },
    body: { inWorld: () => place !== null, movement: () => movement, position: () => bodyAt(place!) },
    teleports, pins: new PinStore(), tracker,
    now: () => Date.now(),
  });
  const say = (current: number, name = 'snapshot', reason?: number): void => {
    const b = name === 'snapshot' ? Uint8Array.from(ROUTE) : Uint8Array.from(goldenLine(name));
    const req = sent[sent.length - 1]!;
    b[5] = req[9]!;
    b[12] = current;
    if (reason !== undefined) b[13] = reason;
    const id = mode === 'once' ? req[10]! | (req[11]! << 8) : 0;
    b[14] = id & 255; b[15] = id >> 8;
    session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload: b } });
  };
  let used = 0;
  const host: TravelHost = {
    inUseRange: (at) => eyes.inUseRange!(at),
    position: () => (place ? { ...global(place), realm: null } : null),
    inWorld: () => place !== null,
    usePortal: async () => {
      used++;
      const odd = portal.shift();
      if (odd === 'refused') return { result: 'refused', message: 'You are too low level' };
      const st = session.store.state;
      const step = st.kind === 'route' ? st.current : 0;
      const to = odd === undefined || odd === 'stuck' ? landings[step]! : odd;
      place = null;
      teleports.take({ landblock: to.cell, x: to.x, y: to.y, z: to.z, rw: 1, rx: 0, ry: 0, rz: 0 }, true);
      // The new area never comes on screen.
      if (odd === 'stuck') return { result: 'ok', message: 'went through' };
      setTimeout(() => {
        place = { ...to };
        // Today's server saw the teleport: it advances the step and replans.
        if (mode === 'today') { say(step + 1, 'snapshot'); say(0, 'pending'); say(0, 'snapshot'); }
      }, 1000);
      return { result: 'ok', message: 'went through' };
    },
    walk: (a) => { walks.push(a.elevated === true); return new Promise<HostResult>((res) => { walking = { resolve: res, elevated: a.elevated === true }; }); },
    talk: async () => ({ result: 'refused', message: '' }), recall: async () => ({ result: 'refused', message: '' }), useGem: async () => ({ result: 'refused', message: '' }),
  };
  const travel = makeAgentTravel({ api: {} as unknown as AgentApi, nav: () => session, now: () => Date.now(), makeHost: (_api, h) => { hooks = h; return host; } });
  session.onLoginComplete();
  const tick = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
  return {
    session, said, walks, tick,
    hooks: (): AgentTravelHostHooks => hooks!,
    uses: (): number => used,
    starts: (): number => sent.filter((b) => b[8] === NavOp.Start).length,
    at: (p: WatchPos) => { place = { ...p }; },
    pin: async (pin: TrackerPin | null) => { tracker.apply(trackerMsg(pin, ++trackerSeq)); await tick(100); },
    say,
    /** The walk in progress ends, the body at `p`. */
    async walked(p: WatchPos, result: HostResult['result'] = 'ok'): Promise<void> { place = { ...p }; walking!.resolve({ result, message: result }); walking = null; await tick(500); },
    /** Starts a trip and takes it through both portals, up to the final walk in progress. */
    async toTheWalk(opts: AgentTravelOptions = {}): Promise<{ out: TravelOutcome | null }> {
      const box: { out: TravelOutcome | null } = { out: null };
      void travel(0, opts).then((o) => { box.out = o; });
      await tick();
      if (mode === 'today') say(0, 'pending');
      say(0);
      await tick(8000);
      return box;
    },
  };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1000); });
afterEach(() => { vi.useRealTimers(); });

describe('a trip whose walks fought', () => {
  it('carries each fight\'s line, and the monsters killed, in its outcome', async () => {
    const r = rig('once');
    const trip = await r.toTheWalk();
    const foe = { guid: 0x80000001, name: 'Blocker', dist: 1.2 };
    r.hooks().onCleared('first', { foe: { ...foe, wcid: 4711 }, end: 'died', corpse: 0x91 });
    r.hooks().onCleared('second', { foe, end: 'gone' });
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived', cleared: ['first', 'second'], killed: [{ guid: foe.guid, name: foe.name, wcid: 4711, corpse: 0x91 }] });
  });
});

describe.each(['once', 'today'] as const)('a two-portal trip, server answers %s', (mode) => {
  it('both portals, then the walk onto the target: arrived, one request, nothing said', async () => {
    const r = rig(mode);
    const trip = await r.toTheWalk();
    expect([trip.out, r.walks.length]).toEqual([null, 1]);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
    expect([r.starts(), r.said]).toEqual([1, []]);
    expect(r.session.store.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.Arrived });
  });

  it('standing 4 m from the target mid-walk is not arrival: only the trip\'s own walk ends it', async () => {
    const r = rig(mode);
    const trip = await r.toTheWalk();
    r.at({ ...target, x: target.x + 4 });
    await r.tick(2000);
    expect([trip.out, r.session.store.state.kind]).toEqual([null, 'route']);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('a walk that ends on the floor below goes on up the stairs', async () => {
    const r = rig(mode);
    const trip = await r.toTheWalk();
    await r.walked(below);
    expect([trip.out, r.walks]).toEqual([null, [false, true]]);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });
});

describe('Dryreach: today\'s server says Arrived while the character stands on the floor below', () => {
  it('nothing it says ends the trip: the walk goes on and arrives by itself', async () => {
    const r = rig('today');
    const trip = await r.toTheWalk();
    r.at(below);
    r.say(0, 'cleared_arrived', NavClearReason.Arrived);
    r.say(0, 'cleared_arrived', NavClearReason.Stopped);
    r.say(1, 'snapshot');
    await r.tick(3000);
    expect([trip.out, r.walks.length, r.session.store.state.kind]).toEqual([null, 1, 'route']);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });
});

describe('a target the caller set itself (/test navto)', () => {
  const elsewhere: WatchPos = { cell: 0x30300001, x: 50, y: 50, z: 0 };

  it('the quest\'s own pin elsewhere, moving, in another realm or vanishing changes nothing: the trip goes to the set target', async () => {
    const r = rig('once');
    await r.pin(questPin(elsewhere));
    const trip = await r.toTheWalk({ testTarget: true });
    r.at(somewhere); // nowhere near the target: without the flag a vanished pin would end the trip here
    await r.pin(questPin({ ...elsewhere, x: 90 }));
    await r.tick(5000);
    await r.pin(questPin(elsewhere, true));
    await r.pin(null);
    await r.tick(5000);
    expect([trip.out, r.starts()]).toEqual([null, 1]);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('control, no flag: the pin moving asks again', async () => {
    const r = rig('once');
    await r.pin(questPin(elsewhere));
    await r.toTheWalk();
    await r.pin(questPin({ ...elsewhere, x: 90 }));
    await r.tick(5000);
    expect(r.starts()).toBe(2);
  });

  it('control, no flag: the pin vanishing ends the trip', async () => {
    const r = rig('once');
    await r.pin(questPin(elsewhere));
    const trip = await r.toTheWalk();
    r.at(somewhere); // nowhere near the target: a vanished pin is then a lost target
    await r.pin(null);
    await r.tick(5000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'targetgone' });
  });

  it('the flag goes with its trip: the next one reads the pin again', async () => {
    const r = rig('once');
    await r.pin(questPin(elsewhere));
    const trip = await r.toTheWalk({ testTarget: true });
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
    r.at(somewhere);
    r.session.feed.startNav(0, 'questDirections');
    r.say(0);
    await r.pin(null);
    expect(r.session.store.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.TargetGone });
  });
});

describe('when the trip goes wrong, the follower waits for the new route', () => {
  it('a wrong teleport: a new route is asked for and followed to the target', async () => {
    const r = rig('once', [somewhere]);
    const trip = await r.toTheWalk();
    expect([trip.out, r.starts(), r.walks.length]).toEqual([null, 2, 0]);
    r.say(0);
    await r.tick(8000);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('no answer to the new request: the trip fails and says so', async () => {
    const r = rig('once', [somewhere]);
    const trip = await r.toTheWalk();
    await r.tick(30_000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'noroute', detail: 'no answer: the server did not answer the route request' });
  });

  it('a portal refused twice ends the trip with its reason, after one new route', async () => {
    const r = rig('once', ['refused', 'refused']);
    const trip = await r.toTheWalk();
    expect([trip.out, r.starts()]).toEqual([null, 2]);
    r.say(0);
    await r.tick(8000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'portal', detail: 'step 1 was refused again after a new route: You are too low level' });
    expect(r.uses()).toBe(2);
  });

  it('a Start of a target whose answer is still awaited joins it instead of reporting busy', async () => {
    const r = rig('once');
    r.session.feed.startNav(0, 'questDirections');
    const trip = await r.toTheWalk();
    expect([trip.out, r.starts()]).toEqual([null, 1]);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });
});

describe('a target on another floor is arrived at within its own use range', () => {
  it.each(['ok', 'elevated'] as const)('an item there within its use range: the walk that ends %s below has arrived', async (result) => {
    const r = rig('once', [], 12);
    const trip = await r.toTheWalk();
    await r.walked(below, result);
    expect([trip.out?.result, r.walks.length]).toEqual(['arrived', 1]);
  });

  // 9 m straight up is 10.9 m as a use is measured (cylinders, edge to edge), so a radius of 10 is out of range.
  it('an item there out of its use range does not: the walk goes on up', async () => {
    const r = rig('once', [], 10);
    const trip = await r.toTheWalk();
    await r.walked(below);
    expect([trip.out, r.walks]).toEqual([null, [false, true]]);
    await r.walked(below, 'elevated');
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'elevated-goal' });
  });

  it('no object in view: the floor alone decides', async () => {
    const r = rig('once');
    const trip = await r.toTheWalk();
    await r.walked(below);
    expect([trip.out, r.walks]).toEqual([null, [false, true]]);
    await r.walked(target);
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });
});

describe('a trip whose world goes away', () => {
  it('a portal that never leaves portal space fails after the portal wait, not before', async () => {
    const r = rig('once', ['stuck']);
    const trip = await r.toTheWalk();
    await r.tick(DEFAULT_TRAVEL_LIMITS.portalWaitMs - 10_000);
    expect(trip.out).toBeNull();
    await r.tick(15_000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout', detail: 'still in portal space 280 s after a jump' });
  });

  it('the limit is longer than the client may hold portal space over a load', () => {
    expect(DEFAULT_TRAVEL_LIMITS.portalWaitMs).toBeGreaterThan(DEFAULT_GATE_MAX_HOLD_MS + TELEPORT_ANIM_WARM_HOLD_MAX_TIME * 1000);
  });

  it('a disconnect ends the trip at once and says the connection was lost', async () => {
    const r = rig('once');
    const trip = await r.toTheWalk();
    r.session.onConnectionEvent({ type: 'disconnected' });
    await r.tick(5000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stopped', detail: 'the connection was lost: the session ended' });
  });
});

