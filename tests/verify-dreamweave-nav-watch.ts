/**
 * Nav-to trip watch (navWatch.ts): the client-side judge of a trip. Simulated clock only.
 *
 * The first two blocks port the server's NavProgressTests and NavInDungeonHopTests (ACE Source/ACE.Server.Tests/Nav/ at 58a40600),
 * each `it` named after its server case. Where the client differs on purpose, the test says so. Two server cases are not here
 * because they test the server's own measure and setting: TheAcademyHop_Is24Metres..., and WithTheHopRuleSwitchedOff_....
 */
import { describe, expect, it } from 'vitest';
import {
  CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST, MAX_REQUEST_ID, NOTE_NOT_READY, NOTE_NO_ANSWER, NOTE_ROUTE_LOST, NOTE_TARGET_GONE,
  initialWatchState, watchStep,
  type WatchInput, type WatchPin, type WatchPos, type WatchRequest, type WatchResult, type WatchState,
} from '../packages/renderer/src/dreamweave/nav/navWatch.js';
import { NavClearReason, NavStepFlag, NavStepKind, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';

/** An outdoor place from global metres (the server test kit's Outdoor). */
const outdoor = (gx: number, gy: number, z = 0): WatchPos => {
  const bx = Math.floor(gx / 192);
  const by = Math.floor(gy / 192);
  return { cell: ((bx << 24) | (by << 16) | 1) >>> 0, x: gx - bx * 192, y: gy - by * 192, z };
};
/** A place in a dungeon landblock. */
const indoor = (lb: number, x: number, y: number, z = 0, cell = 0x0100): WatchPos => ({ cell: ((lb << 16) | cell) >>> 0, x, y, z });
const isDungeon = (p: WatchPos): boolean => (p.cell & 0xffff) >= 0x100;

const step = (kind: NavStepKind, at: WatchPos, to: WatchPos | null, flags: number): NavStep => ({
  kind, flags, cell: at.cell, x: at.x, y: at.y, z: at.z, realm: 0, distance: 0,
  toCell: to?.cell ?? 0, toX: to?.x ?? 0, toY: to?.y ?? 0, toZ: to?.z ?? 0, label: '',
});
/** A jump step, its Indoor and ToIndoor flags set as the planner sets them. */
const jump = (at: WatchPos, to: WatchPos, kind = NavStepKind.Portal, extra = 0): NavStep =>
  step(kind, at, to, (isDungeon(at) ? NavStepFlag.Indoor : 0) | (isDungeon(to) ? NavStepFlag.ToIndoor : 0) | extra);
const walk = (target: WatchPos): NavStep => step(NavStepKind.Walk, target, null, isDungeon(target) ? NavStepFlag.Indoor : 0);

type Event = WatchInput extends infer I ? (I extends WatchInput ? Omit<I, 'now'> : never) : never;

/** The host: it owns the clock and keeps everything the watch asked for. */
class Sim {
  state: WatchState = initialWatchState();
  now = 0;
  sent: Array<WatchRequest & { at: number }> = [];
  notes: string[] = [];
  failedSteps = 0;

  feed(e: Event): WatchResult {
    const r = watchStep(this.state, { ...e, now: this.now } as WatchInput);
    this.state = r.state;
    if (r.send) this.sent.push({ ...r.send, at: this.now });
    if (r.note) this.notes.push(r.note);
    if (r.stepFailed) this.failedSteps++;
    return r;
  }

  /** Lets time pass, ticking every 100 ms. */
  pass(ms: number): void {
    const until = this.now + ms;
    while (this.now < until) {
      this.now = Math.min(until, this.now + 100);
      this.feed({ type: 'tick' });
    }
  }

  get last(): WatchRequest & { at: number } { return this.sent[this.sent.length - 1]!; }
  get route() { return this.state.route; }
  get current(): number { return this.route.kind === 'route' ? this.route.current : -1; }

  from: WatchPos | null = null;

  start(opts: { autoPlay?: boolean; pin?: WatchPin | null; indicator?: number } = {}): void {
    this.feed({ type: 'start', indicator: opts.indicator ?? 1, autoPlay: opts.autoPlay ?? false, ...(opts.pin !== undefined ? { pin: opts.pin } : {}) });
  }

  answer(msg: Partial<NavRouteMsg>, requestId = this.last.requestId): void {
    this.feed({ type: 'answer', requestId, msg: { kind: 'snapshot', indicator: 1, serverNowUnix: 0, current: 0, reason: 0, requestId, steps: [], ...msg } });
  }

  snapshot(steps: NavStep[], requestId?: number): void { this.answer({ steps }, requestId); }
  cleared(reason: number, requestId?: number): void { this.answer({ kind: 'cleared', reason }, requestId); }
  position(at: WatchPos): void { this.feed({ type: 'position', at }); }
  landing(at: WatchPos): void { this.feed({ type: 'landing', at }); }
  pin(pin: WatchPin | null, indicator = 1): void { this.feed({ type: 'pin', indicator, pin }); }
}

/** A trip with this route held. */
function held(steps: NavStep[], opts: Parameters<Sim['start']>[0] = {}): Sim {
  const s = new Sim();
  s.start(opts);
  s.snapshot(steps);
  return s;
}

/** A teleport that is shown on screen, then long enough for any ask it wants. */
function teleport(s: Sim, to: WatchPos): void {
  s.landing(to);
  s.position(to);
  s.pass(2000);
}

const asked = (s: Sim): number => s.sent.length - 1;
const pinAt = (p: WatchPos, otherRealm = false): WatchPin => ({ ...p, otherRealm });

// An outdoor portal 100 m from the player that lands 3 km away, 30 m short of the target.
const start = outdoor(10000, 10000);
const portalAt = outdoor(10100, 10000);
const landing = outdoor(13000, 10000);
const target = outdoor(13030, 10000);
const jumpRoute = (): NavStep[] => [jump(portalAt, landing), walk(target)];
const elsewhere = outdoor(60000, 40000);

describe('ported NavProgressTests', () => {
  it('Outdoor_to_outdoor_jump_advances', () => {
    for (const [at, advances] of [[landing, true], [outdoor(13049, 10000), true], [outdoor(13060, 10000), false]] as const) {
      const s = held(jumpRoute());
      teleport(s, at);
      expect([s.current === 1, asked(s)]).toEqual([advances, advances ? 0 : 1]);
    }
  });

  it('Walking_toward_a_jump_changes_nothing', () => {
    const s = held(jumpRoute());
    for (const at of [start, outdoor(10060, 10000), portalAt]) s.position(at);
    s.pass(5000);
    expect([s.current, asked(s)]).toEqual([0, 0]);
  });

  it('Offroute_teleport_replans', () => {
    for (const to of [elsewhere, indoor(0x0007, 70, -80)]) {
      const s = held(jumpRoute());
      teleport(s, to);
      expect(s.route).toEqual({ kind: 'pending', indicator: 1 });
      expect(s.last.reason).toBe('teleport');
    }
  });

  it('Teleport_on_the_final_walk_replans_unless_it_lands_at_the_target', () => {
    const off = held(jumpRoute());
    teleport(off, landing);
    teleport(off, elsewhere);
    expect(off.last.reason).toBe('teleport');

    const home = held(jumpRoute());
    teleport(home, landing);
    // Differs from the server on purpose: the client does not know in which realm it was put down, so it asks once.
    teleport(home, target);
    expect([asked(home), home.last.reason]).toEqual([1, 'wrong-realm']);
    home.snapshot([walk(target)]);
    home.position(target);
    expect(home.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
    home.pass(5000);
    expect(asked(home)).toBe(1);
  });

  it('Arrived_while_still_on_a_jump_step (5 m on the client, 10 m on the server)', () => {
    const s = held(jumpRoute());
    s.position(outdoor(13015, 10000));
    expect(s.current).toBe(0);
    s.position(outdoor(13025.5, 10000));
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('Arrived_at_10m (now 5 m on the map and under 2.5 m of height)', () => {
    const t = outdoor(10000, 10000);
    const arrives = (at: WatchPos, otherRealm = false): boolean => {
      const s = held([walk(t)], { pin: pinAt(t, otherRealm) });
      s.position(at);
      return s.route.kind === 'cleared';
    };
    expect(arrives(outdoor(10005, 10000))).toBe(true);
    expect(arrives(outdoor(10005.1, 10000))).toBe(false);
    expect(arrives(outdoor(10004, 10000, 2.4))).toBe(true);
    expect(arrives(outdoor(10004, 10000, 2.5))).toBe(false);
    expect(arrives(outdoor(10004, 10000, -8))).toBe(false);
    // The server's "1 m away in another realm's copy of the world": the client learns that from the pin.
    expect(arrives(outdoor(10001, 10000), true)).toBe(false);
  });

  it('Dungeon_landing_matches_on_the_space_alone', () => {
    const door = outdoor(10100, 10000);
    const route = (): NavStep[] => [jump(door, indoor(0xf001, 20, 20)), walk(indoor(0xf001, 100, 100))];

    const s = held(route());
    teleport(s, indoor(0xf001, 100, 20));
    expect([s.current, asked(s)]).toEqual([1, 0]);

    const other = held(route());
    teleport(other, indoor(0xf002, 20, 20));
    expect(other.last.reason).toBe('teleport');
  });

  it('Landing_in_the_wrong_realm_replans (through the pin flag: the client does not know its realm)', () => {
    const wrong = held(jumpRoute(), { pin: pinAt(target, true) });
    teleport(wrong, landing);
    wrong.pass(900);
    expect(asked(wrong)).toBe(0);
    wrong.pass(200);
    expect([wrong.last.reason, wrong.last.at]).toEqual(['wrong-realm', 3000]);

    // The right realm: the feed re-sends the pin without the flag before it is believed.
    const right = held(jumpRoute(), { pin: pinAt(target, true) });
    teleport(right, landing);
    right.pin(pinAt(target, false));
    right.pass(10_000);
    expect(asked(right)).toBe(0);
  });

  it('A_recall_followed_by_a_portal_advances_one_step_at_a_time', () => {
    const drop = outdoor(40000, 30000);
    const to = outdoor(13000, 10000);
    const s = held([jump(start, drop, NavStepKind.Recall, NavStepFlag.NoWaypoint), jump(drop, to), walk(to)]);
    teleport(s, drop);
    expect(s.current).toBe(1);
    // The portal lands on the target: that advance is also the arrival, said once the new area is on screen.
    s.landing(to);
    expect([s.route.kind, s.current]).toEqual(['route', 2]);
    s.position(to);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
    expect(asked(s)).toBe(0);
  });

  it('Teleport_threshold_is_100m_or_a_space_change: no longer applies, a teleport is the server message and a moved position is not one', () => {
    const s = held(jumpRoute());
    s.position(start);
    s.position(elsewhere);
    s.pass(5000);
    expect([s.current, asked(s)]).toEqual([0, 0]);
  });
});

// The Training Academy hop: a portal whose landing is 24 m away in the same dungeon.
const ACADEMY = 0x7202;
const hopAt = indoor(ACADEMY, 70, -40, 0, 0x0273);
const hopLands = indoor(ACADEMY, 50, -54, 1, 0x021e);
const smith = indoor(ACADEMY, 30, -60, 1, 0x01f6);
const near = (x: number, y: number, z = 1): WatchPos => indoor(ACADEMY, x, y, z, 0x0250);
const hopRoute = (): NavStep[] => [jump(hopAt, hopLands), walk(smith)];

describe('ported NavInDungeonHopTests', () => {
  it('StandingAtTheLandingAfterBeingAtThePortal_AdvancesTheRoute', () => {
    const s = held(hopRoute());
    s.position(hopAt);
    teleport(s, hopLands);
    expect([s.current, asked(s)]).toEqual([1, 0]);
  });

  it('NearTheLanding_AdvancesTheRoute_FarFromItDoesNot', () => {
    for (const [at, current] of [[near(52, -56), 1], [near(60, -54), 1], [near(80, -60), 0], [near(50, -54, 14), 0]] as const) {
      const s = held(hopRoute());
      teleport(s, at);
      expect([s.current, asked(s)]).toEqual([current, 0]);
    }
  });

  it('AFootWalk..., AMoveThatDidNotStartAtThePortal..., WalkingTowardThePortal..., ThereWasNoPreviousLook..., AlreadyStandingAtTheLanding...: no teleport message, nothing happens', () => {
    const moves = [
      [near(62, -46, 0), near(54, -52)], [near(90, -20, 0), hopLands], [near(90, -40, 0), near(80, -40, 0)],
      [hopLands], [near(51, -54), near(50, -54)],
    ];
    for (const path of moves) {
      const s = held(hopRoute());
      for (const at of path) s.position(at);
      s.pass(5000);
      expect([s.current, asked(s)]).toEqual([0, 0]);
    }
  });

  it('AHopShorterThanOneLooksWalking: now noticed, because the teleport is explicit', () => {
    const portal = near(70, -40, 0);
    const lands = near(66, -40, 0);
    const s = held([jump(portal, lands), walk(smith)]);
    teleport(s, lands);
    expect(s.current).toBe(1);
  });

  it('AnOutdoorStep_IsJudgedByTheOldRulesOnly: a short outdoor hop is noticed too', () => {
    const at = outdoor(10000, 10000);
    const lands = outdoor(10004, 10000);
    const s = held([jump(at, lands), walk(outdoor(10050, 10000))]);
    teleport(s, lands);
    expect(s.current).toBe(1);
  });

  it('TheFinalWalkStep_IsNeverAdvancedByTheHopRule: a hop inside the target dungeon keeps the route', () => {
    const s = held(hopRoute());
    teleport(s, hopLands);
    teleport(s, near(90, -20));
    expect([s.current, asked(s)]).toEqual([1, 0]);
    teleport(s, indoor(0x0007, 70, -80));
    expect(s.last.reason).toBe('teleport');
  });
});

describe('arrival', () => {
  // FacilityHubDryreach, 2026-12-22: 0.8 m apart on the map, 9 m below. The server said Arrived.
  const tower: WatchPos = { cell: 0xdb77001d, x: 81.14, y: 105.19, z: 47.06 };

  it('the Dryreach tower is not reached from below, and is on its floor', () => {
    const s = held([walk(tower)]);
    s.position({ cell: 0xdb77001d, x: 81.8, y: 105.7, z: 37.8 });
    expect(s.route.kind).toBe('route');
    s.position({ cell: 0xdb77001d, x: 81.8, y: 105.7, z: 47.06 });
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a dungeon target needs its landblock', () => {
    const t = indoor(0xf001, 10, 10);
    const s = held([walk(t)]);
    s.position(indoor(0xf101, 10 - 192, 10));
    expect(s.route.kind).toBe('route');
    s.position(t);
    expect(s.route.kind).toBe('cleared');
  });

  it('is off during an Auto Play trip, which arrives when the walker does', () => {
    const s = held([walk(target)], { autoPlay: true });
    s.position(target);
    expect(s.route.kind).toBe('route');
    s.feed({ type: 'walkArrived' });
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a walk that ends on an earlier step is not arrival, and the autoPlay input turns the on-foot rule back on', () => {
    const s = held(jumpRoute(), { autoPlay: true });
    s.feed({ type: 'walkArrived' });
    s.position(target);
    expect(s.route.kind).toBe('route');
    s.feed({ type: 'autoPlay', on: false });
    s.position(target);
    expect(s.route.kind).toBe('cleared');
  });

  it('a walk that ends in another realm asks again', () => {
    const s = held([walk(target)], { autoPlay: true, pin: pinAt(target, true) });
    s.pass(3000);
    s.feed({ type: 'walkArrived' });
    expect([s.last.reason, s.route.kind]).toEqual(['wrong-realm', 'pending']);
  });
});

describe('a place that exists in two realms at the same cell and point', () => {
  // The Drift Network (realm 1) and the Town Network (realm 0) share landblock 0x0007.
  const spot = indoor(0x0007, 60, -40);
  const nearSpot = indoor(0x0007, 63, -40);
  const hall = indoor(0x0007, 10, -40);
  const market = indoor(0x01f5, 20, -20);
  const inRealm = (s: NavStep, realm: number): NavStep => ({ ...s, realm });
  /** Out of realm 1 through the Marketplace, then to the spot in realm 0. */
  const outAndBack = (): NavStep[] => [inRealm(jump(spot, market, NavStepKind.Recall), 1), inRealm(jump(market, hall), 1), inRealm(walk(spot), 0)];

  it('standing at the spot in the other copy is not arrival, and the route stays', () => {
    const s = new Sim();
    s.position(spot);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    s.position(spot);
    s.position(nearSpot);
    s.pass(60_000);
    s.position(spot);
    expect([s.route.kind, s.current, asked(s), s.notes]).toEqual(['route', 0, 0, []]);
  });

  it('the same route arrives at the spot once it has crossed over', () => {
    const s = new Sim();
    s.position(spot);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    teleport(s, market);
    teleport(s, hall);
    expect([s.route.kind, s.current, asked(s)]).toEqual(['route', 2, 0]);
    s.position(nearSpot);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('reaching the spot on a route planned from elsewhere asks the server once: it says to cross over', () => {
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    s.pass(3000);
    s.position(nearSpot);
    expect([s.route.kind, asked(s), s.last.reason]).toEqual(['pending', 1, 'wrong-realm']);
    s.snapshot(outAndBack());
    s.position(spot);
    s.position(hall);
    s.position(spot);
    s.pass(60_000);
    expect([s.route.kind, asked(s), s.notes]).toEqual(['route', 1, []]);
  });

  it('or it says this copy counts too, and that is arrival', () => {
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    s.pass(3000);
    s.position(nearSpot);
    expect([s.route.kind, asked(s), s.last.reason]).toEqual(['pending', 1, 'wrong-realm']);
    s.snapshot([inRealm(walk(spot), 1)]);
    s.position(spot);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('the answer to an ask from the spot counts for the spot, though the player has walked out of reach of it by then', () => {
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    s.pass(3000);
    for (let i = 0; i < 8; i++) {
      s.position(nearSpot);
      s.pass(2000);
      s.position(hall);
      if (s.route.kind === 'pending') s.snapshot(outAndBack());
    }
    expect([s.route.kind, asked(s), s.notes]).toEqual(['route', 1, []]);
  });

  it('a portal off a route that never left the realm onto the spot asks too: it may have crossed over', () => {
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot([inRealm(walk(spot), 0)]);
    teleport(s, spot);
    expect([s.route.kind, asked(s), s.last.reason]).toEqual(['pending', 1, 'wrong-realm']);
    s.snapshot(outAndBack());
    s.position(spot);
    s.pass(60_000);
    expect([s.route.kind, asked(s)]).toEqual(['route', 1]);
  });

  it('a portal off the route onto the spot asks which copy it is, also when the route was planned at the spot', () => {
    const s = new Sim();
    s.position(spot);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    teleport(s, spot);
    expect([asked(s), s.last.reason]).toEqual([1, 'wrong-realm']);
    s.snapshot([inRealm(walk(spot), 0)]);
    s.position(nearSpot);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a quest pin that goes away beside the spot in the other copy is not arrival', () => {
    const gone = { kind: 'cleared', indicator: 0, reason: NavClearReason.TargetGone };
    const quest = (from: WatchPos): Sim => {
      const s = new Sim();
      s.position(from);
      s.start({ pin: pinAt(spot), indicator: 0 });
      s.answer({ steps: outAndBack(), indicator: 0 });
      return s;
    };
    const standing = quest(spot);
    standing.pin(null, 0);
    expect(standing.route).toEqual(gone);

    // While the server is being asked about the spot, it is not known to be the target.
    const asking = quest(hall);
    asking.position(nearSpot);
    expect(asking.route.kind).toBe('pending');
    asking.pin(null, 0);
    expect(asking.route).toEqual(gone);

    // No route held yet: the pin's own flag says it is in another realm.
    const waiting = new Sim();
    waiting.position(spot);
    waiting.start({ pin: pinAt(spot, true), indicator: 0 });
    waiting.pin(null, 0);
    expect(waiting.route).toEqual(gone);
  });

  it('a player pin that the server clears on reaching it is arrival, also while the spot is being asked about', () => {
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot([inRealm(walk(spot), 0)]);
    s.pass(3000);
    s.landing(spot);
    s.position(spot);
    expect(s.route.kind).toBe('pending');
    s.pin(null);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a pin moved while the spot is asked about: the answer for its new place is not an answer about that place', () => {
    const newSpot = indoor(0x0007, 90, -40);
    const s = new Sim();
    s.position(hall);
    s.start({ pin: pinAt(spot) });
    s.snapshot(outAndBack());
    s.pass(3000);
    s.position(nearSpot);
    s.cleared(NavClearReason.NotReady);
    s.pin(pinAt(newSpot));
    s.pass(2500);
    expect([asked(s), s.last.reason]).toEqual([2, 'pin-moved']);
    s.snapshot([inRealm(jump(spot, market, NavStepKind.Recall), 1), inRealm(walk(newSpot), 0)]);
    s.pass(3000);
    s.position(newSpot);
    expect([s.route.kind, asked(s), s.last.reason]).toEqual(['pending', 3, 'wrong-realm']);
  });
});

describe('the ask-again table', () => {
  it('unplanned teleport: asks once the arrival is on screen', () => {
    const s = held(jumpRoute());
    s.pass(5000);
    s.landing(elsewhere);
    s.pass(5000);
    expect(asked(s)).toBe(0);
    s.position(elsewhere);
    expect([asked(s), s.last.reason]).toEqual([1, 'teleport']);
  });

  it('teleported while waiting: that answer is dropped and it asks again', () => {
    const s = new Sim();
    s.start();
    const stale = s.last.requestId;
    s.pass(500);
    s.landing(elsewhere);
    s.snapshot(jumpRoute(), stale);
    expect(s.route.kind).toBe('pending');
    s.position(elsewhere);
    s.pass(2000);
    expect([asked(s), s.last.reason, s.last.at]).toEqual([1, 'teleport', 2000]);
    s.snapshot(jumpRoute(), stale);
    expect(s.route.kind).toBe('pending');
    s.snapshot(jumpRoute());
    expect(s.route.kind).toBe('route');
  });

  it('pin moved: asks after 2 s of no further change', () => {
    const s = held(jumpRoute(), { pin: pinAt(target) });
    s.pass(5000);
    s.pin(pinAt(outdoor(13100, 10000)));
    s.pass(1500);
    s.pin(pinAt(outdoor(13200, 10000)));
    s.pass(1000);
    s.pin(pinAt(outdoor(13200, 10000)));
    s.pass(900);
    expect([asked(s), s.route.kind]).toEqual([0, 'route']);
    s.pass(100);
    expect([asked(s), s.last.reason, s.last.at]).toEqual([1, 'pin-moved', 8500]);
  });

  it('pin moved and put back, another pin, or an unchanged re-send: nothing', () => {
    const s = held(jumpRoute(), { pin: pinAt(target) });
    s.pin(pinAt(target));
    s.pin(pinAt(elsewhere), 2);
    s.pin(pinAt(outdoor(13100, 10000)));
    s.pass(1000);
    s.pin(pinAt(target));
    s.pass(10_000);
    expect(asked(s)).toBe(0);
  });

  it('pin not known at the start: its first report is where it was, not a move', () => {
    const s = held(jumpRoute());
    s.pin(pinAt(target));
    s.pass(10_000);
    expect(asked(s)).toBe(0);
  });

  it('pin moved while waiting: asks after the answer', () => {
    const s = new Sim();
    s.start({ pin: pinAt(target) });
    s.pin(pinAt(elsewhere));
    s.pass(3000);
    expect(asked(s)).toBe(0);
    s.snapshot(jumpRoute());
    s.pass(100);
    expect([asked(s), s.last.reason]).toEqual([1, 'pin-moved']);
  });

  it('pin gone, within 25 m on its floor: arrived', () => {
    const s = held([walk(target)], { pin: pinAt(target) });
    s.position(outdoor(13055, 10000));
    s.pin(null);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
    expect(s.notes).toEqual([]);
  });

  it('pin gone, within 25 m but another floor: keeps the route, which still arrives', () => {
    const s = held([walk(target)], { pin: pinAt(target) });
    s.position({ ...outdoor(13010, 10000), z: -9 });
    s.pin(null);
    s.pass(5000);
    expect([s.route.kind, asked(s), s.notes]).toEqual(['route', 0, []]);
    s.position(target);
    expect(s.route.kind).toBe('cleared');
  });

  it('pin gone on an Auto Play trip near the target: keeps the route for the walker', () => {
    const s = held([walk(target)], { autoPlay: true, pin: pinAt(target) });
    s.position(outdoor(13040, 10000));
    s.pin(null);
    expect(s.route.kind).toBe('route');
  });

  it('pin gone, farther away: target is gone', () => {
    const s = held([walk(target)], { pin: pinAt(target) });
    s.position(outdoor(13056, 10000));
    s.pin(null);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.TargetGone });
    expect(s.notes).toEqual([NOTE_TARGET_GONE]);
  });

  it('tracker changed and a remaining step is Locked: at most once every 30 s, with one trailing ask', () => {
    const locked = (): NavStep[] => [jump(portalAt, landing, NavStepKind.Portal, NavStepFlag.Locked), walk(target)];
    const s = held(locked());
    s.pass(3000);
    s.feed({ type: 'tracker' });
    expect([asked(s), s.last.reason]).toEqual([1, 'quest-gate']);
    s.snapshot(locked());
    for (let i = 0; i < 4; i++) {
      s.pass(3000);
      s.feed({ type: 'tracker' });
    }
    expect([asked(s), s.route.kind]).toEqual([1, 'route']);
    s.pass(17_900);
    expect(asked(s)).toBe(1);
    s.pass(100);
    expect([asked(s), s.last.at]).toEqual([2, 33_000]);
    s.snapshot(locked());
    s.pass(60_000);
    expect(asked(s)).toBe(2);
  });

  it('a tracker change while a request is waiting is asked about after the answer', () => {
    const s = new Sim();
    s.start();
    s.feed({ type: 'tracker' });
    s.pass(3000);
    s.snapshot([jump(portalAt, landing, NavStepKind.Portal, NavStepFlag.Locked), walk(target)]);
    s.pass(100);
    expect([asked(s), s.last.reason]).toEqual([1, 'quest-gate']);
  });

  it('a busy tracker never ends the trip: those asks do not count toward 5 a minute', () => {
    const locked = (): NavStep[] => [jump(portalAt, landing, NavStepKind.Portal, NavStepFlag.Locked), walk(target)];
    const s = held(locked());
    s.pass(3000);
    s.feed({ type: 'tracker' });
    s.snapshot(locked());
    for (let i = 0; i < 5; i++) {
      teleport(s, elsewhere);
      s.snapshot(locked());
    }
    expect([asked(s), s.notes, s.route.kind]).toEqual([6, [], 'route']);
  });

  it('tracker changed with no Locked step left: nothing', () => {
    const s = held([jump(portalAt, landing, NavStepKind.Portal, NavStepFlag.Locked), walk(target)]);
    teleport(s, landing);
    s.feed({ type: 'tracker' });
    s.pass(5000);
    expect(asked(s)).toBe(0);
  });

  it('portal refused: asks once, then fails the step', () => {
    const s = held(jumpRoute(), { autoPlay: true });
    s.pass(3000);
    s.feed({ type: 'portalRefused' });
    expect([asked(s), s.last.reason, s.route.kind, s.failedSteps]).toEqual([1, 'portal-refused', 'pending', 0]);
    s.snapshot(jumpRoute());
    s.feed({ type: 'portalRefused' });
    s.pass(5000);
    expect([asked(s), s.failedSteps]).toEqual([1, 1]);
  });

  it.each([NavClearReason.NotReady, NavClearReason.TooSoon])('reason %i: retries every 2 s for up to 20 s, then says so', (reason) => {
    const s = new Sim();
    s.start();
    for (let i = 0; i < 30 && s.route.kind === 'pending'; i++) {
      s.cleared(reason);
      s.pass(2000);
    }
    expect(s.sent.map((q) => q.at)).toEqual([0, 2000, 4000, 6000, 8000, 10000, 12000, 14000, 16000, 18000, 20000]);
    expect(new Set(s.sent.map((q) => q.requestId)).size).toBe(11);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason });
    expect(s.notes).toEqual([NOTE_NOT_READY]);
  });

  it('a retry that succeeds ends the chain', () => {
    const s = new Sim();
    s.start();
    s.cleared(NavClearReason.NotReady);
    s.pass(2000);
    s.snapshot(jumpRoute());
    s.pass(60_000);
    expect([asked(s), s.route.kind]).toEqual([1, 'route']);
  });

  it('no answer in 10 s: resends once, then shows a note', () => {
    const s = new Sim();
    s.start();
    s.pass(9900);
    expect(asked(s)).toBe(0);
    s.pass(100);
    expect([asked(s), s.last.reason, s.last.requestId]).toEqual([1, 'resend', s.sent[0]!.requestId]);
    s.pass(9900);
    expect(s.notes).toEqual([]);
    s.pass(100);
    expect([s.notes, s.route]).toEqual([[NOTE_NO_ANSWER], { kind: 'cleared', indicator: 1, reason: CLIENT_NO_ANSWER }]);
    s.pass(60_000);
    expect(asked(s)).toBe(1);
  });

  it('login or reconnect: nothing', () => {
    const s = held(jumpRoute());
    s.feed({ type: 'reset' });
    s.position(elsewhere);
    s.landing(start);
    s.position(start);
    s.pass(60_000);
    expect([s.sent.length, s.route.kind, s.notes]).toEqual([1, 'none', []]);
  });
});

describe('limits', () => {
  it('one unanswered request: a repeat press is dropped, another target replaces it', () => {
    const s = new Sim();
    s.start();
    s.start();
    expect(s.sent.length).toBe(1);
    const old = s.last.requestId;
    s.start({ indicator: 2 });
    expect([s.sent.length, s.last.indicator]).toEqual([2, 2]);
    s.snapshot(jumpRoute(), old);
    expect(s.route).toEqual({ kind: 'pending', indicator: 2 });
  });

  it('automatic asks are at least 2 s apart', () => {
    const s = held(jumpRoute());
    s.landing(elsewhere);
    s.position(elsewhere);
    s.pass(1900);
    expect(asked(s)).toBe(0);
    s.pass(100);
    expect(s.last.at).toBe(2000);
  });

  it('a server that always sends a route already left: 5 asks in a minute, then the message', () => {
    const s = held(jumpRoute());
    for (let i = 0; i < 40 && s.notes.length === 0; i++) {
      teleport(s, elsewhere);
      if (s.route.kind === 'pending') s.snapshot(jumpRoute());
    }
    expect(asked(s)).toBe(5);
    expect(s.notes).toEqual([NOTE_ROUTE_LOST]);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: CLIENT_ROUTE_LOST });
    s.pass(120_000);
    expect(asked(s)).toBe(5);
    // Pressing Directions again starts over.
    s.start();
    s.snapshot(jumpRoute());
    s.pass(2000);
    teleport(s, elsewhere);
    expect([s.last.reason, s.notes.length]).toEqual(['teleport', 1]);
  });

  it('the count is over a sliding minute', () => {
    const s = held(jumpRoute());
    for (let i = 0; i < 12; i++) {
      s.pass(13_000);
      teleport(s, elsewhere);
      s.snapshot(jumpRoute());
    }
    expect([asked(s), s.notes]).toEqual([12, []]);
  });

  it('request ids run 1 to 65535 and wrap past 0', () => {
    const s = new Sim();
    s.state = { ...s.state, nextRequestId: MAX_REQUEST_ID };
    s.start();
    s.start({ indicator: 2 });
    expect(s.sent.map((q) => q.requestId)).toEqual([65535, 1]);
  });

  it('a cancelled trip asks nothing more', () => {
    const s = held(jumpRoute());
    s.landing(elsewhere);
    s.feed({ type: 'stop' });
    s.position(elsewhere);
    s.pass(10_000);
    expect([asked(s), s.route]).toEqual([0, { kind: 'cleared', indicator: 1, reason: NavClearReason.Stopped }]);
  });

  it('the previous state is not changed', () => {
    const s = held(jumpRoute());
    const before = s.state;
    const copy = structuredClone(before);
    watchStep(before, { type: 'landing', at: elsewhere, now: 1 });
    watchStep(before, { type: 'pin', indicator: 1, pin: pinAt(elsewhere), now: 1 });
    expect(before).toEqual(copy);
  });
});

describe('answers', () => {
  it('a full old-server message sequence', () => {
    const s = new Sim();
    s.start();
    s.answer({ kind: 'pending' }, 0);
    expect(s.route.kind).toBe('pending');
    // A snapshot already past step 0 is not the answer to this request.
    s.answer({ steps: jumpRoute(), current: 1 }, 0);
    expect(s.route.kind).toBe('pending');
    s.snapshot(jumpRoute(), 0);
    expect(s.current).toBe(0);
    teleport(s, landing);
    s.answer({ steps: jumpRoute(), current: 0 }, 0); // its own replan
    s.answer({ steps: jumpRoute(), current: 1 }, 0); // its step advance
    s.answer({ kind: 'pending' }, 0);
    s.cleared(NavClearReason.Arrived, 0);
    s.cleared(NavClearReason.Stopped, 0);
    s.cleared(NavClearReason.TargetGone, 0);
    expect([s.current, asked(s)]).toEqual([1, 0]);
    s.position(target);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
    s.snapshot(jumpRoute(), 0);
    expect(s.route.kind).toBe('cleared');
  });

  it('an old server Stopped or Arrived does not end a request being waited on', () => {
    const s = new Sim();
    s.start();
    s.cleared(NavClearReason.Stopped, 0);
    s.cleared(NavClearReason.Arrived, 0);
    expect(s.route.kind).toBe('pending');
    s.snapshot(jumpRoute(), 0);
    expect(s.route.kind).toBe('route');
  });

  it.each([NavClearReason.TargetGone, NavClearReason.NoRoute, NavClearReason.OtherRealm, NavClearReason.NotHere, NavClearReason.GraphFailed, NavClearReason.Disabled])(
    'a refusal (reason %i) ends the trip, from either server', (reason) => {
      for (const id of [0, 1]) {
        const s = new Sim();
        s.start();
        s.cleared(reason, id);
        s.pass(60_000);
        expect([s.route, s.sent.length]).toEqual([{ kind: 'cleared', indicator: 1, reason }, 1]);
      }
    });

  it('another id, another indicator, or an unasked answer is ignored', () => {
    const s = new Sim();
    s.start();
    s.snapshot(jumpRoute(), 77);
    s.answer({ steps: jumpRoute(), indicator: 2 });
    expect(s.route.kind).toBe('pending');
    s.snapshot(jumpRoute());
    s.cleared(NavClearReason.NoRoute);
    expect(s.route.kind).toBe('route');
  });

  it('Disabled ends the trip whenever it comes', () => {
    const s = held(jumpRoute());
    s.answer({ kind: 'disabled', indicator: 0 }, 0);
    expect(s.route).toEqual({ kind: 'disabled' });
    teleport(s, elsewhere);
    expect(asked(s)).toBe(0);
  });
});

describe('review 910', () => {
  const deep = indoor(ACADEMY, 70, 950, 0, 0x0300);
  const hallway = (): NavStep[] => [jump(hopAt, smith), walk(indoor(0x7203, 10, 10))];

  it('a hand walker moved 990 m inside the dungeon of a jump step asks for a new route', () => {
    const s = held(hallway());
    s.position(hopAt);
    teleport(s, deep);
    expect([asked(s), s.last.reason]).toEqual([1, 'teleport']);
  });

  it('the same move keeps the route on an Auto Play trip, on the final walk, and at 100 m or less', () => {
    const auto = held(hallway(), { autoPlay: true });
    auto.position(hopAt);
    teleport(auto, deep);
    const finalWalk = held([walk(smith)]);
    finalWalk.position(hopAt);
    teleport(finalWalk, deep);
    const short = held(hallway());
    short.position(hopAt);
    teleport(short, near(70, 60, 0));
    expect([asked(auto), asked(finalWalk), asked(short)]).toEqual([0, 0, 0]);
  });

  it('the move is measured from `from` when the host gives it', () => {
    const s = held(hallway());
    s.position(hopAt);
    s.feed({ type: 'landing', at: deep, from: indoor(ACADEMY, 70, 940, 0, 0x0300) });
    s.position(deep);
    s.pass(5000);
    expect(asked(s)).toBe(0);
  });

  it('a pin moved by the player does not arrive at its old spot while the move rests', () => {
    for (const autoPlay of [false, true]) {
      const s = held([walk(target)], { autoPlay, pin: pinAt(target) });
      s.pass(5000);
      s.pin(pinAt(elsewhere));
      s.position(target);
      s.feed({ type: 'walkArrived' });
      expect(s.route.kind).toBe('route');
      s.pass(2000);
      expect([asked(s), s.last.reason]).toEqual([1, 'pin-moved']);
    }
  });

  it('nor while that ask waits for the portal to clear', () => {
    const s = held([walk(target)], { pin: pinAt(target) });
    s.pin(pinAt(elsewhere));
    s.pass(1000);
    s.landing(target);
    s.pass(5000);
    s.position(target);
    expect(asked(s)).toBe(1);
  });

  it('stop leaves "Nav is turned off" standing', () => {
    const s = new Sim();
    s.start();
    s.answer({ kind: 'disabled' });
    s.feed({ type: 'stop' });
    expect(s.route).toEqual({ kind: 'disabled' });
  });

  it('an other-realm flag from before the landing asks nothing until the pin feed has had its time', () => {
    const s = held(jumpRoute(), { autoPlay: true, pin: pinAt(target, true) });
    s.pass(5000);
    teleport(s, landing);
    s.feed({ type: 'walkArrived' });
    expect([asked(s), s.route.kind]).toEqual([0, 'route']);
    s.pin(pinAt(target, false));
    s.feed({ type: 'walkArrived' });
    expect(s.route.kind).toBe('cleared');
  });

  it('a landing on the target in the wrong realm is not arrival, and asks', () => {
    const s = held([walk(target)], { pin: pinAt(target, false) });
    s.landing(target);
    expect(s.route.kind).toBe('route');
    s.pin(pinAt(target, true));
    s.position(target);
    expect(s.route.kind).toBe('route');
    s.pass(3000);
    expect([asked(s), s.last.reason]).toEqual([1, 'wrong-realm']);
  });

  it('a position or a tick that changes nothing returns the same state object', () => {
    const s = held(jumpRoute());
    s.position(start);
    const before = s.state;
    s.position({ ...start });
    expect(s.state).toBe(before);
    s.now += 100;
    s.feed({ type: 'tick' });
    expect(s.state).toBe(before);
    s.position(portalAt);
    expect(s.state).not.toBe(before);
  });

  it('a host reusing one position or pin object does not change what is held', () => {
    const s = held([walk(target)], { pin: pinAt(target) });
    const pin = pinAt(target);
    s.pin(pin);
    pin.x += 40;
    s.pin(pin);
    s.pass(2000);
    expect(s.last.reason).toBe('pin-moved');
    const me = { ...start };
    s.position(me);
    me.x += 1;
    expect(s.state.me).toEqual(start);
  });

  it('arrival reaches across a landblock edge, east and north', () => {
    for (const [t, at] of [[outdoor(13058, 10000), outdoor(13054, 10000)], [outdoor(13000, 10178), outdoor(13000, 10174)]] as const) {
      const s = held([walk(t)]);
      s.position(at);
      expect(s.route.kind).toBe('cleared');
    }
  });

  it('an outdoor jump step is not kept by a teleport within the portal\'s own landblock', () => {
    const s = held(jumpRoute());
    teleport(s, outdoor(10060, 10000));
    expect(s.last.reason).toBe('teleport');
  });

  it('a different portal refused asks again and does not fail the step', () => {
    const s = held(jumpRoute(), { autoPlay: true });
    s.pass(3000);
    s.feed({ type: 'portalRefused' });
    s.snapshot([jump(outdoor(10200, 10000), landing), walk(target)]);
    s.pass(3000);
    s.feed({ type: 'portalRefused' });
    expect([asked(s), s.failedSteps]).toEqual([2, 0]);
  });

  it('a pin moved during a "not ready" chain sends pin-moved, not a retry', () => {
    const s = new Sim();
    s.start({ pin: pinAt(target) });
    s.cleared(NavClearReason.NotReady);
    s.pin(pinAt(elsewhere));
    s.pass(2000);
    expect(s.sent.map((q) => q.reason)).toEqual(['start', 'pin-moved']);
    expect(s.state.autoAsks).toEqual([2000]);
  });

  it('reset leaves nothing behind but the next request id', () => {
    const s = held(jumpRoute());
    teleport(s, elsewhere);
    s.feed({ type: 'reset' });
    expect(s.state).toEqual({ ...initialWatchState(), nextRequestId: 3 });
  });

  it('Auto Play on a repeat press turns the on-foot rule off', () => {
    const s = new Sim();
    s.start();
    s.start({ autoPlay: true });
    s.snapshot([walk(target)]);
    s.position(target);
    expect([s.sent.length, s.route.kind]).toEqual([1, 'route']);
  });
});

describe('a refresh does not take a good route away', () => {
  const gated = (): NavStep[] => [jump(portalAt, landing, NavStepKind.Portal, NavStepFlag.Locked), walk(target)];
  /** A trip whose quest-gate refresh is on the wire. */
  const refreshing = (opts: Parameters<Sim['start']>[0] = {}): Sim => {
    const s = held(gated(), opts);
    s.pass(3000);
    s.feed({ type: 'tracker' });
    expect(s.last.reason).toBe('quest-gate');
    return s;
  };

  it('quest gate: the route stays held while the ask waits, and a new one replaces it', () => {
    const s = refreshing();
    expect([s.route.kind, s.current]).toEqual(['route', 0]);
    s.snapshot([walk(target)]);
    expect(s.route.kind === 'route' && s.route.steps.length).toBe(1);
  });

  it.each([NavClearReason.NoRoute, NavClearReason.NotReady, NavClearReason.GraphFailed])('quest gate: refusal %i keeps the old route and drops the ask', (reason) => {
    const s = refreshing();
    const before = s.route;
    s.cleared(reason);
    s.pass(60_000);
    expect([s.route, asked(s), s.notes]).toEqual([before, 1, []]);
  });

  it('quest gate: no answer keeps the old route, quietly, after one resend', () => {
    const s = refreshing();
    const before = s.route;
    s.pass(60_000);
    expect([s.route, asked(s), s.last.reason, s.notes]).toEqual([before, 2, 'resend', []]);
    // The route still works.
    teleport(s, landing);
    expect(s.current).toBe(1);
  });

  it('quest gate: a planned teleport while waiting advances the held route and asks again later', () => {
    const s = refreshing();
    const stale = s.last.requestId;
    teleport(s, landing);
    expect([s.route.kind, s.current]).toEqual(['route', 1]);
    s.snapshot(gated(), stale);
    expect(s.current).toBe(1);
  });

  it('quest gate: a real break while waiting still clears the route', () => {
    for (const breaks of [(s: Sim) => teleport(s, elsewhere), (s: Sim) => s.feed({ type: 'portalRefused' })]) {
      const s = refreshing({ autoPlay: true });
      const stale = s.last.requestId;
      breaks(s);
      expect(s.route.kind).toBe('pending');
      s.snapshot(gated(), stale);
      expect(s.route.kind).toBe('pending');
    }
  });

  const moved = (autoPlay = false): Sim => {
    const s = held([walk(target)], { autoPlay, pin: pinAt(target) });
    s.pass(5000);
    s.pin(pinAt(outdoor(13100, 10000)));
    s.pass(2000);
    expect(s.last.reason).toBe('pin-moved');
    return s;
  };

  it('moved pin: the old route stays drawn until the new one, and reaching its end is not arrival', () => {
    for (const autoPlay of [false, true]) {
      const s = moved(autoPlay);
      s.position(target);
      s.feed({ type: 'walkArrived' });
      expect(s.route.kind).toBe('route');
      s.snapshot([walk(outdoor(13100, 10000))]);
      s.position(outdoor(13100, 10000));
      s.feed({ type: 'walkArrived' });
      expect(s.route.kind).toBe('cleared');
    }
  });

  it('moved pin: a failed ask shows the reason and clears', () => {
    const s = moved();
    s.cleared(NavClearReason.NoRoute);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.NoRoute });
  });

  it('moved pin: not ready is retried with the old route still drawn, then clears with the reason', () => {
    const s = moved();
    for (let i = 0; i < 30 && s.route.kind === 'route'; i++) {
      s.cleared(NavClearReason.NotReady);
      s.pass(2000);
    }
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.NotReady });
  });

  it('moved pin: no answer clears with the reason', () => {
    const s = moved();
    s.pass(25_000);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: CLIENT_NO_ANSWER });
  });
});

