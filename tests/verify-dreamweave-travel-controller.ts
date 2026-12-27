/**
 * DreamWeave auto-travel executor (dreamweave/autoplay/travelController.ts) against a fake host and the real NavStore, on
 * fake timers. Routes are the contract's golden snapshot (see verify-dreamweave-nav-follow.ts) and its steps with other kinds.
 * The host adapter over the agent runtime is in verify-dreamweave-travel-host.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavClearReason, NavStepFlag, NavStepKind, parseNavRoute, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { NavStore } from './_harness/navMessageStore.js';
import { CONFIRM_JUMP_MS, stepPoint, type FollowMe } from '../packages/renderer/src/dreamweave/nav/navFollow.js';
import {
  ABORT_GRACE_MS, DEFAULT_TRAVEL_LIMITS, PROGRESS_POLL_MS, START_GAP_MS, TravelController, type ActionControl, type TravelDeps, type HostResult, type TravelHost, type TravelLimits, type TravelOutcome,
} from '../packages/renderer/src/dreamweave/autoplay/travelController.js';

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

/** A walk with no cell (the server could not name the room): a trip that ends in one has no exact target. */
const WALK_NO_CELL: NavStep = { ...WALK, cell: 0 };
/** The 2026-12-20 Castle target: a room in landblock 0xDF61 (cell 0xDF61010F), a known 3D point. */
const CASTLE_ROOM: NavStep = { ...WALK, cell: 0xdf61010f, x: 79.76, y: 33.35, z: 26.36, label: 'Walk to the room' };

const IND = 2;
const snap = (steps: NavStep[], current: number, indicator = IND): NavRouteMsg => ({ ...GOLDEN, kind: 'snapshot', indicator, steps, current, reason: 0 });
const pending = (indicator = IND): NavRouteMsg => ({ ...GOLDEN, kind: 'pending', indicator, steps: [], current: 0, reason: 0 });
const cleared = (reason: number, indicator = IND): NavRouteMsg => ({ ...GOLDEN, kind: 'cleared', indicator, steps: [], current: 0, reason });

interface Call { kind: string; ctl: ActionControl; resolve(r: HostResult): void; point?: { x: number; y: number; z: number } }

/** A host whose every action waits for the test to settle it (or answers at once from `auto`). */
function fakeHost(auto: Partial<Record<string, HostResult>> = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  // On the golden walk's floor: the final walk is arrival only from there.
  const me: FollowMe = { x: 0, y: 0, z: 12, realm: null };
  /** The landblock the fake character stands in (null: unknown). */
  const where: { lb: number | null } = { lb: null };
  const act = (kind: string) => (a: { step: number; point?: { x: number; y: number; z: number } }, ctl: ActionControl): Promise<HostResult> => {
    log.push(`${kind}@${a.step}`);
    const fixed = auto[kind];
    if (fixed) return Promise.resolve(fixed);
    return new Promise<HostResult>((resolve) => { calls.push({ kind, ctl, resolve, point: a.point }); });
  };
  const host: TravelHost = {
    position: () => me,
    walk: act('walk'), usePortal: act('usePortal'), talk: act('talk'), recall: act('recall'), useGem: act('useGem'),
    halt: () => { log.push('halt'); },
    landblock: () => where.lb,
  };
  return { host, calls, log, me, where };
}

function setup(opts: { auto?: Partial<Record<string, HostResult>>; limits?: Partial<TravelLimits>; sendOk?: boolean } = {}) {
  const store = new NavStore();
  const h = fakeHost(opts.auto);
  const started: number[] = [];
  const stops: number[] = [];
  const logs: string[] = [];
  const deps: TravelDeps = {
    store, host: h.host,
    now: () => Date.now(),
    after: (fn, ms) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t); }; },
    startRoute: (i) => { started.push(i); return opts.sendOk ?? true; },
    clearRoute: () => { stops.push(1); },
    log: (t) => { logs.push(t); },
    limits: opts.limits,
  };
  const controller = new TravelController(deps);
  const tick = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
  return { store, controller, deps, started, stops, logs, tick, ...h };
}

/** Holds the trip's outcome as it arrives. */
const track = (p: Promise<TravelOutcome>): { out: TravelOutcome | null } => {
  const box: { out: TravelOutcome | null } = { out: null };
  void p.then((o) => { box.out = o; });
  return box;
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

describe('travel controller: a trip to the end', () => {
  it('start: Pending, then the route; a portal then the final walk; the final walk ends it', async () => {
    const t = setup();
    const trip = track(t.controller.start(0));
    expect(t.started).toEqual([0]);
    await t.tick();
    expect(t.calls).toHaveLength(0); // nothing is done before the server answers
    t.store.apply(pending(0));
    await t.tick(50);
    t.store.apply(snap([PORTAL, WALK], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0']);
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    await t.tick(100);
    expect(t.log).toEqual(['usePortal@0']); // waits for the server's word
    t.store.apply(snap([PORTAL, WALK], 1, 0)); // the server saw the teleport and advanced
    await t.tick();
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    t.calls[1]!.resolve({ result: 'ok', message: 'arrived' });
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, stepsDone: 2, lastStep: { index: 1, kind: 'walk', label: 'Walk to Pin 2' } });
    expect(t.log.at(-1)).toBe('halt');
    expect(t.controller.running).toBe(false);
    expect(t.controller.lastOutcome).toBe(trip.out);
    expect(t.stops).toHaveLength(0); // an arrival leaves nothing to drop
    expect(vi.getTimerCount()).toBe(0);
  });

  it('every step kind is dispatched to the host action that does it', async () => {
    const t = setup({ auto: { usePortal: { result: 'ok', message: '' }, talk: { result: 'ok', message: '' }, recall: { result: 'ok', message: '' }, useGem: { result: 'ok', message: '' }, walk: { result: 'ok', message: '' } } });
    const talk: NavStep = { ...PORTAL, kind: NavStepKind.Talk, label: 'Talk to Marae Lassel' };
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    const steps = [RECALL, PORTAL, talk, gem, WALK];
    t.store.apply(snap(steps, 0));
    const trip = track(t.controller.follow());
    for (let i = 0; i < steps.length; i++) {
      await t.tick();
      t.store.apply(snap(steps, Math.min(i + 1, steps.length - 1)));
    }
    await t.tick();
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(t.log.filter((l) => l !== 'halt')).toEqual(['recall@0', 'usePortal@1', 'talk@2', 'useGem@3', 'walk@4']);
    expect(trip.out).toMatchObject({ result: 'arrived', stepsDone: 5 });
  });

  it('follow() takes the route the store already holds, whatever its indicator', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0, 3));
    const trip = track(t.controller.follow());
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.store.apply(cleared(NavClearReason.Arrived, 3));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
    expect(t.started).toEqual([]);
  });

  it('the Start\'s own Pending replaces a held route of the same indicator: the old one is never walked', async () => {
    const t = setup();
    t.store.apply(snap([PORTAL, WALK], 0, 0));
    const trip = track(t.controller.start(0));
    t.store.apply(pending(0)); // the feed publishes the request at once
    await t.tick(100);
    expect(t.log).toEqual([]);
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    expect(t.log).toContain('walk@0');
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });
});

