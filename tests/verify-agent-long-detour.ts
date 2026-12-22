/**
 * Three rules that ended a correct long way round (FacilityHubColier, landblock 0x01AE, 2026-12-22):
 *  1. the circle check ended a walk that had ruled out a doorway and was going back over ground it stood on before it knew;
 *  2. the travel host's shared ceiling gave up while the doorway route left was still getting shorter (789 m, 664 m);
 *  3. a door noted locked with a key never tried on it was left out of every later route.
 * And the playtest's reset between attempts, and the route line that names the doors left out.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkProgress } from '../packages/renderer/src/agent/AgentApi.ts';
import { NO_PROGRESS_EXTRA_MAX_MS, NO_PROGRESS_MS, createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const DOOR = 0x8000004e;
const ITEM_KEY = 0x4000;
const key = (guid: number, name: string): AgentItem => ({ guid, name, where: 'pack', itemType: ITEM_KEY }) as AgentItem;

describe('the travel host: a doorway route that gets shorter is progress with no ceiling', () => {
  async function watch(): Promise<{ clock: { t: number }; body: { x: number; y: number; z: number }; giveUp: () => string | null; progress: WalkProgress; gained: { n: number } }> {
    const clock = { t: 0 };
    const body = { x: 500, y: 500, z: 0 };
    const gained = { n: 0 };
    let opts: Record<string, unknown> | null = null;
    const api = {
      self: () => ({ pos: body, cell: '0x01ae0273' }), nearby: () => [], inventory: () => [], status: () => ({ screen: 'world' }), currentSeq: () => 0, eventsSince: () => [],
      stopMoving: () => ({ ok: true, message: '' }), groundZAt: () => null,
      walkTo: (_t: string, o: Record<string, unknown>) => { opts = o; return new Promise<never>(() => {}); },
    } as unknown as AgentApi;
    const host = createAgentTravelHost(api, { now: () => clock.t, sleep: () => Promise.resolve() });
    void host.walk({ kind: 'walk', step: 0, label: 'Walk', point: { x: 530, y: 500, z: 0 }, within: 3, indoor: true, distanceM: 30 }, { alive: () => true, gained: () => { gained.n++; } });
    for (let i = 0; i < 5 && !opts; i++) await Promise.resolve();
    const o = opts as unknown as { giveUp: () => string | null; progress: WalkProgress };
    return { clock, body, giveUp: o.giveUp, progress: o.progress, gained };
  }

  it('a way round of 790 m that leads away from the goal is walked for minutes', async () => {
    const w = await watch();
    w.progress.routeLeftM = 790;
    expect(w.giveUp()).toBeNull();
    let why: string | null = null;
    // 2 m/s for 6 minutes, the straight line growing all the way.
    for (let s = 1; s <= 360 && why === null; s++) { w.clock.t = s * 1000; w.body.x -= 1; w.progress.routeLeftM = 790 - 2 * s; why = w.giveUp(); }
    expect(why).toBeNull();
    expect(w.gained.n).toBeGreaterThan(100);
    expect(w.progress.gains).toBe(w.gained.n);
    // Then it stands: given up as fast as ever.
    for (let s = 361; s <= 500 && why === null; s++) { w.clock.t = s * 1000; why = w.giveUp(); }
    expect(why).toMatch(/no nearer the goal/);
    expect(w.clock.t).toBeLessThanOrEqual(360_000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 1000);
  });

  it('a route the walk took for a doorway newly ruled out is measured against itself', async () => {
    const w = await watch();
    w.progress.routeLeftM = 40;
    w.giveUp();
    w.clock.t = 1000; w.progress.routeEpoch = 1; w.progress.routeNews = 1; w.progress.routeLeftM = 790;
    w.giveUp();
    let why: string | null = null;
    for (let s = 2; s <= 200 && why === null; s++) { w.clock.t = s * 1000; w.progress.routeLeftM = 790 - 2 * s; why = w.giveUp(); }
    expect(why).toBeNull();
  });

  it('GUARD: a route that flips between two, or a length that goes up and down, earns nothing past its best', async () => {
    const w = await watch();
    w.progress.routeLeftM = 500;
    w.giveUp();
    w.clock.t = 1000; w.progress.routeLeftM = 490; w.giveUp();
    let why: string | null = null;
    let s = 1;
    while (why === null && s < 300) {
      s++;
      w.clock.t = s * 1000;
      // Route A for two polls, then route B for two, each getting shorter while it is held, neither under the best of 490.
      if (s % 2 === 0) w.progress.routeEpoch++;
      w.progress.routeLeftM = [650, 600, 530, 495][s % 4]!;
      why = w.giveUp();
    }
    expect(why).toMatch(/no nearer the goal/);
    expect(w.clock.t).toBeLessThanOrEqual(1000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 1000);
    expect(w.gained.n).toBe(1);
  });
});

describe('the walker (AgentApi): long ways round and locked doors', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('a walk that rules out a doorway and goes back over its own path for minutes is not "going round in circles"', async () => {
    host.me.x = 80; host.me.y = 40;
    host.wall = (x, y) => x > 89.6 && x < 90.4 && y > 195 && y < 205;
    const door = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 89.1, y: 200 });
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 100, y: 200 });
    // As a planner, the way round names only what is still ahead: first back south past the start, then east, then north.
    let south = false, east = false;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: unknown[] }) => {
      if (!opts?.closed?.length) return [{ x: 80, y: 200, z: 94 }, { x: 90, y: 200, z: 94 }, to];
      return [...(south ? [] : [{ x: 80, y: 40, z: 94 }]), ...(east ? [] : [{ x: 100, y: 40, z: 94 }]), to];
    }) as typeof host.route;
    const move = host.physics.bind(host);
    let ruled = false;
    host.physics = (dt: number) => {
      move(dt);
      ruled ||= host.me.y > 195;
      south ||= ruled && host.me.y < 43;
      east ||= south && host.me.x > 97;
    };
    const use = host.use;
    host.use = (g: number) => { if (g === door.guid) api.pushChat("You can't open or close this Door that way", 0x1a); return use(g); };
    const p = api.walkTo('Skeleton Warrior', { within: 2, timeoutMs: 400_000 });
    run(api, host, 420_000);
    const r = await p;
    expect(lines.some((l) => /routing round it/.test(l)), lines.join('\n')).toBe(true);
    expect(r.message, lines.filter((l) => !/walk leg straight/.test(l)).join('\n')).not.toMatch(/went round in circles/);
    expect(r.ok, `${r.message}\n${lines.slice(-30).join('\n')}`).toBe(true);
  });

  it('a walk whose caller sees the route get shorter keeps going past its own time limit', async () => {
    host.me.x = 80; host.me.y = 40;
    const progress: WalkProgress = { tierStarts: 0, routeLeftM: null, routeEpoch: 0 };
    let asked = 0;
    const p = api.walkTo('400m east', { timeoutMs: 30_000, progress, giveUp: () => { if (++asked % 50 === 0) progress.gains = (progress.gains ?? 0) + 1; return null; } });
    run(api, host, 130_000);
    const r = await p;
    expect(r.ok, r.message).toBe(true);
    // The control: the same walk with no gain is cut by that limit.
    host.me.x = 80; host.me.y = 40;
    const q = api.walkTo('400m east', { timeoutMs: 30_000 });
    run(api, host, 60_000);
    expect((await q).message).toMatch(/timed out/);
  });

  /** A box round (80, 40) whose only doorway (west wall) holds a door locked by the server, with a route the plan can close. */
  function lockedDoorway(): { closed: () => number; walk: () => Promise<AgentResult>; tried: () => string[]; unlock: () => void; relock: () => void } {
    let shut = true, unlocked = false;
    host.me.x = 74; host.me.y = 40;
    const door = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 75.8, y: 40 });
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
    host.wall = (x, y) => Math.abs(x - 76.5) < 0.4 && y > 30 && y < 50 && (y < 39.4 || y > 40.6 || shut);
    let lastClosed = 0;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: unknown[] }) => {
      lastClosed = opts?.closed?.length ?? 0;
      return lastClosed ? null : [{ x: 76.5, y: 40, z: 94 }, to];
    }) as typeof host.route;
    const use = host.use;
    host.use = (g: number) => {
      if (g === door.guid && shut) { if (unlocked) { shut = false; door.physicsState = 0x4; } else api.pushChat('The door is locked!'); }
      return use(g);
    };
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
      if (host.inv.find((i) => i.guid === src)?.name === 'Right Key') { shut = false; door.physicsState = 0x4; api.pushChat('The Door has been unlocked.'); }
      else api.pushChat("The key doesn't fit this lock.");
      return true;
    };
    return {
      unlock: () => { unlocked = true; },
      relock: () => { shut = true; unlocked = false; door.physicsState = 0; },
      closed: () => lastClosed,
      walk: async () => { const p = api.walkTo('Skeleton Warrior', { within: 1.5 }); run(api, host, 90_000); return p; },
      tried: () => host.sent.filter((s) => /^use(with)? /.test(s)),
    };
  }

  it('a door noted locked with a key never tried on it is planned through, and the key opens it', async () => {
    const w = lockedDoorway();
    host.inv.push(key(0x90000001, 'Right Key'));
    api.pushChat('The door is locked!'); // an answer to an earlier Use, with no ladder run since
    const r = await w.walk();
    expect(r.ok, `${r.message}\n${lines.join('\n')}`).toBe(true);
    expect(w.tried()).toContain(`usewith 90000001 ${DOOR.toString(16)}`);
  });

  it('GUARD: a door refused by every carried key is not visited again; a key picked up later gives it another try', async () => {
    const w = lockedDoorway();
    host.inv.push(key(0x90000001, 'Wrong Key'));
    const first = await w.walk();
    expect(first.ok).toBe(false);
    const after = w.tried().length;
    expect(after).toBeGreaterThan(0);
    const second = await w.walk();
    expect(second.ok).toBe(false);
    expect(w.tried()).toHaveLength(after);
    host.inv.push(key(0x90000002, 'Right Key'));
    host.me.x = 74; host.me.y = 40;
    const third = await w.walk();
    expect(third.ok, `${third.message}\n${lines.join('\n')}`).toBe(true);
    expect(w.tried().filter((s) => s.startsWith('usewith 90000001'))).toHaveLength(1);
  });

  it('a door noted with nothing to try is left out until a key is picked up, and the route line names it once', async () => {
    const w = lockedDoorway();
    api.pushChat('The door is locked!');
    const first = await w.walk();
    expect(first.ok).toBe(false);
    expect(w.tried()).toEqual([]);
    const named = lines.filter((l) => /walk route: no doorway route .*1 left out.*doors: Door #8000004e\)/.test(l));
    expect(named.length, lines.join('\n')).toBe(1);
    host.inv.push(key(0x90000002, 'Right Key'));
    host.me.x = 74; host.me.y = 40;
    const second = await w.walk();
    expect(second.ok, second.message).toBe(true);
  });

  it('a ladder cut short three times on a door leaves it out, until another key or pick is carried', async () => {
    const w = lockedDoorway();
    host.inv.push({ guid: 0x90000003, name: 'Lockpick', where: 'pack', itemType: ITEM_KEY, objectDescFlags: 0x20000 } as AgentItem);
    host.skillList = () => [{ id: AgentApi.LOCKPICK_SKILL_ID, training: 'trained' }] as never;
    host.useWithTarget = (src: number, target: number) => { host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`); api.pushChat('You have failed to pick the lock.'); return true; };
    const visits = (): number => host.sent.filter((s) => s === `use ${DOOR.toString(16)}`).length;
    // Each walk is ended by its caller as soon as a pick was sent, before the ladder ends.
    const cut = async (): Promise<void> => {
      host.me.x = 74; host.me.y = 40;
      const before = host.sent.filter((s) => s.startsWith('usewith')).length;
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, giveUp: () => (host.sent.filter((s) => s.startsWith('usewith')).length > before ? 'the caller stopped the walk' : null) });
      run(api, host, 90_000);
      await p;
    };
    for (let i = 0; i < 6; i++) await cut();
    expect(visits(), lines.join('\n')).toBe(3);
    host.inv.push(key(0x90000001, 'Wrong Key'));
    await cut();
    expect(visits()).toBe(4);
    await cut();
    expect(visits()).toBe(5);
    for (let i = 0; i < 4; i++) await cut();
    expect(visits()).toBe(6);
  });

  const PICK: AgentItem = { guid: 0x90000003, name: 'Lockpick', where: 'pack', itemType: ITEM_KEY, objectDescFlags: 0x20000 } as AgentItem;
  const skill = (training: 'trained' | 'untrained'): void => { host.skillList = () => [{ id: AgentApi.LOCKPICK_SKILL_ID, training }] as never; };
  const count = (re: RegExp): number => host.sent.filter((s) => re.test(s)).length;
  const visits = (): number => count(/^use 8000004e$/);
  const said = (re: RegExp): number => lines.filter((l) => re.test(l)).length;
  /** A walk to the skeleton, ended by its caller as soon as `when` says so (never, without it). */
  async function walkFrom(when: () => boolean = () => false): Promise<AgentResult> {
    host.me.x = 74; host.me.y = 40;
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, giveUp: () => (when() ? 'the caller stopped the walk' : null) });
    run(api, host, 90_000);
    return p;
  }
  /** Ends the walk once it has sent `n` more items at the door (so n - 1 of them were answered). */
  const afterSends = (n: number): (() => boolean) => { const before = count(/^usewith/); return () => count(/^usewith/) >= before + n; };
  /** Ends the walk once a ladder has started, before it sends anything. */
  const beforeAnySend = (): (() => boolean) => { const before = said(/is locked; trying the keys you carry/); return () => said(/is locked; trying the keys you carry/) > before; };
  /** The server: `right` unlocks (and says so), a pick fails, any other key does not fit. */
  const lockServer = (w: { unlock: () => void }, right: number): void => {
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
      if (src === right) { w.unlock(); api.pushChat('The Door has been unlocked.'); }
      else api.pushChat(src === PICK.guid ? 'You have failed to pick the lock.' : "The key doesn't fit this lock.");
      return true;
    };
  };

  it('walks cut after one key each still reach the fifth key of six: a key refused is progress', async () => {
    const w = lockedDoorway();
    for (let i = 1; i <= 6; i++) host.inv.push(key(0x90000010 + i, `Key ${i}`));
    lockServer(w, 0x90000015);
    for (let i = 0; i < 5; i++) await walkFrom(afterSends(2));
    expect(count(/^usewith 90000015 /), lines.join('\n')).toBeGreaterThan(0);
  });

  it('a right key picked up after three cut pick attempts is tried, even when that visit is cut before anything is sent', async () => {
    const w = lockedDoorway();
    host.inv.push(PICK);
    skill('trained');
    lockServer(w, 0x90000002);
    for (let i = 0; i < 3; i++) await walkFrom(afterSends(1));
    host.inv.push(key(0x90000002, 'Right Key'));
    await walkFrom(beforeAnySend());
    expect(count(/^usewith 90000002 /)).toBe(0);
    const r = await walkFrom();
    expect(count(/^usewith 90000002 /), lines.join('\n')).toBe(1);
    expect(r.ok, r.message).toBe(true);
  });

  it('a pick looted by an untrained character, after its keys were all refused, does not bring the door back', async () => {
    const w = lockedDoorway();
    skill('untrained');
    host.inv.push(key(0x90000001, 'Wrong Key'));
    lockServer(w, 0x90000002);
    await walkFrom();
    const before = visits();
    expect(before).toBeGreaterThan(0);
    host.inv.push(PICK);
    await walkFrom();
    expect(visits(), lines.join('\n')).toBe(before);
    expect(count(new RegExp(`^usewith ${PICK.guid.toString(16)} `))).toBe(0);
  });

  it('a key that opens the door without a word leaves no count behind', async () => {
    const w = lockedDoorway();
    host.inv.push(key(0x90000001, 'Quiet Key'));
    host.useWithTarget = (src: number, target: number) => { host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`); w.unlock(); return true; };
    for (let i = 0; i < 2; i++) { w.relock(); const r = await walkFrom(); expect(r.ok, r.message).toBe(true); }
    w.relock();
    await walkFrom(beforeAnySend());
    const before = visits();
    await walkFrom(beforeAnySend());
    expect(visits(), lines.join('\n')).toBe(before + 1);
  });

  it('two cut attempts, one finished as failed, then a new key: the next cut visit is not the last', async () => {
    const w = lockedDoorway();
    host.inv.push(PICK);
    skill('trained');
    lockServer(w, 0x90000002);
    for (let i = 0; i < 2; i++) await walkFrom(afterSends(1));
    await walkFrom();
    expect(said(/did not open \(locked\)/)).toBeGreaterThan(0);
    host.inv.push(key(0x90000001, 'Wrong Key'));
    await walkFrom(beforeAnySend());
    const before = visits();
    await walkFrom(beforeAnySend());
    expect(visits(), lines.join('\n')).toBe(before + 1);
  });

  it('a ladder that unlocked the door starts the count again, though the walk ended before it saw the door open', async () => {
    const w = lockedDoorway();
    host.inv.push(key(0x90000002, 'Right Key'));
    lockServer(w, 0x90000002);
    for (let i = 0; i < 2; i++) await walkFrom(beforeAnySend());
    const unlockedBefore = said(/Right Key unlocked Door/);
    await walkFrom(() => said(/Right Key unlocked Door/) > unlockedBefore);
    expect(said(/Right Key unlocked Door/)).toBe(unlockedBefore + 1);
    w.relock();
    await walkFrom(beforeAnySend());
    const before = visits();
    await walkFrom(beforeAnySend());
    expect(visits(), lines.join('\n')).toBe(before + 1);
  });

  it('the count of a ladder cut short goes when the door is seen open', async () => {
    const w = lockedDoorway();
    host.inv.push({ guid: 0x90000003, name: 'Lockpick', where: 'pack', itemType: ITEM_KEY, objectDescFlags: 0x20000 } as AgentItem);
    host.useWithTarget = (src: number, target: number) => { host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`); api.pushChat('You have failed to pick the lock.'); return true; };
    const visits = (): number => host.sent.filter((s) => s === `use ${DOOR.toString(16)}`).length;
    const cut = async (): Promise<void> => {
      host.me.x = 74; host.me.y = 40;
      const before = host.sent.filter((s) => s.startsWith('usewith')).length;
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, giveUp: () => (host.sent.filter((s) => s.startsWith('usewith')).length > before ? 'the caller stopped the walk' : null) });
      run(api, host, 90_000);
      await p;
    };
    await cut();
    await cut();
    const door = host.objs.get(DOOR)!;
    door.physicsState = 0x4;
    run(api, host, 3000);
    door.physicsState = 0;
    for (let i = 0; i < 5; i++) await cut();
    expect(visits(), lines.join('\n')).toBe(5);
    expect(w.tried().length).toBeGreaterThan(0);
  });

  it('a door noted with nothing to try stays left out when what is picked up cannot be used (a pick, untrained)', async () => {
    const w = lockedDoorway();
    host.skillList = () => [{ id: AgentApi.LOCKPICK_SKILL_ID, training: 'untrained' }] as never;
    api.pushChat('The door is locked!');
    await w.walk();
    host.inv.push({ guid: 0x90000003, name: 'Lockpick', where: 'pack', itemType: ITEM_KEY, objectDescFlags: 0x20000 } as AgentItem);
    host.me.x = 74; host.me.y = 40;
    await w.walk();
    expect(w.tried()).toEqual([]);
  });

  it('forgetWalkerMemory empties every field on its list', () => {
    const inside = api as unknown as Record<string, unknown>;
    const collections = ['lockedDoors', 'doorKeys', 'doorSkipItems', 'doorTakesNoKey', 'doorUnfinished', 'doorsRefusedByHand', 'chaseBars', 'longStuck', 'aggroStall', 'monsterSeen', 'portalTrips', 'fellowPlaces', 'fellowPortalTaken'];
    const arrays = ['leapsFailed', 'leapsMade', 'deadEnds'];
    const single = ['lastNoRoute', 'lastLockedOnly', 'lineHint', 'lastTrip'];
    for (const f of collections) { const c = inside[f] as Set<number> | Map<number, unknown>; if (c instanceof Set) c.add(1); else c.set(1, {}); }
    for (const f of arrays) (inside[f] as unknown[]).push({});
    for (const f of single) inside[f] = {};
    api.forgetWalkerMemory();
    for (const f of collections) expect((inside[f] as { size: number }).size, f).toBe(0);
    for (const f of arrays) expect(inside[f], f).toEqual([]);
    for (const f of single) expect(inside[f], f).toBeNull();
  });

  it('forgetWalkerMemory: the next walk knows nothing of the door or the keys it refused', async () => {
    const w = lockedDoorway();
    host.inv.push(key(0x90000001, 'Wrong Key'));
    await w.walk();
    const after = w.tried().length;
    await w.walk();
    expect(w.tried()).toHaveLength(after);
    expect(api.forgetWalkerMemory()).toBe(true);
    host.me.x = 74; host.me.y = 40;
    await w.walk();
    expect(w.tried().filter((s) => s.startsWith('usewith 90000001'))).toHaveLength(2);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real Colier Mine (0x01AE): the way round, and what cut it', () => {
  it('with the blocked doorway ruled out, a door remembered as locked is what leaves no doorway route', async () => {
    const { cellStandPoint, findRouteViaOutside, loadCellGraph } = await import('../packages/renderer/src/agent/cellPath.ts');
    const graph = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x01ae0000);
    const from = cellStandPoint(graph, 0x01ae0273)!;
    const to = { x: 143.52, y: 3.31, z: -12 };
    // The logs' global points less the landblock's origin (192, 33408): the doorway (332.0, 33376.3), Door #701ae010 (286.8, 33338.0).
    const blocked = { x: 140, y: -31.7, z: -12 };
    const door010 = { x: 94.8, y: -70, z: -24 };
    const length = (closed: Array<{ x: number; y: number; z: number }>): number | null => {
      const r = findRouteViaOutside(graph, 0x01ae0273, from, 0x01ae0233, to, closed.length ? { closed } : {});
      if (!r) return null;
      const pts = [from, ...r];
      return Math.round(pts.slice(1).reduce((s, q, i) => s + Math.hypot(q.x - pts[i]!.x, q.y - pts[i]!.y), 0));
    };
    const found = { from, open: length([]), round: length([blocked]), noKeyDoor: length([blocked, door010]) };
    process.stdout.write(`COLIER ${JSON.stringify(found)}\n`);
    expect(found.open).not.toBeNull();
    expect(found.noKeyDoor).toBeNull();
    expect(found.round!).toBeGreaterThan(found.open! + 300);
  }, 120_000);
});
