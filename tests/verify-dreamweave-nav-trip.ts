/**
 * Nav-to trips through the whole client session (wireNav): the wire, the real pin and quest tracker stores, the player's place and
 * the server's teleport, against a server that answers once and against today's server. Simulated clock only. The rules
 * themselves are in verify-dreamweave-nav-watch.ts; this file is about each input being connected.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NAV_ROUTE, NavClearReason, NavOp, NavStepFlag, parseNavRoute } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { TeleportHandoff, navPositionReader, type ServerTeleport } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import { MovementSync, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import type { WatchPos } from '../packages/renderer/src/dreamweave/nav/navWatch.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import type { QuestTrackerUpdate, TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestDirections } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { navClearedText } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): Uint8Array => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return fromHex(m[2]!);
  }
  throw new Error(`golden line ${name} missing`);
};

// The golden route: a recall into a dungeon, a portal out to Holtburg, and a walk to a pin.
const golden = parseNavRoute(goldenLine('snapshot'));
if (!golden.ok) throw new Error('golden snapshot does not parse');
const [recall, portal, walkStep] = golden.msg.steps as [typeof golden.msg.steps[0], typeof golden.msg.steps[0], typeof golden.msg.steps[0]];
const dungeonLanding: WatchPos = { cell: recall.toCell, x: recall.toX, y: recall.toY, z: recall.toZ };
const townLanding: WatchPos = { cell: portal.toCell, x: portal.toX, y: portal.toY, z: portal.toZ };
const target: WatchPos = { cell: walkStep.cell, x: walkStep.x, y: walkStep.y, z: walkStep.z };
const somewhere: WatchPos = { cell: 0x20200001, x: 10, y: 10, z: 0 };

const pinEntry = (at: WatchPos, flags = 0, slot = 2): PinEntry => ({ slot, flags, cellId: at.cell, x: at.x, y: at.y, z: at.z, realmId: 1, label: 'Pin 2', place: '' });
const questPin = (at: WatchPos): TrackerPin => ({ mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: at.cell, x: at.x, y: at.y, z: at.z, realmId: 1, label: 'Greeter', place: '' });
const trackerMsg = (pin: TrackerPin | null, n = 0): QuestTrackerUpdate => ({
  version: 6, kind: 'tracker', serverNowUnix: 1000 + n, steps: [], pin, subSteps: null,
  quest: {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: 'Q', title: 'Q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
  },
});

/** The client's body standing at `at`, as main.ts's syncPositionNow would name it: world metres, and the env cell only indoors. */
const bodyAt = (at: WatchPos, inDungeon = false): PlayerPosition => {
  const indoors = (at.cell & 0xffff) >= 0x100;
  return {
    worldX: ((at.cell >>> 24) & 0xff) * 192 + at.x, worldZ: ((at.cell >>> 16) & 0xff) * 192 + at.y, groundY: at.z, playerYaw: 0,
    landblock: inDungeon ? at.cell : 0, localX: 0, localY: 0, localZ: 0,
    inDungeon, surfaceCell: indoors && !inDungeon ? at.cell : 0, onGround: true,
  };
};
const teleportTo = (at: WatchPos): ServerTeleport => ({ landblock: at.cell, x: at.x, y: at.y, z: at.z, rw: 1, rx: 0, ry: 0, rz: 0 });
const movement = new MovementSync({ sendMessage: () => {} }, () => 1);