describe('travel controller: the server\'s re-sent route', () => {
  it('the same step re-sent mid-walk leaves the walk running; a Pending (replan in flight) does too', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    expect(t.calls).toHaveLength(1);
    t.store.apply(snap([WALK], 0));
    t.store.apply(pending());
    await t.tick(100);
    expect(t.calls[0]!.ctl.alive()).toBe(true);
    expect(t.log).toEqual(['walk@0']);
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('a replan to another place stops the walk and starts the new one', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const moved: NavStep = { ...WALK, x: WALK.x + 40 };
    t.store.apply(pending());
    t.store.apply(snap([moved], 0));
    await t.tick();
    expect(t.calls[0]!.ctl.alive()).toBe(false); // told to stop
    t.calls[0]!.resolve({ result: 'stuck', message: 'interrupted' }); // its result is dropped
    await t.tick();
    expect(t.log).toEqual(['walk@0', 'walk@0']);
    expect(t.calls[1]!.ctl.alive()).toBe(true);
    t.calls[1]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('a host that ignores the stop is let go after the grace period', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.store.apply(snap([{ ...WALK, x: WALK.x + 40 }], 0));
    await t.tick(ABORT_GRACE_MS + 10);
    expect(t.log).toEqual(['walk@0', 'walk@0']);
    t.calls[1]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('another indicator\'s route taking over mid-trip fails it as stopped', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.store.apply(snap([WALK], 0, 4));
    await t.tick(ABORT_GRACE_MS + 10);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stopped' });
  });
});

describe('travel controller: failures, each a typed outcome', () => {
  it('stuck: a walk the walker gave up on is tried once more, then fails stuck', async () => {
    const t = setup({ auto: { walk: { result: 'stuck', message: 'stuck 12.0 m short' } } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(50);
    expect(t.log.filter((l) => l === 'walk@0')).toHaveLength(2);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stuck', stepsDone: 0, lastStep: { index: 0, kind: 'walk' } });
    expect(t.stops).toHaveLength(1); // the route is still held: the follower drops it
  });

  it('stuck at a door: the step\'s door reason (guid and name) reaches the outcome as `blocker`, and a later step without one clears it', async () => {
    const reason = { kind: 'lever-only' as const, doors: [{ guid: 0x70145013, name: 'Door' }] };
    const t = setup({ auto: { walk: { result: 'stuck', message: 'stuck 12.0 m short', reason } } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(50);
    expect(t.log.filter((l) => l === 'walk@0'), 'the walk ran (and was retried once)').toHaveLength(2);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stuck', blocker: reason });
    // The same failure with no door reason carries no blocker.
    const t2 = setup({ auto: { walk: { result: 'stuck', message: 'stuck 12.0 m short' } } });
    t2.store.apply(snap([WALK], 0));
    const trip2 = track(t2.controller.follow());
    await t2.tick(50);
    expect(trip2.out).toMatchObject({ result: 'failed', reason: 'stuck' });
    expect((trip2.out as { blocker?: unknown }).blocker).toBeUndefined();
  });

  it('timeout: a step that runs past its deadline fails timeout after its retry', async () => {
    const t = setup({ limits: { walkBaseMs: 1000, walkPerMeterMs: 0 } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(1000);
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    await t.tick(ABORT_GRACE_MS);
    await t.tick(1000 + ABORT_GRACE_MS);
    expect(t.log.filter((l) => l === 'walk@0')).toHaveLength(2);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a host action is told how much of its deadline is left, and an indoor walk\'s deadline carries the hop allowance', async () => {
    const left = async (extra: number): Promise<number> => {
      const t = setup({ limits: { walkBaseMs: 1000, walkPerMeterMs: 0, walkIndoorExtraMs: extra } });
      t.store.apply(snap([WALK], 0));
      track(t.controller.follow());
      await t.tick(0);
      const first = t.calls[0]!.ctl.remainingMs!();
      await t.tick(400);
      expect(t.calls[0]!.ctl.remainingMs!()).toBe(first - 400);
      return first;
    };
    const indoor = (WALK.cell & 0xffff) >= 0x100 || (WALK.flags & NavStepFlag.Indoor) !== 0;
    expect((await left(5000)) - (await left(0))).toBe(indoor ? 5000 : 0);
  });

  it('a trip budget from the caller caps what an action is told it has left, and the indoor allowance, and is not kept for the next trip', async () => {
    const indoor = (WALK.cell & 0xffff) >= 0x100 || (WALK.flags & NavStepFlag.Indoor) !== 0;
    const t = setup({ limits: { walkBaseMs: 500_000, walkPerMeterMs: 0, walkIndoorExtraMs: 60_000 } });
    t.store.apply(snap([WALK], 0));
    const first = track(t.controller.follow({ budgetMs: 100_000 }));
    await t.tick(0);
    expect(t.calls[0]!.ctl.remainingMs!()).toBe(100_000); // the step's own deadline is 500 s: the trip's 100 s is what is left
    await t.tick(400);
    expect(t.calls[0]!.ctl.remainingMs!()).toBe(99_600);
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS);
    expect(first.out).toMatchObject({ reason: 'cancelled' });
    // the next trip has no budget of its own: only the step's deadline
    t.store.apply(snap([WALK], 0));
    track(t.controller.follow());
    await t.tick(0);
    expect(t.calls[1]!.ctl.remainingMs!()).toBe(500_000 + (indoor ? 60_000 : 0));
  });

  it('the indoor hop allowance is cut to the time the trip has left after the walk\'s own', async () => {
    const INDOOR_WALK: NavStep = { ...WALK, flags: WALK.flags | NavStepFlag.Indoor };
    const indoor = true;
    const left = async (budgetMs: number): Promise<number> => {
      const t = setup({ limits: { walkBaseMs: 90_000, walkPerMeterMs: 0, walkIndoorExtraMs: 60_000 } });
      t.store.apply(snap([INDOOR_WALK], 0));
      track(t.controller.follow({ budgetMs }));
      await t.tick(0);
      return t.calls[0]!.ctl.remainingMs!();
    };
    // 90 s walk, 60 s allowance, 120 s trip: the allowance is 30 s (indoors), so the action has 120 s; an unlimited trip has 150 s
    expect(await left(120_000)).toBe(indoor ? 120_000 : 90_000);
    expect(await left(500_000)).toBe(indoor ? 150_000 : 90_000);
    // the cap is the action's own deadline too: with the allowance cut it ends when the trip does, not 30 s after
    if (indoor) {
      // progressMs off: this pins the step's DEADLINE, and the fake character stands still the whole time
      const t = setup({ limits: { walkBaseMs: 90_000, walkPerMeterMs: 0, walkIndoorExtraMs: 60_000, progressMs: Number.POSITIVE_INFINITY } });
      t.store.apply(snap([INDOOR_WALK], 0));
      track(t.controller.follow({ budgetMs: 120_000 }));
      await t.tick(119_000);
      expect(t.calls[0]!.ctl.alive()).toBe(true);
      await t.tick(2000);
      expect(t.calls[0]!.ctl.alive()).toBe(false);
    }
  });

  it('timeout: the whole trip', async () => {
    const t = setup({ limits: { routeMs: 5000 } });
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    await t.tick(6000);
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('timeout: no plan from the server in time', async () => {
    const t = setup({ limits: { planWaitMs: 3000 } });
    const trip = track(t.controller.start(0));
    t.store.apply(pending(0));
    await t.tick(3500);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('a jump the server never confirms: tried again after the wait, then fails with the kind\'s reason', async () => {
    const t = setup({ auto: { usePortal: { result: 'ok', message: 'went through' } } });
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(CONFIRM_JUMP_MS - 500);
    expect(t.log.filter((l) => l === 'usePortal@0')).toHaveLength(1);
    await t.tick(1000);
    expect(t.log.filter((l) => l === 'usePortal@0')).toHaveLength(2);
    await t.tick(CONFIRM_JUMP_MS + 500);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'portal', lastStep: { index: 0, kind: 'usePortal' } });
  });

  it('a finished final walk a floor below is walked once more with the height, then fails elevated-goal', async () => {
    const elevated: Array<boolean | undefined> = [];
    const t = setup();
    t.me.z = 0; // the golden walk ends a floor above
    t.host.walk = (a): Promise<HostResult> => { elevated.push(a.elevated); return Promise.resolve({ result: 'ok', message: '' }); };
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(100);
    expect(elevated).toEqual([false, true]);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'elevated-goal' });
  });

  it('walkArrived is told once when the final walk ends, and its Cleared(Arrived) is the arrival', async () => {
    const t = setup({ auto: { walk: { result: 'ok', message: '' } } });
    let told = 0;
    t.deps.walkArrived = () => { told++; t.store.apply(cleared(NavClearReason.Arrived)); };
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(50);
    expect(told).toBe(1);
    expect(trip.out).toMatchObject({ result: 'arrived', stepsDone: 1 });
  });

  it('a final walk the watch does not count (the pin is in another realm) does not arrive: it waits for what the watch says next', async () => {
    const t = setup({ auto: { walk: { result: 'ok', message: '' } } });
    t.deps.walkArrived = () => {};
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(500);
    expect(trip.out).toBeNull();
    t.store.apply(cleared(NavClearReason.OtherRealm));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'otherrealm' });
  });

  it('a portal refused: the watch is told, and its second word fails the trip with the reason', async () => {
    const t = setup({ auto: { usePortal: { result: 'refused', message: 'You are too low level' } } });
    let told = 0;
    t.deps.portalRefused = () => {
      if (++told === 1) { t.store.apply(pending()); setTimeout(() => t.store.apply(snap([PORTAL, WALK], 0)), 300); return false; }
      return true;
    };
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(1000);
    expect(told).toBe(2);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'portal', detail: 'step 1 was refused again after a new route: You are too low level' });
    expect(t.log.filter((l) => l === 'usePortal@0')).toHaveLength(2);
  });

  it('a walk to a goal at a height it found no way to ends the trip at once as elevated-goal, after ONE walk', async () => {
    const t = setup({ auto: { walk: { result: 'elevated', message: 'stopped 15.0 m short [elevated goal: it is 15 m above you]' } } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(1000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'elevated-goal' });
    expect(t.log.filter((l) => l === 'walk@0')).toHaveLength(1);
  });

  it('the terrain the host reports reaches the follower: a walk step well above it is handed to the host as elevated, one on it is not', async () => {
    const above = setup();
    above.host.groundZ = (): number => WALK.z - 15;
    const seen: Array<boolean | undefined> = [];
    above.host.walk = (a): Promise<HostResult> => { seen.push(a.elevated); return Promise.resolve({ result: 'ok', message: '' }); };
    above.store.apply(snap([WALK], 0));
    track(above.controller.follow());
    await above.tick(50);
    const flat = setup();
    flat.host.groundZ = (): number => WALK.z;
    flat.host.walk = (a): Promise<HostResult> => { seen.push(a.elevated); return Promise.resolve({ result: 'ok', message: '' }); };
    flat.store.apply(snap([WALK], 0));
    track(flat.controller.follow());
    await flat.tick(50);
    expect(seen).toEqual([true, false]);
  });

  it('a gem not carried fails missing-item at once', async () => {
    const t = setup({ auto: { useGem: { result: 'missing', message: 'not carried' } } });
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    t.store.apply(snap([gem, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(50);
    expect(t.log.filter((l) => l === 'useGem@0')).toHaveLength(1);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'missing-item' });
  });

  it('a gem step the host already retried (final) is not run again by the trip', async () => {
    const t = setup({ auto: { useGem: { result: 'refused', message: 'You have used this item too recently', final: true } } });
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    t.store.apply(snap([gem, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(60_000);
    expect(t.log.filter((l) => l === 'useGem@0')).toHaveLength(1);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'gem' });
  });

  it('a wait the host declares (expectIdle) is not counted as no progress; the window starts after it', async () => {
    const t = setup({ limits: { progressMs: 10_000 } });
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    t.store.apply(snap([gem, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.calls[0]!.ctl.expectIdle!(30_000);
    await t.tick(39_000);
    expect(t.calls[0]!.ctl.alive()).toBe(true);
    await t.tick(5000);
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('a step the character was moved out of waits for the server\'s replan before it is tried again', async () => {
    const t = setup();
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    t.store.apply(snap([gem, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.calls[0]!.resolve({ result: 'moved', message: 'moved' });
    await t.tick(CONFIRM_JUMP_MS - 100);
    expect(t.log.filter((l) => l === 'useGem@0')).toHaveLength(1);
    expect(trip.out).toBeNull();
    await t.tick(500); // no new route came: the server's route still says the gem
    expect(t.log.filter((l) => l === 'useGem@0')).toHaveLength(2);
  });

  it('a declared stand that ends early (expectIdle 0) starts the progress window there, and a note is logged', async () => {
    const t = setup({ limits: { progressMs: 10_000 } });
    const gem: NavStep = { ...RECALL, kind: NavStepKind.Gem, label: 'Use Stamped Mines Gem' };
    t.store.apply(snap([gem, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const ctl = t.calls[0]!.ctl;
    ctl.note!('waiting 300 s: the gem is on cooldown');
    expect(t.logs.join('\n')).toContain('travel: step 1 useGem: waiting 300 s');
    ctl.expectIdle!(300_000);
    await t.tick(3000);
    ctl.expectIdle!(0);
    await t.tick(8000);
    expect(ctl.alive()).toBe(true);
    await t.tick(5000);
    expect(ctl.alive()).toBe(false);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('attacked fails at once; a host that throws counts as a refusal', async () => {
    const a = setup({ auto: { walk: { result: 'attacked', message: 'a Drudge hit you' } } });
    a.store.apply(snap([WALK], 0));
    const tripA = track(a.controller.follow());
    await a.tick(50);
    expect(tripA.out).toMatchObject({ result: 'failed', reason: 'attacked' });

    const b = setup();
    b.host.usePortal = (): Promise<HostResult> => Promise.reject(new Error('boom'));
    b.store.apply(snap([PORTAL, WALK], 0));
    const tripB = track(b.controller.follow());
    await b.tick(50);
    expect(tripB.out).toMatchObject({ result: 'failed', reason: 'portal' });
  });

  it('the server ending the route: each Cleared reason is the trip\'s outcome', async () => {
    const cases: Array<[number, string]> = [[NavClearReason.NoRoute, 'noroute'], [NavClearReason.OtherRealm, 'otherrealm'], [NavClearReason.NotHere, 'nothere'], [NavClearReason.TargetGone, 'targetgone']];
    for (const [reason, want] of cases) {
      const t = setup();
      const trip = track(t.controller.start(0));
      await t.tick();
      t.store.apply(pending(0));
      t.store.apply(cleared(reason, 0));
      await t.tick();
      expect(trip.out).toMatchObject({ result: 'failed', reason: want });
      expect(t.stops).toHaveLength(0); // the server ended it itself
    }
  });

  it('Disabled before or during a trip', async () => {
    const t = setup();
    t.store.apply({ ...GOLDEN, kind: 'disabled', steps: [], current: 0, reason: 0, indicator: 0 });
    expect(await t.controller.start(0)).toMatchObject({ result: 'failed', reason: 'disabled' });
    expect(t.started).toEqual([]);
  });

  it('follow() with no route held', async () => {
    const t = setup();
    expect(await t.controller.follow()).toMatchObject({ result: 'failed', reason: 'noroute' });
  });

  it('a Start that did not go out with nothing asked for is busy, and drops nothing', async () => {
    const u = setup({ sendOk: false });
    const out = await u.controller.start(0);
    expect(out).toMatchObject({ result: 'failed', reason: 'busy', detail: 'the route request did not go out' });
    expect(u.stops).toHaveLength(0);
  });

  it('a repeat Start of a target still awaiting its answer joins that request', async () => {
    const t = setup({ sendOk: false });
    t.store.apply(pending(0));
    const trip = track(t.controller.start(0));
    await t.tick(50);
    expect(trip.out).toBeNull();
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('an unknown step kind', async () => {
    const t = setup();
    t.store.apply(snap([{ ...WALK, kind: 9 as unknown as NavStepKind }], 0));
    expect(await t.controller.follow()).toMatchObject({ result: 'failed', reason: 'unknown-step' });
  });

  it('a second trip while one runs is refused as busy and leaves the first alone', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const first = track(t.controller.follow());
    await t.tick();
    expect(await t.controller.follow()).toMatchObject({ result: 'failed', reason: 'busy' });
    expect(t.stops).toHaveLength(0); // the refused second trip must not stop the first one's route
    expect(first.out).toBeNull();
    expect(t.controller.running).toBe(true);
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS + 10);
    expect(first.out).toMatchObject({ reason: 'cancelled' });
  });
});

describe('travel controller: cancel', () => {
  it('cancel mid-walk ends the trip as cancelled, tells the action to stop, halts, and drops the route', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.controller.cancel();
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    await t.tick();
    t.calls[0]!.resolve({ result: 'stuck', message: 'stopped' });
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'cancelled' });
    expect(t.stops).toHaveLength(1);
    expect(t.log.at(-1)).toBe('halt');
    expect(t.controller.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancel while waiting for the plan, and cancel with nothing running (a no-op)', async () => {
    const t = setup();
    t.controller.cancel();
    expect(t.stops).toHaveLength(0);
    const trip = track(t.controller.start(1));
    await t.tick(100);
    t.controller.cancel();
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'cancelled' });
  });

  it('a trip can follow a cancelled one', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const first = track(t.controller.follow());
    await t.tick();
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS + 10);
    expect(first.out).toMatchObject({ reason: 'cancelled' });
    const second = track(t.controller.follow());
    await t.tick();
    expect(t.log.filter((l) => l === 'walk@0')).toHaveLength(2);
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(second.out).toMatchObject({ result: 'arrived' });
  });
});

describe('travel controller: the Start (stale entry state, throttle, restart of one indicator)', () => {
  it('a Cleared(Arrived) the store still holds is not this trip\'s arrival', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0, 0));
    t.store.apply(cleared(NavClearReason.Arrived, 0));
    const trip = track(t.controller.start(0));
    await t.tick(500);
    expect(trip.out).toBeNull();
    expect(t.log).toEqual([]);
    t.store.apply(pending(0));
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.store.apply(cleared(NavClearReason.Arrived, 0));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('a Cleared(NoRoute) the store still holds is not this trip\'s answer', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0, 0));
    t.store.apply(cleared(NavClearReason.NoRoute, 0));
    const trip = track(t.controller.start(0));
    await t.tick(500);
    expect(trip.out).toBeNull();
    t.store.apply(pending(0));
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ reason: 'cancelled' });
  });

  it('a Start follows the previous one by START_GAP_MS at least (the server drops Starts past 8 per 2 s, silently)', async () => {
    const t = setup();
    const first = track(t.controller.start(0));
    t.store.apply(pending(0));
    t.store.apply(cleared(NavClearReason.NoRoute, 0)); // an instant Cleared: the caller starts again at once
    await t.tick();
    expect(first.out).toMatchObject({ reason: 'noroute' });
    const second = track(t.controller.start(0));
    await t.tick(START_GAP_MS - 1);
    expect(t.started).toEqual([0]);
    await t.tick(1);
    expect(t.started).toEqual([0, 0]);
    t.controller.cancel();
    await t.tick();
    expect(second.out).toMatchObject({ reason: 'cancelled' });
  });

  it('N1: a store change during the throttle gap does not cut it short: the Start still waits the whole START_GAP_MS', async () => {
    const t = setup();
    const first = track(t.controller.start(0));
    t.store.apply(pending(0));
    t.store.apply(cleared(NavClearReason.NoRoute, 0));
    await t.tick();
    expect(first.out).toMatchObject({ reason: 'noroute' });
    const second = track(t.controller.start(0));
    await t.tick(100);
    t.store.apply(snap([WALK], 0, 3)); // another indicator's route lands mid-gap: wakes the wait
    await t.tick(100);
    t.store.apply(snap([WALK], 1, 3));
    await t.tick(START_GAP_MS - 201);
    expect(t.started).toEqual([0]); // 249 ms in: not yet
    await t.tick(1);
    expect(t.started).toEqual([0, 0]);
    t.controller.cancel();
    await t.tick();
    expect(second.out).toMatchObject({ reason: 'cancelled' });
  });

  it('starting an indicator nothing was routed for, the first route of it is the answer with no Pending needed', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0, 3)); // another indicator holds a route
    const trip = track(t.controller.start(0));
    await t.tick();
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ reason: 'cancelled' });
  });

});

describe('travel controller: a host that throws', () => {
  it('a synchronous throw is a refusal (retried, then the kind\'s reason), not an unknown-step', async () => {
    const t = setup();
    let calls = 0;
    t.host.walk = (): Promise<HostResult> => { calls++; throw new Error('sync boom'); };
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick(50);
    expect(calls).toBe(2);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stuck' });
  });
});

// ------------------------------------------------------------------------------------------------------------------------ the progress budget

describe('travel controller: the budget scales with progress (a trip that keeps going is not cut at a fixed length; one that stops is cut at its window)', () => {
  const WINDOW = DEFAULT_TRAVEL_LIMITS.progressMs;
  const S = 1000;

  /** Step `i` is running (its host call is waiting): the character stands still `secs` s, then the host finishes and the server moves the route on. */
  const standStill = async (t: ReturnType<typeof setup>, steps: NavStep[], i: number, secs: number): Promise<void> => {
    await t.tick();
    expect(t.calls).toHaveLength(i + 1);
    await t.tick(secs * S);
    t.calls[i]!.resolve({ result: 'ok', message: '' });
    t.store.apply(i + 1 < steps.length ? snap(steps, i + 1) : cleared(NavClearReason.Arrived));
    await t.tick();
  };

  it('the 2026-12-17 shape: five steps of 70 s each, none moving the character, run 350 s (past the old fixed 120 s): each completed step grants a fresh window', async () => {
    const t = setup();
    const steps = [PORTAL, PORTAL, PORTAL, PORTAL, PORTAL];
    t.store.apply(snap(steps, 0));
    const trip = track(t.controller.follow());
    for (let i = 0; i < steps.length; i++) await standStill(t, steps, i, 70);
    expect(trip.out).toMatchObject({ result: 'arrived', stepsDone: 5 });
    expect((trip.out as TravelOutcome).elapsedMs).toBeGreaterThanOrEqual(350 * S);
  });

  it('a walk that closes on its goal at 7 m/s for 100 s (past the window) arrives: progress toward the goal inside a step grants a fresh window', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const g = t.calls[0]!.point!;
    for (let s = 0; s < 100; s++) { t.me.x = g.x + 700 - 7 * s; t.me.y = g.y; t.me.z = g.z; await t.tick(S); }
    expect(trip.out).toBeNull();
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', stepsDone: 1 });
  });

  it('a single step making no progress fails timeout at its window, not at the step\'s own (much longer) deadline, and drops the route', async () => {
    const t = setup();
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    await t.tick(WINDOW - 2 * S);
    expect(trip.out).toBeNull();
    await t.tick(3 * S);
    expect(t.calls[0]!.ctl.alive()).toBe(false); // told to stop at the window; the uncooperative fake host is then let go after the grace
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout', stepsDone: 0 });
    expect((trip.out as TravelOutcome).detail).toBe('step 1 of 2 usePortal made no progress for 90 s');
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    expect(t.stops).toHaveLength(1);
    expect(t.log.at(-1)).toBe('halt');
  });

  it('the window counts from the last completed step, not from the trip start: step 3 hangs and the trip fails 90 s after step 2 finished', async () => {
    const t = setup();
    const steps = [PORTAL, PORTAL, PORTAL, WALK];
    t.store.apply(snap(steps, 0));
    const trip = track(t.controller.follow());
    await standStill(t, steps, 0, 60);
    await standStill(t, steps, 1, 60);
    await t.tick(WINDOW - 2 * S);
    expect(trip.out).toBeNull();
    await t.tick(3 * S + ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout', stepsDone: 2 });
    expect((trip.out as TravelOutcome).detail).toContain('step 3 of 4 usePortal made no progress');
  });

  it('a walk whose host sees its doorway route get shorter keeps its window and its deadline, and fails a window after the last gain', async () => {
    // A walk's own deadline of one minute, so it is the gains that keep it.
    const t = setup({ limits: { walkPerMeterMs: 0, walkIndoorExtraMs: 0 } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const g = t.calls[0]!.point!;
    t.me.x = g.x + 100; t.me.y = g.y; t.me.z = g.z;
    for (let s = 0; s < 420; s++) { t.me.x += 1; if (s % 30 === 0) t.calls[0]!.ctl.gained!(); await t.tick(S); }
    expect(trip.out).toBeNull();
    expect(t.calls[0]!.ctl.alive()).toBe(true);
    await t.tick(WINDOW + 2 * S);
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('a host that declares a fight (extend) moves the step\'s deadline that much later, and no further', async () => {
    const t = setup({ limits: { walkPerMeterMs: 0, walkIndoorExtraMs: 0 } });
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const g = t.calls[0]!.point!;
    t.me.x = g.x + 500; t.me.y = g.y; t.me.z = g.z;
    const ctl = t.calls[0]!.ctl;
    const left = ctl.remainingMs!();
    ctl.extend!(60 * S);
    expect(ctl.remainingMs!()).toBe(left + 60 * S);
    for (let s = 0; s * S < left + 55 * S; s++) { t.me.x -= 1; await t.tick(S); }
    expect(ctl.alive()).toBe(true);
    for (let s = 0; s < 10; s++) { t.me.x -= 1; await t.tick(S); }
    expect(ctl.alive()).toBe(false);
  });

  it('a walk that moves AWAY from its goal is not progress (only getting closer is): it fails at its window', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    const g = t.calls[0]!.point!;
    for (let s = 0; s < WINDOW / S + 2; s++) { t.me.x = g.x + 100 + 5 * s; t.me.y = g.y; t.me.z = g.z; await t.tick(S); }
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect((trip.out as TravelOutcome).detail).toContain('made no progress');
  });

  it('a portal step that stands still then teleports far is progress at the jump: the second 80 s is a fresh window', async () => {
    const t = setup();
    const steps = [PORTAL, WALK];
    t.store.apply(snap(steps, 0));
    const trip = track(t.controller.follow());
    await t.tick();
    await t.tick(80 * S);
    t.me.x += 800; // the portal trip: a landing far away
    await t.tick(80 * S);
    expect(trip.out).toBeNull();
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    t.store.apply(snap(steps, 1));
    await t.tick();
    t.calls[1]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', stepsDone: 2 });
  });

  it('a portal step with the character pacing back and forth 4 m a second is NOT progress past the first metres: it fails at its window, not at the step\'s deadline', async () => {
    const t = setup();
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    for (let s = 0; s < 80; s++) { t.me.x = s % 2 === 0 ? 0 : 4; await t.tick(S); }
    expect(trip.out).toBeNull();
    for (let s = 80; s < 100; s++) { t.me.x = s % 2 === 0 ? 0 : 4; await t.tick(S); }
    await t.tick(ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect((trip.out as TravelOutcome).detail).toContain('usePortal made no progress');
    expect((trip.out as TravelOutcome).elapsedMs).toBeLessThan(100 * S);
  });

  it('a portal step walking steadily AWAY from where it began (3 m every 2 s for 200 s) is progress: the farthest distance keeps growing', async () => {
    const t = setup();
    const steps = [PORTAL, WALK];
    t.store.apply(snap(steps, 0));
    const trip = track(t.controller.follow());
    await t.tick();
    for (let s = 0; s < 200; s++) { t.me.x = 1.5 * s; await t.tick(S); }
    expect(trip.out).toBeNull();
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    t.store.apply(snap(steps, 1));
    await t.tick();
    t.calls[1]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('after a replan the steps of the NEW route earn credit again (maxCurrent stays for stepsDone, it is not what a step is compared with)', async () => {
    const t = setup();
    const A = [PORTAL, PORTAL, PORTAL];
    const B = [{ ...PORTAL, x: PORTAL.x + 1 }, { ...PORTAL, x: PORTAL.x + 1 }, WALK];
    t.store.apply(snap(A, 0));
    const trip = track(t.controller.follow());
    await standStill(t, A, 0, 60);
    await standStill(t, A, 1, 60); // A's third step is now running, and maxCurrent is 2
    await t.tick(60 * S);
    t.store.apply(snap(B, 0)); // the server replans: a different route, counting from step 0 again
    await t.tick();
    await t.tick(70 * S); // B's first step: 130 s since A's last completed step, but the replan was progress
    expect(trip.out).toBeNull();
    t.calls[3]!.resolve({ result: 'ok', message: '' });
    t.store.apply(snap(B, 1)); // B's step 1 is below maxCurrent (2) and must still be credited
    await t.tick();
    await t.tick(70 * S);
    expect(trip.out).toBeNull();
    t.calls[4]!.resolve({ result: 'ok', message: '' });
    t.store.apply(snap(B, 2));
    await t.tick();
    t.calls[5]!.resolve({ result: 'ok', message: '' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived' });
  });

  it('a character that is not in the world (no position) is not progress', async () => {
    const t = setup();
    (t.host as { position: () => FollowMe | null }).position = () => null;
    t.store.apply(snap([PORTAL], 0));
    const trip = track(t.controller.follow());
    await t.tick(WINDOW + 3 * S + ABORT_GRACE_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });
});

// ------------------------------------------------------------------------------------------------------------------------ arriveIn: a trip FOR an area

describe('travel controller: arriveIn ends the trip inside the set', () => {
  const SET = [0x01e2];
  const OUT = 0x0007;
  const IN = 0x01e2;

  it('a portal that lands inside the set ends the trip arrived; the walk step to the server\'s spot is never started and the server route is dropped', async () => {
    const t = setup();
    t.where.lb = OUT;
    const trip = track(t.controller.start(0, { arriveIn: SET }));
    await t.tick();
    t.store.apply(pending(0));
    await t.tick(50);
    t.store.apply(snap([PORTAL, WALK], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0']);
    t.where.lb = IN; // the portal landed
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, WALK], 1, 0)); // the server advanced to the walk step
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0x01E2)' });
    expect(t.log).toEqual(['usePortal@0', 'halt']); // no walk@1
    expect(t.stops).toHaveLength(1);
    expect(t.controller.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the portal step is cut as soon as the body is inside the set, even while the host action is still running', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([PORTAL, WALK], 0, 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0']);
    t.where.lb = IN;
    await t.tick(PROGRESS_POLL_MS + 10);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0x01E2)' });
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    expect(t.log).toEqual(['usePortal@0', 'halt']);
  });

  it('a portal that lands OUTSIDE the set still walks on (control)', async () => {
    const t = setup();
    t.where.lb = OUT;
    const trip = track(t.controller.start(0, { arriveIn: SET }));
    await t.tick();
    t.store.apply(pending(0));
    await t.tick(50);
    t.store.apply(snap([PORTAL, WALK], 0, 0));
    await t.tick();
    t.where.lb = 0x0008; // landed in another landblock, not the set
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, WALK], 1, 0));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    expect(trip.out).toBeNull();
    t.calls[1]!.resolve({ result: 'ok', message: 'arrived' });
    t.store.apply(cleared(NavClearReason.Arrived, 0));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'arrived' });
    expect(t.stops).toHaveLength(0);
  });

  it('a walk that enters the set partway ends the trip there, with the walk still running', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([WALK_NO_CELL], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    await t.tick(5 * PROGRESS_POLL_MS);
    expect(trip.out).toBeNull(); // still outside
    t.where.lb = IN;
    await t.tick(PROGRESS_POLL_MS + 10);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0x01E2)' });
    expect(t.calls[0]!.ctl.alive()).toBe(false);
    expect(t.log).toEqual(['walk@0', 'halt']);
    expect(t.stops).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('without arriveIn the landblock is never consulted: the same landing walks on (control)', async () => {
    const t = setup();
    t.where.lb = IN;
    t.store.apply(snap([PORTAL, WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.calls[0]!.resolve({ result: 'ok', message: '' });
    t.store.apply(snap([PORTAL, WALK], 1));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    expect(trip.out).toBeNull();
  });

  it('a host that cannot say its landblock never ends an arriveIn trip early', async () => {
    const t = setup();
    (t.host as { landblock?: unknown }).landblock = undefined;
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(5 * PROGRESS_POLL_MS);
    expect(trip.out).toBeNull();
    expect(t.log).toEqual(['walk@0']);
  });
  it('a trip that STARTS inside the set (a stale cell: a portal that leaves from inside it has not moved the sent cell yet) ends at once: the Start went out, no host action runs, and the server route is dropped right behind it', async () => {
    const t = setup();
    t.where.lb = IN;
    t.deps.startRoute = (i) => { t.started.push(i); t.store.apply(pending(i)); return true; }; // the feed publishes the request at once
    const trip = track(t.controller.start(0, { arriveIn: SET }));
    await t.tick();
    expect(t.started).toEqual([0]);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0x01E2)' });
    expect(t.log).toEqual(['halt']); // no portal, no walk
    expect(t.stops).toHaveLength(1);
    expect(t.controller.running).toBe(false);
  });

  it('a second trip started right after an inside-set end runs its own route: the first trip\'s walk still unwinding (and answering late) does not touch it', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([WALK_NO_CELL], 0));
    const first = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    const stale = t.calls[0]!;
    t.where.lb = IN;
    await t.tick(PROGRESS_POLL_MS + 10);
    expect(first.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0x01E2)' });
    expect(stale.ctl.alive()).toBe(false);
    // The next step's trip starts at once: a new route for another indicator, walked from outside the set.
    t.where.lb = OUT;
    t.store.apply(cleared(NavClearReason.Stopped));
    const second = track(t.controller.start(0, { arriveIn: SET }));
    await t.tick(START_GAP_MS + 10);
    t.store.apply(pending(0));
    await t.tick(50);
    t.store.apply(snap([WALK], 0, 0));
    await t.tick();
    expect(t.log.filter((l) => l.startsWith('walk'))).toEqual(['walk@0', 'walk@0']); // the second trip started its own walk
    stale.resolve({ result: 'stuck', message: 'late answer of the first trip' }); // the dead walk answers late
    await t.tick(100);
    expect(second.out).toBeNull(); // not failed or ended by it
    expect(t.controller.running).toBe(true);
    t.calls[1]!.resolve({ result: 'ok', message: 'arrived' });
    t.store.apply(cleared(NavClearReason.Arrived, 0));
    await t.tick();
    expect(second.out).toMatchObject({ result: 'arrived', detail: 'arrived' });
    expect(t.controller.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------ arriveIn: a known target wins over the set

describe('travel controller: a trip with a known target arrives at it, not at the landblock edge', () => {
  const SET = [0xdf61];
  const ARCH_SIDE = 0xdf60;
  const ROOM_LB = 0xdf61;

  it('the Castle replay: the walk crosses the seam into the set at the entry arch, 20+ m from the room, and goes on; it arrives only at the point', async () => {
    const t = setup();
    t.where.lb = ARCH_SIDE;
    t.me.x = 0; t.me.y = 0; t.me.z = 0;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.where.lb = ROOM_LB; // the arch: the body is in the set, still far from the target
    await t.tick(6 * PROGRESS_POLL_MS);
    expect(trip.out).toBeNull();
    expect(t.calls[0]!.ctl.alive()).toBe(true);
    expect(t.stops).toHaveLength(0); // the server route is not dropped
    expect(t.log).toEqual(['walk@0']); // no fresh walk was planned either
    t.calls[0]!.resolve({ result: 'ok', message: 'arrived' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'arrived' });
    expect(t.stops).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the same walk with no cell (no exact target) still ends the trip on entering the set', async () => {
    const t = setup();
    t.where.lb = ARCH_SIDE;
    t.store.apply(snap([WALK_NO_CELL], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.where.lb = ROOM_LB;
    await t.tick(PROGRESS_POLL_MS + 10);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
    expect(t.stops).toHaveLength(1);
  });

  it('a route that ends in a known-target walk after a portal that lands OUTSIDE the set: crossing into the set later does not end it', async () => {
    const t = setup();
    t.where.lb = 0x0007;
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 0, 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.where.lb = ARCH_SIDE; // landed beside the set
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 1, 0));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    t.where.lb = ROOM_LB;
    await t.tick(6 * PROGRESS_POLL_MS);
    expect(trip.out).toBeNull();
    expect(t.stops).toHaveLength(0);
  });

  it('a portal that lands inside the set ends the trip as today, though the route goes on to a known-target walk', async () => {
    const t = setup();
    t.where.lb = 0x0007;
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 0, 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.where.lb = ROOM_LB; // the portal landed in the set
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 1, 0));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
    expect(t.log).toEqual(['usePortal@0', 'halt']); // the walk to the room is not started
    expect(t.stops).toHaveLength(1);
  });

  it('a trip that follows a held route whose end is a known-target walk, starting inside the set, walks to the target (it does not end at once)', async () => {
    const t = setup();
    t.where.lb = ROOM_LB;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(3 * PROGRESS_POLL_MS);
    expect(t.log).toEqual(['walk@0']);
    expect(trip.out).toBeNull();
    expect(t.stops).toHaveLength(0);
  });

  it('a portal that lands late (the landing is not seen for a few passes): the body is in the set when the route advances to the known-target walk, and the trip ends there', async () => {
    const t = setup();
    t.where.lb = null; // in portal space the landblock is unknown
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 0, 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0']);
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    await t.tick(CONFIRM_JUMP_MS - 200); // several loop passes inside the confirm-jump wait, the landing still unseen
    expect(trip.out).toBeNull();
    t.where.lb = ROOM_LB;
    t.store.apply(snap([PORTAL, CASTLE_ROOM], 1, 0)); // the server replans from the landing: the walk is now the current, last step
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
    expect(t.log).toEqual(['usePortal@0', 'halt']); // no walk
  });
});

// ------------------------------------------------------------------------------------------------------------------------ arriveIn: being in the set is the floor

describe('travel controller: a failure after the body entered the set ends the trip arrived', () => {
  const SET = [0xdf61];
  const OUT = 0xdf60;
  const IN = 0xdf61;

  it('a known-target walk that enters the set and then stalls: arrived inside the set, not a timeout', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.where.lb = IN;
    await t.tick(DEFAULT_TRAVEL_LIMITS.progressMs + 5 * PROGRESS_POLL_MS);
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0xDF61)' });
    expect(t.stops).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the same stall OUTSIDE the set still fails timeout (control)', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(DEFAULT_TRAVEL_LIMITS.progressMs + 5 * PROGRESS_POLL_MS);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('a walk that ends ok a floor below, inside the set: arrived inside the set', async () => {
    const t = setup({ auto: { walk: { result: 'ok', message: 'arrived' } } });
    t.where.lb = IN; // the walk's whole life is spent in the set
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(30_000);
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0xDF61)' });
    expect(t.log.filter((l) => l.startsWith('walk')).length).toBeGreaterThanOrEqual(2); // it did try the walk, twice
  });

  it('the same walk a floor below OUTSIDE the set still fails (control)', async () => {
    const t = setup({ auto: { walk: { result: 'ok', message: 'arrived' } } });
    t.where.lb = OUT;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(30_000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'elevated-goal' });
  });

  it('a server clear with a failure reason (NoRoute) after the body entered the set: arrived inside the set', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.where.lb = IN;
    t.store.apply(cleared(NavClearReason.NoRoute));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0xDF61)' });
  });

  it('a NoRoute clear OUTSIDE the set still fails (control)', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.store.apply(cleared(NavClearReason.NoRoute));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'noroute' });
  });

  it('a cancellation inside the set stays cancelled', async () => {
    const t = setup();
    t.where.lb = IN;
    t.store.apply(snap([CASTLE_ROOM], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick(100);
    t.controller.cancel();
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'cancelled' });
  });

  /** A start trip on a known-target walk, the walk running, and the body then at `lb` (the latch is true; the set rule is held off). */
  async function runningKnownTarget(t: ReturnType<typeof setup>, lb: number) {
    t.where.lb = OUT;
    const trip = track(t.controller.start(0, { arriveIn: SET }));
    await t.tick();
    t.store.apply(pending(0));
    await t.tick(50);
    t.store.apply(snap([CASTLE_ROOM], 0, 0));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    t.where.lb = lb;
    await t.tick(3 * PROGRESS_POLL_MS);
    t.calls[0]!.resolve({ result: 'moved', message: 'walked' }); // the step is over and the trip is waiting
    await t.tick(100);
    return trip;
  }

  it('body in the set, the server then replans (Pending) past planWaitMs: arrived inside the set, not a plan-wait timeout', async () => {
    const t = setup();
    const trip = await runningKnownTarget(t, IN);
    expect(trip.out).toBeNull();
    t.store.apply(pending(0));
    await t.tick(DEFAULT_TRAVEL_LIMITS.planWaitMs + 2000);
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0xDF61)' });
  });

  it('the same Pending OUTSIDE the set still fails timeout (control)', async () => {
    const t = setup();
    const trip = await runningKnownTarget(t, OUT);
    t.store.apply(pending(0));
    await t.tick(DEFAULT_TRAVEL_LIMITS.planWaitMs + 2000);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('body in the set, another indicator\'s route then replaces this one: arrived inside the set, not stopped', async () => {
    const t = setup();
    const trip = await runningKnownTarget(t, IN);
    t.store.apply(snap([WALK_NO_CELL], 0, 5));
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'inside set (landblock 0xDF61)' });
  });

  it('the same foreign route OUTSIDE the set still fails stopped (control)', async () => {
    const t = setup();
    const trip = await runningKnownTarget(t, OUT);
    t.store.apply(snap([WALK_NO_CELL], 0, 5));
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stopped' });
  });
});