describe('a dungeon under ordinary land: its exit leads outdoors in the same landblock', () => {
  // Temple Exit (weenie 88227) goes from cell 0x8954041D to cell 0x8954003B.
  const findX = indoor(0x8954, 40, 40, -12, 0x03b7);
  const inside = indoor(0x8954, 60, 40, -12, 0x041d);
  const out = indoor(0x8954, 100, 100, 20, 0x003b);

  it.each([['on foot', false], ['on Auto Play', true]])('the exit on the final walk asks for a new route %s', (_, autoPlay) => {
    const s = held([walk(findX)], { autoPlay });
    s.position(inside);
    teleport(s, out);
    expect([asked(s), s.route.kind]).toEqual([1, 'pending']);
    expect(s.last.reason).toBe('teleport');
  });

  it('a hop to another room of that dungeon keeps the route', () => {
    for (const autoPlay of [false, true]) {
      const s = held([walk(findX)], { autoPlay });
      s.position(inside);
      teleport(s, indoor(0x8954, 100, 100, -12, 0x0416));
      expect([autoPlay, asked(s), s.route.kind]).toEqual([autoPlay, 0, 'route']);
    }
  });

  it('a jump into the dungeon is not landed by the outdoor cell of its landblock', () => {
    const drop = indoor(0x8954, 100, 100, -12, 0x0416);
    const route = (): NavStep[] => [jump(portalAt, drop), walk(findX)];
    const planned = held(route());
    teleport(planned, drop);
    expect([planned.current, asked(planned)]).toEqual([1, 0]);
    const off = held(route());
    teleport(off, { ...drop, cell: out.cell });
    expect([asked(off), off.route.kind]).toEqual([1, 'pending']);
    expect(off.last.reason).toBe('teleport');
  });

  it('the land over the target is not arrival', () => {
    const s = held([walk(findX)]);
    s.position({ ...findX, cell: out.cell });
    expect(s.route.kind).toBe('route');
    s.position(findX);
    expect(s.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a pin that vanishes while the player is on the land over the target keeps the route', () => {
    // 20 m off: too far to arrive on foot, near enough for a vanished pin to count as reached.
    const near = { ...findX, x: findX.x + 20 };
    const over = held([walk(findX)], { pin: pinAt(findX) });
    over.position({ ...near, cell: out.cell });
    over.pin(null);
    expect(over.route.kind).toBe('route');
    const below = held([walk(findX)], { pin: pinAt(findX) });
    below.position(near);
    below.pin(null);
    expect(below.route).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Arrived });
  });

  it('a jump whose landing names an outdoor cell is landed anywhere in that landblock', () => {
    const drop = indoor(0x8954, 100, 100, -12, 0x003b);
    for (const cell of [0x003b, 0x0416]) {
      const s = held([step(NavStepKind.Portal, portalAt, drop, NavStepFlag.ToIndoor), walk(findX)]);
      teleport(s, { ...drop, cell: ((0x8954 << 16) | cell) >>> 0 });
      expect([cell, s.current, asked(s)]).toEqual([cell, 1, 0]);
    }
  });

  it('a dungeon place that names an outdoor cell needs only its landblock', () => {
    const place = indoor(0x8954, 40, 40, -12, 0x003b);
    const route = (): NavStep[] => [step(NavStepKind.Walk, place, null, NavStepFlag.Indoor)];
    for (const cell of [0x0001, 0x0416]) {
      const hop = held(route());
      hop.position(inside);
      teleport(hop, indoor(0x8954, 100, 100, -12, cell));
      expect([cell, asked(hop), hop.route.kind]).toEqual([cell, 0, 'route']);
      const there = held(route());
      there.position(indoor(0x8954, 40, 40, -12, cell));
      expect([cell, there.route.kind]).toEqual([cell, 'cleared']);
    }
  });
});