/** A session with a clock, a player and a server that says only what the test makes it say. */
function rig() {
  let now = 1000;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const sent: Uint8Array[] = [];
  const said: string[] = [];
  const pins = new PinStore();
  const tracker = new QuestTrackerStore(() => now);
  let place: WatchPos | null = { ...somewhere };
  const placed: ServerTeleport[] = [];
  const teleports = new TeleportHandoff((d) => { placed.push(d); });
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {}, say: (t) => { said.push(t); },
    // The real position reader and the real MovementSync frame: only the body's world coordinates are the test's.
    body: { inWorld: () => place !== null, movement: () => movement, position: () => bodyAt(place!, (place!.cell & 0xffff) >= 0x100) },
    teleports,
    pins, tracker,
    now: () => now,
    after: (fn, ms) => { const e = { at: now + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
    every: (fn, ms) => {
      let cancelled = false;
      const next = (at: number): void => { timers.push({ at, fn: () => { if (cancelled) return; next(at + ms); fn(); }, live: true }); };
      next(now + ms);
      return () => { cancelled = true; };
    },
  });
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
  /** The golden message as a server would send it: for `indicator`, at `current`, echoing `id` (0: today's server). */
  const say = (name: string, over: { indicator?: number; current?: number; id?: number; reason?: number; firstRealm?: number } = {}): void => {
    const b = Uint8Array.from(goldenLine(name));
    const req = sent[sent.length - 1]!;
    b[5] = over.indicator ?? req[9]!;
    b[12] = over.current ?? 0;
    if (over.reason !== undefined) b[13] = over.reason;
    // The first entry begins after the 16-byte header and its own 2-byte length; the realm is 18 bytes in.
    if (over.firstRealm !== undefined) { b[36] = over.firstRealm & 255; b[37] = over.firstRealm >> 8; }
    const id = over.id ?? (req[10]! | (req[11]! << 8));
    b[14] = id & 255; b[15] = id >> 8;
    route(b);
  };
  session.onLoginComplete();
  const starts = (): number => sent.filter((b) => b[8] === NavOp.Start).length;
  return {
    session, sent, said, pins, tracker, pass, say, starts, teleports, placed,
    go: (at: WatchPos | null) => { place = at ? { ...at } : null; },
    /** The server's teleport: the message, the tunnel, then the new area on screen. */
    teleport(to: WatchPos, tunnelMs = 1000): void {
      place = null;
      teleports.take(teleportTo(to), true);
      pass(tunnelMs);
      place = { ...to };
      pass(2000);
    },
    setPins: (...entries: PinEntry[]) => pins.apply({ kind: 'snapshot', serverNowUnix: 0, entries }),
    get state() { return session.store.state; },
    get current() { const s = session.store.state; return s.kind === 'route' ? s.current : -1; },
  };
}

describe('nav trip: a server that answers once', () => {
  it('the client walks the whole route through, and asks only once', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    expect(r.current).toBe(0);
    r.teleport(dungeonLanding);
    expect(r.current).toBe(1);
    r.teleport(townLanding);
    expect(r.current).toBe(2);
    r.go({ ...target, x: target.x + 8 });
    r.pass(1000);
    expect(r.state.kind).toBe('route');
    r.go(target);
    r.pass(250);
    expect(r.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived });
    r.pass(60_000);
    expect([r.starts(), r.said]).toEqual([1, []]);
  });

  it('looking at a player who changes nothing publishes nothing and sends nothing', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    const { version } = r.session.store;
    const state = r.state;
    r.pass(60_000);
    expect([r.session.store.version, r.sent.length]).toEqual([version, 2]);
    expect(r.state).toBe(state);
  });
});

describe('nav trip: the target\'s spot in the other copy of a place', () => {
  // The first step is taken in realm 7, the walk to the target in the golden route's own realm.
  const crossing = { firstRealm: 7 };

  it('pressing Directions on the spot shows the way out, asks nothing more and never says "arrived"', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.go(target);
    r.session.feed.startNav(2);
    r.say('snapshot', crossing);
    expect(r.state).toMatchObject({ kind: 'route', current: 0 });
    const { version } = r.session.store;
    r.pass(60_000);
    expect([r.state.kind, r.starts(), r.session.store.version, r.said]).toEqual(['route', 1, version, []]);
  });

  it('a second trip to a spot the player has since left is judged from where they stand, not from the last arrival', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.go(target);
    r.pass(250);
    expect(r.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.Arrived });
    r.go(somewhere);
    r.pass(5000);
    r.session.feed.startNav(2);
    r.say('snapshot', crossing);
    r.pass(3000);
    r.go(target);
    r.pass(250);
    expect([r.state.kind, r.starts()]).toEqual(['pending', 3]);
    r.say('snapshot'); // the server: this copy counts too
    r.pass(250);
    expect(r.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.Arrived });
  });
});

describe('nav trip: today\'s server, with everything it says', () => {
  it('its Pending, step advances, replan, Arrived and Stopped are all ignored', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('pending', { id: 0 });
    r.say('snapshot', { id: 0 });
    expect(r.current).toBe(0);
    r.teleport(dungeonLanding);
    r.say('snapshot', { id: 0, current: 1 });
    expect(r.current).toBe(1);
    r.say('pending', { id: 0 });
    r.say('snapshot', { id: 0 });
    expect(r.current).toBe(1);
    r.teleport(townLanding);
    r.say('snapshot', { id: 0, current: 2 });
    r.say('cleared_arrived', { id: 0 });
    r.say('cleared_arrived', { id: 0, reason: NavClearReason.Stopped });
    expect(r.current).toBe(2);
    r.go(target);
    r.pass(250);
    expect(r.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived });
    expect(r.starts()).toBe(1);
  });

  it('it says "target gone" in chat itself, so the client does not', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot', { id: 0 });
    r.setPins();
    expect([r.state.kind, r.said]).toEqual(['cleared', []]);
  });
});