// ------------------------------------------------------------------------------------------------------------------------ TripOptions.goal: the next action's own place

describe('travel controller: a trip goal replaces the server\'s end', () => {
  const SET = [0xdf61];
  const OUT = 0xdf60;
  const IN = 0xdf61;
  /** The server's end: a loft off a side ramp (live run 9). */
  const LOFT: NavStep = { ...WALK, cell: 0xdf61010f, x: 79.76, y: 33.35, z: 26.36, label: 'Walk to the loft' };
  /** The next action's place: the baked spawn, in the same landblock, 20+ m from the loft. */
  const GOAL = { cell: 0xdf610120, x: 33.9, y: 60.2, z: 18 };
  const goalPoint = stepPoint({ ...WALK, cell: GOAL.cell, x: GOAL.x, y: GOAL.y, z: GOAL.z });
  const loftPoint = stepPoint(LOFT);

  it('run 9: the body walks to the goal, one walk, never to the server\'s point; crossing the set edge on the way does not end or reset it', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([LOFT], 0));
    const trip = track(t.controller.follow({ arriveIn: SET, goal: GOAL }));
    await t.tick();
    expect(t.log).toEqual(['walk@0']);
    expect(t.calls[0]!.point).toEqual(goalPoint);
    expect(t.calls[0]!.point).not.toEqual(loftPoint);
    t.where.lb = IN; // the arch: in the set, far from the goal
    await t.tick(6 * PROGRESS_POLL_MS);
    expect(trip.out).toBeNull();
    expect(t.calls[0]!.ctl.alive()).toBe(true); // the same walk is still going
    expect(t.log).toEqual(['walk@0']); // a single planned walk, no reset
    expect(t.stops).toHaveLength(0);
    t.me.z = goalPoint.z;
    t.calls[0]!.resolve({ result: 'ok', message: 'arrived' });
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', reason: null, detail: 'arrived at the trip goal' });
    expect(t.log).toEqual(['walk@0', 'halt']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no goal: the same route walks to the server\'s point (control)', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([LOFT], 0));
    track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    expect(t.calls[0]!.point).toEqual(loftPoint);
  });

  it('a goal on a route that ends in a portal changes nothing: the portal runs, and a landing in the set ends the trip as today', async () => {
    const t = setup();
    t.where.lb = 0x0007;
    t.store.apply(snap([PORTAL, LOFT], 0, 0));
    const trip = track(t.controller.follow({ arriveIn: SET, goal: GOAL }));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0']);
    t.where.lb = IN;
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, LOFT], 1, 0));
    await t.tick();
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
    expect(t.log).toEqual(['usePortal@0', 'halt']);
  });

  it('a goal on a route with portal then walk, the portal landing OUTSIDE the set: the walk goes to the goal', async () => {
    const t = setup();
    t.where.lb = 0x0007;
    t.store.apply(snap([PORTAL, LOFT], 0, 0));
    track(t.controller.follow({ arriveIn: SET, goal: GOAL }));
    await t.tick();
    t.where.lb = OUT;
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, LOFT], 1, 0));
    await t.tick();
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    expect(t.calls[1]!.point).toEqual(goalPoint);
  });

  it('a goal walk that fails inside the set still ends arrived inside the set (the floor)', async () => {
    // The walk stalls with the body standing in the set.
    const stall = setup();
    stall.where.lb = OUT;
    stall.store.apply(snap([LOFT], 0));
    const trip = track(stall.controller.follow({ arriveIn: SET, goal: GOAL }));
    await stall.tick();
    stall.where.lb = IN;
    await stall.tick(DEFAULT_TRAVEL_LIMITS.progressMs + 5 * PROGRESS_POLL_MS);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
  });

  it('the goal walk gets stuck OUTSIDE the set: the trip fails (stuck), it is not arrived', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([LOFT], 0));
    const trip = track(t.controller.follow({ arriveIn: SET, goal: GOAL }));
    await t.tick();
    t.calls[0]!.resolve({ result: 'stuck', message: 'no way on' });
    await t.tick(100);
    t.calls[1]!.resolve({ result: 'stuck', message: 'no way on' }); // tried once more
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stuck' });
  });

  it('the same stuck walk with the body INSIDE the set ends arrived inside the set (the floor)', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([LOFT], 0));
    const trip = track(t.controller.follow({ arriveIn: SET, goal: GOAL }));
    await t.tick();
    t.where.lb = IN;
    await t.tick(100);
    t.calls[0]!.resolve({ result: 'stuck', message: 'no way on' });
    await t.tick(100);
    t.calls[1]!.resolve({ result: 'stuck', message: 'no way on' }); // tried once more
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0xDF61)' });
  });

  it('with no goal, the server\'s Arrived after a failed walk is still an arrival (control: unchanged)', async () => {
    const t = setup();
    t.where.lb = OUT;
    t.store.apply(snap([LOFT], 0));
    const trip = track(t.controller.follow({ arriveIn: SET }));
    await t.tick();
    t.calls[0]!.resolve({ result: 'stuck', message: 'no way on' });
    t.store.apply(cleared(NavClearReason.Arrived));
    await t.tick(100);
    expect(trip.out).toMatchObject({ result: 'arrived', detail: 'arrived' });
  });
});