describe('nav trip: what the client judges by', () => {
  it('a landing before the new area is on screen asks only once it is', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.go(null);
    r.teleports.take(teleportTo(somewhere), true);
    expect(r.state).toEqual({ kind: 'pending', indicator: 2 });
    r.pass(30_000);
    expect(r.starts()).toBe(1);
    r.go(somewhere);
    r.pass(250);
    expect(r.starts()).toBe(2);
  });

  it('a long teleport inside a step\'s dungeon asks again, measured from where the player was last seen', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(dungeonLanding);
    // The current step is the portal out of the dungeon; the player is put down 150 m from where they stood.
    r.teleport({ ...dungeonLanding, x: dungeonLanding.x + 150 });
    expect(r.starts()).toBe(2);
  });

  it('a short one keeps the route', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(dungeonLanding);
    r.teleport({ ...dungeonLanding, x: dungeonLanding.x + 50 });
    expect([r.starts(), r.current]).toEqual([1, 1]);
  });

  it('the distance is from where the player walked to, not from where they last arrived', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(dungeonLanding);
    r.go({ ...dungeonLanding, x: dungeonLanding.x + 150 });
    r.pass(1000);
    r.teleport({ ...dungeonLanding, x: dungeonLanding.x + 190 });
    expect([r.starts(), r.current]).toEqual([1, 1]);
  });

  it('a stale answer after a teleport is dropped', () => {
    const r = rig();
    r.session.feed.startNav(2);
    const first = r.sent[r.sent.length - 1]!;
    const staleId = first[10]! | (first[11]! << 8);
    r.teleport(somewhere);
    expect(r.starts()).toBe(2);
    r.say('snapshot', { id: staleId });
    expect(r.state.kind).toBe('pending');
    r.say('snapshot');
    expect(r.state.kind).toBe('route');
  });

  it('a pin moved by hand asks again 2 s after it rests; another pin does not', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.pass(5000);
    r.setPins(pinEntry(target), pinEntry(somewhere, 0, 3));
    r.pass(5000);
    expect(r.starts()).toBe(1);
    r.setPins(pinEntry({ ...target, x: target.x + 40 }));
    r.pass(1750);
    expect(r.starts()).toBe(1);
    r.pass(250);
    expect(r.starts()).toBe(2);
  });

  it('a removed player pin ends the trip, said once: in the panel state, and in chat since its row is gone', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.setPins();
    expect(r.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.TargetGone });
    r.pass(30_000);
    expect(r.said).toEqual(['Target is gone.']);
  });

  it('a pin that clears itself 10 m out is arrival, not "target gone": the pin input carries the last place looked at', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.go({ ...target, x: target.x + 10 });
    r.pass(1000);
    r.setPins();
    expect(r.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived });
    expect(r.said).toEqual([]);
  });

  it('the quest pin that vanishes is told by the panel alone', () => {
    const r = rig();
    r.tracker.apply(trackerMsg(questPin(target)));
    r.session.feed.startNav(0);
    r.say('snapshot');
    r.tracker.apply(trackerMsg(null, 1));
    expect(r.state).toEqual({ kind: 'cleared', indicator: 0, reason: NavClearReason.TargetGone });
    expect(r.said).toEqual([]);
  });

  it('a quest pin that moves asks again', () => {
    const r = rig();
    r.tracker.apply(trackerMsg(questPin(target)));
    r.session.feed.startNav(0);
    r.say('snapshot');
    r.tracker.apply(trackerMsg(questPin({ ...target, x: target.x + 40 }), 1));
    r.pass(2250);
    expect(r.starts()).toBe(2);
  });

  it('a new tracker message while a step is quest-gated asks once; other store changes do not', () => {
    const r = rig();
    r.tracker.apply(trackerMsg(questPin(target)));
    r.session.feed.startNav(0);
    // The golden route with its portal (the second entry) quest-gated.
    const b = Uint8Array.from(goldenLine('snapshot'));
    const second = 16 + 2 + (b[16]! | (b[17]! << 8));
    b[second + 2 + 1] = b[second + 2 + 1]! | NavStepFlag.Locked;
    const req = r.sent[r.sent.length - 1]!;
    b[5] = 0; b[12] = 0; b[14] = req[10]!; b[15] = req[11]!;
    r.session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload: b } });
    r.pass(5000);
    r.tracker.apply({ version: 6, kind: 'log', serverNowUnix: 1, page: 0, pages: 1, entries: [] });
    expect(r.starts()).toBe(1);
    r.tracker.apply(trackerMsg(questPin(target), 2));
    r.pass(250);
    expect(r.starts()).toBe(2);
  });

  it('a pin in another realm after the last jump asks again', () => {
    const r = rig();
    r.setPins(pinEntry(target, PinFlag.OtherRealm));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(dungeonLanding);
    r.teleport(townLanding);
    r.pass(3000);
    expect(r.starts()).toBe(2);
  });
});

describe('nav trip: session and buttons', () => {
  it('logout and login: nothing is asked, said or kept, and the emptied pin store is not a vanished pin', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.session.teardown();
    r.pins.clear();
    r.tracker.clear();
    r.session.onLoginComplete();
    r.setPins(pinEntry(target));
    r.pass(60_000);
    expect([r.state.kind, r.starts(), r.said]).toEqual(['none', 1, []]);
    r.session.feed.startNav(2);
    r.say('snapshot');
    expect(r.state.kind).toBe('route');
  });

  it('a disconnect mid-trip does the same', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.session.onConnectionEvent({ type: 'disconnected' });
    r.pass(60_000);
    expect([r.state.kind, r.starts()]).toEqual(['none', 1]);
  });

  it('pressing Directions twice stops the trip, and a third press asks anew', () => {
    const r = rig();
    const directions = new QuestDirections({
      nav: () => r.session.store.state, start: () => r.session.feed.startNav(0, 'questDirections'), stop: () => { r.session.feed.stopNav('questDirections'); },
      now: () => 0, tripRunning: () => false,
    });
    directions.toggle('Q', 0);
    expect([directions.active, r.state.kind]).toEqual([true, 'pending']);
    directions.toggle('Q', 0);
    directions.sync('Q', 0);
    expect([directions.active, r.starts()]).toEqual([false, 1]);
    expect(r.state).toEqual({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    directions.toggle('Q', 0);
    directions.sync('Q', 0);
    expect([directions.active, r.state.kind, r.starts()]).toEqual([true, 'pending', 2]);
    // The answer to the first press is stale now.
    const first = r.sent[1]!;
    r.say('snapshot', { id: first[10]! | (first[11]! << 8) });
    expect(r.state.kind).toBe('pending');
  });

  it('a route nobody answers is shown as such, under its row', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.pass(20_000);
    const s = r.state;
    expect(s.kind === 'cleared' && navClearedText(s.reason)).toBe('No answer from the server. Press Directions to try again.');
  });

  it('a refusal for not ready that lasts reads as such', () => {
    expect([navClearedText(NavClearReason.NotReady), navClearedText(NavClearReason.TooSoon), navClearedText(200)]).toEqual([
      'The route planner is not ready. Press Directions to try again.', 'The route planner is not ready. Press Directions to try again.',
      'Route lost. Press Directions to try again.',
    ]);
  });
});