describe('travel controller: waits that used to have no end of their own', () => {
  it('after a jump nothing is done until the character is out of portal space', async () => {
    const t = setup();
    let inWorld = true;
    t.host.inWorld = () => inWorld;
    t.store.apply(snap([PORTAL, WALK], 0));
    track(t.controller.follow());
    await t.tick();
    inWorld = false;
    t.calls[0]!.resolve({ result: 'ok', message: 'went through' });
    t.store.apply(snap([PORTAL, WALK], 1));
    await t.tick(5000);
    expect(t.log).toEqual(['usePortal@0']);
    inWorld = true;
    await t.tick(500);
    expect(t.log).toEqual(['usePortal@0', 'walk@1']);
    t.controller.cancel();
    await t.tick(ABORT_GRACE_MS);
  });

  it('busy with a route of the same indicator held: the route is left alone', async () => {
    const t = setup({ sendOk: false });
    t.store.apply(snap([WALK], 0, 0));
    expect(await t.controller.start(0)).toMatchObject({ result: 'failed', reason: 'busy' });
    expect(t.stops).toHaveLength(0);
  });

  it('another indicator\'s route replaces the followed one: the trip stops and leaves that route alone', async () => {
    const t = setup();
    t.store.apply(snap([WALK], 0));
    const trip = track(t.controller.follow());
    await t.tick();
    t.store.apply(snap([WALK_NO_CELL], 0, 5));
    await t.tick(ABORT_GRACE_MS + 100);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'stopped' });
    expect(t.stops).toHaveLength(0);
  });

  it('a goal walk that ends below the goal is walked again carrying the height', async () => {
    const elevated: Array<boolean | undefined> = [];
    const t = setup();
    t.host.walk = (a): Promise<HostResult> => { elevated.push(a.elevated); return Promise.resolve({ result: 'ok', message: '' }); };
    t.store.apply(snap([WALK], 0));
    expect(WALK.cell & 0xffff).toBeLessThan(0x100); // outdoors: only there does a walk carry the height as a flag
    const trip = track(t.controller.follow({ goal: { cell: WALK.cell, x: WALK.x, y: WALK.y, z: WALK.z + 9 } }));
    await t.tick(500);
    expect(elevated).toEqual([false, true]);
    expect(trip.out).toMatchObject({ result: 'failed', reason: 'elevated-goal' });
  });
});