describe('nav trip: what main.ts hands the watch (navHost.ts)', () => {
  const read = (pos: PlayerPosition, inWorld = true, sync: MovementSync | null = movement): WatchPos | null => {
    const out: WatchPos = { cell: 0, x: 0, y: 0, z: 0 };
    return navPositionReader({ inWorld: () => inWorld, movement: () => sync, position: () => pos })(out) ? out : null;
  };
  const rounded = (p: WatchPos | null) => p && { cell: p.cell, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, z: p.z };

  it('outdoors (no env cell): the land cell under the body and landblock-local metres', () => {
    expect(rounded(read(bodyAt({ cell: 0xa9b40000, x: 30, y: 100, z: 12 })))).toEqual({ cell: 0xa9b4000d, x: 30, y: 100, z: 12 });
  });

  it('in a building and in a dungeon: the env cell, local to its own landblock', () => {
    const inside: WatchPos = { cell: 0xa9b40102, x: 30, y: 100, z: 14 };
    expect(rounded(read(bodyAt(inside)))).toEqual(inside);
    const down: WatchPos = { cell: 0x01e2010a, x: 70, y: -40, z: -6 };
    expect(rounded(read(bodyAt(down, true)))).toEqual(down);
  });

  it('across a landblock edge the landblock changes and x starts again', () => {
    const lb = 0xa9b4;
    const west = read(bodyAt({ cell: (lb << 16) >>> 0, x: 191.5, y: 5, z: 0 }))!;
    const east = read(bodyAt({ cell: (lb << 16) >>> 0, x: 192.5, y: 5, z: 0 }))!;
    expect([west.cell >>> 16, east.cell >>> 16]).toEqual([0xa9b4, 0xaab4]);
    expect([Math.round(west.x * 10), Math.round(east.x * 10)]).toEqual([1915, 5]);
  });

  it('nothing to report: not in the world, no movement sync, a dungeon with no cell', () => {
    const pos = bodyAt({ cell: 0xa9b40000, x: 30, y: 100, z: 12 });
    expect([read(pos, false), read(pos, true, null), read({ ...pos, inDungeon: true, landblock: 0 })]).toEqual([null, null, null]);
  });

  it('a teleport places the player and then tells the watch, with the message\'s own values; a forced correction does neither', () => {
    const order: unknown[] = [];
    const handoff = new TeleportHandoff((d) => { order.push(['place', d.landblock]); });
    handoff.listen((d) => { order.push(['nav', d.landblock, d.x, d.y, d.z]); });
    expect(handoff.take(teleportTo(somewhere), false)).toBe(false);
    expect(order).toEqual([]);
    expect(handoff.take(teleportTo(somewhere), true)).toBe(true);
    expect(order).toEqual([['place', somewhere.cell], ['nav', somewhere.cell, somewhere.x, somewhere.y, somewhere.z]]);
  });

  it('a forced correction during a trip is not a landing: nothing is asked again', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleports.take(teleportTo(somewhere), false);
    r.pass(60_000);
    expect([r.starts(), r.current, r.placed]).toEqual([1, 0, []]);
  });

  it('outdoors, a wrong teleport is asked again once the player is on screen', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(somewhere); // open country: not where the recall lands
    r.pass(5000);
    expect(r.starts()).toBe(2);
  });

  it('outdoors, walking onto the target is arrival', () => {
    const r = rig();
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.teleport(dungeonLanding);
    r.teleport(townLanding);
    expect((target.cell & 0xffff) < 0x100).toBe(true); // the case that matters: no env cell
    r.go(target);
    r.pass(250);
    expect(r.state.kind).toBe('cleared');
  });

  it('a pin that clears 10 m out is judged from where the player is, though no position was fed since', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot');
    r.go({ ...target, x: target.x + 10 });
    r.setPins(); // before the next look
    expect(r.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived });
  });

  it('a quest pin in another realm is not arrived at by standing on its place', () => {
    const r = rig();
    r.tracker.apply(trackerMsg({ ...questPin(target), otherRealm: true }));
    r.session.feed.startNav(0);
    r.say('snapshot', { indicator: 0 });
    r.teleport(dungeonLanding);
    r.teleport(townLanding);
    r.go(target);
    r.pass(1000);
    expect(r.state.kind).not.toBe('cleared');
  });

  it('a quest step that moves on to a step with no place ends the trip quietly', () => {
    const r = rig();
    r.tracker.apply(trackerMsg(questPin(target)));
    r.session.feed.startNav(0);
    r.say('snapshot', { indicator: 0 });
    const next = trackerMsg(null, 1) as Extract<QuestTrackerUpdate, { kind: 'tracker' }>;
    r.tracker.apply({ ...next, quest: { ...next.quest, currentStep: 1 } });
    expect(r.state).toEqual({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    expect(r.said).toEqual([]);
  });

  it('the same step\'s pin vanishing is still a lost target', () => {
    const r = rig();
    r.tracker.apply(trackerMsg(questPin(target)));
    r.session.feed.startNav(0);
    r.say('snapshot', { indicator: 0 });
    r.tracker.apply(trackerMsg(null, 1));
    expect(r.state).toEqual({ kind: 'cleared', indicator: 0, reason: NavClearReason.TargetGone });
  });

  it('after a reconnect to a server that does not echo ids, a gone target is not told in chat on the old server\'s word', () => {
    const r = rig();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot'); // this server echoes the request id
    r.session.teardown();
    r.session.onLoginComplete();
    r.setPins(pinEntry(target));
    r.session.feed.startNav(2);
    r.say('snapshot', { id: 0 });
    r.setPins();
    expect(r.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.TargetGone });
    expect(r.said).toEqual([]);
  });
});
