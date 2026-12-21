/**
 * Travel has one path owner, walkTo (strict playtest 2026-12-17, TrainingAcademy, console trace strict-ta4):
 *  - a detour pre-plan took over an indoor walk that walkTo already had right, and kept aiming at the old room after a portal;
 *  - a teleport must end any walk at once, whatever the goal's distance;
 *  - a corpse looted by ac_loot is shut before the loot answers, so the client's own range-exit close (a late Use of the corpse) never fires;
 *  - an NPC on a straight travel leg is still walked round (by walkTo's own disks).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { runUseStep } from '../packages/renderer/src/agent/routeNodes.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const LB_X = 0xa9 * 192, LB_Y = 0xb4 * 192;

describe('travel: one path owner', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  const leg = (x: number, y: number, indoor = false) => ({ point: { x: LB_X + x, y: LB_Y + y, z: 94 }, within: 1, indoor, distanceM: Math.hypot(x - host.me.x, y - host.me.y) });
  const travel = () => createAgentTravelHost(api, { now: () => host.t, sleep: async (ms) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); } });
  const pump = async (n: number) => { for (let i = 0; i < n; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const spyWalks = (): string[] => {
    const walks: string[] = [];
    const orig = api.walkTo.bind(api);
    api.walkTo = ((target: string | number, o?: Parameters<AgentApi['walkTo']>[1]) => { walks.push(String(target)); return orig(target, o); }) as typeof api.walkTo;
    return walks;
  };
  const strafes = (): string[] => {
    const keys: string[] = [];
    const key = host.key;
    host.key = (k: string, down: boolean) => { if (down) keys.push(k); return key(k, down); };
    return keys;
  };
  const traceLines = (): string[] => [];

  it('a goal round a corner indoors: exactly one walkTo, no strafe key, no detour line, and the body arrives (walkTo\'s own search went round the wall)', async () => {
    host.wall = (x, y) => Math.abs(y - 30) < 0.4 && x > 74 && x < 86;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const walks = spyWalks();
    const keys = strafes();
    const p = travel().walk({ kind: 'walk', ...leg(80, 40, true) } as never, { alive: () => true } as never);
    await pump(500);
    const r = await p;
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(r.result, r.message).toBe('ok');
    expect(walks).toHaveLength(1);
    expect(keys.filter((k) => k === 'KeyZ' || k === 'KeyC')).toEqual([]);
    expect(lines.some((l) => /detour:/.test(l))).toBe(false);
    // The path under test ran: the wall stood on the straight line and walkTo's own search dealt with it.
    expect(lines.some((l) => /walk leg blocked straight; searching/.test(l)), lines.join('\n')).toBe(true);
    expect(Math.hypot(host.me.x - 80, host.me.y - 40)).toBeLessThan(1.6);
    expect(traceLines()).toEqual([]);
  });

  it('an NPC standing on a straight travel leg is still walked round (walkTo\'s own NPC disks), with one walkTo', async () => {
    host.wall = (_x, y) => y > 500; // a far wall: the fake host offers a navProbe only with one
    host.add({ guid: 0x80002201, name: 'Training Master', itemType: 0x10, objectDescFlags: 0, x: 80, y: 30 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const walks = spyWalks();
    const visited: Array<[number, number]> = [];
    const sample = setInterval(() => { visited.push([host.me.x, host.me.y]); }, 50);
    const p = travel().walk({ kind: 'walk', ...leg(80, 40) } as never, { alive: () => true } as never);
    await pump(500);
    clearInterval(sample);
    const r = await p;
    expect(r.result, r.message).toBe('ok');
    expect(walks).toHaveLength(1);
    expect(visited.length).toBeGreaterThan(20);
    expect(Math.min(...visited.map(([x, y]) => Math.hypot(x - 80, y - 30))), log.mock.calls.map((c) => String(c[0])).join('\n')).toBeGreaterThan(0.48 + 0.48 - 0.05);
    expect(Math.max(...visited.map(([x]) => Math.abs(x - 80)))).toBeGreaterThan(0.9); // it went round, not through
    expect(log.mock.calls.some((c) => /walk leg blocked straight|walk search/.test(String(c[0])))).toBe(true);
  });

  describe('a teleport ends the walk at once', () => {
    it('a portal that lands the body 45 m from the leg\'s goal (inside the old 50 m rule): the walk ends within one tick and no leg is aimed at the old room afterwards', async () => {
      const walks = spyWalks();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, { alive: () => true } as never);
      await pump(15);
      expect(host.keys.has('KeyW'), 'the body is walking').toBe(true);
      const before = host.me.y;
      expect(before).toBeLessThan(40);
      // Teleport: about 51 m from where the body was (past PORTAL_JUMP_M), 45 m from the goal at (80, 60) (inside the old 50 m rule).
      host.me.x = 125; host.me.y = 60;
      const t0 = host.t;
      await pump(3);
      const r = await p;
      expect(host.t - t0, 'ended within a few ticks').toBeLessThanOrEqual(300);
      expect(r.message).toMatch(/portal/i);
      expect(walks).toHaveLength(1);
      expect(host.keys.has('KeyW'), 'the walk let go of the forward key').toBe(false);
      const after = log.mock.calls.map((c) => String(c[0])).filter((l) => /walk (stall|route|leg)/.test(l));
      const sawTeleport = after.length;
      await pump(100);
      expect(log.mock.calls.map((c) => String(c[0])).filter((l) => /walk (stall|route|leg)/.test(l)).length, 'no leg after the teleport').toBe(sawTeleport);
    });

    it('portal space entered with no jump seen yet ends the walk too (the screen is the first sign)', async () => {
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, { alive: () => true } as never);
      await pump(10);
      host.screenName = 'portal-space';
      const t0 = host.t;
      await pump(3);
      const r = await p;
      expect(host.t - t0).toBeLessThanOrEqual(300);
      expect(r.message).toMatch(/portal/i);
      expect(host.keys.has('KeyW')).toBe(false);
    });

    it('a walk begun in portal space is not ended by it (the caller waits for the arrival)', async () => {
      host.screenName = 'portal-space';
      const walks = spyWalks();
      const p = api.walkTo('5m 0°', { within: 1 });
      await pump(5);
      host.screenName = 'world';
      await pump(100);
      const r = await p;
      expect(walks).toHaveLength(1);
      expect(r.message).not.toMatch(/portal/i);
    });
  });

  it('an NPC that steps onto the rest of a straight leg mid-walk is walked round too, never through (the leg was clear when it was planned)', async () => {
    host.wall = (_x, y) => y > 500;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const visited: Array<[number, number]> = [];
    const sample = setInterval(() => { visited.push([host.me.x, host.me.y]); }, 50);
    const p = travel().walk({ kind: 'walk', ...leg(80, 70) } as never, { alive: () => true } as never);
    await pump(25);
    const at = host.me.y;
    expect(at, 'the walk is under way and the NPC will stand ahead of the body').toBeLessThan(40);
    host.add({ guid: 0x80002202, name: 'Wandering Pathwarden', itemType: 0x10, objectDescFlags: 0, x: 80, y: 50 });
    await pump(700);
    clearInterval(sample);
    const r = await p;
    expect(r.result, r.message + log.mock.calls.map((c) => String(c[0])).join('\n')).toBe('ok');
    expect(Math.min(...visited.map(([x, y]) => Math.hypot(x - 80, y - 50))), 'never inside the NPC\'s body').toBeGreaterThan(0.48 + 0.48 - 0.05);
    expect(Math.max(...visited.filter(([, y]) => y > 45 && y < 55).map(([x]) => Math.abs(x - 80))), 'went round beside it, not through').toBeGreaterThan(0.9);
    expect(visited.some(([, y]) => y > 55), 'and on past it').toBe(true);
  });

  describe('a teleport ends the walk at once: indoors and outdoors, inside the landblock and out of it', () => {
    /** The body is mid-walk toward the leg's goal; `go` teleports it (cell, position, screen), and the walk must end within three ticks, keys released. */
    const teleportCase = async (name: string, startCell: number, go: () => void): Promise<void> => {
      host.me.cell = startCell;
      const walks = spyWalks();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, { alive: () => true } as never);
      await pump(15);
      expect(host.keys.has('KeyW'), `${name}: the body is walking`).toBe(true);
      go();
      const t0 = host.t;
      await pump(3);
      const r = await p;
      expect(host.t - t0, `${name}: ended within a few ticks`).toBeLessThanOrEqual(300);
      expect(r.result, r.message).toBe('ok');
      expect(r.message, name).toMatch(/portal|interior|open/i);
      expect(walks, `${name}: one walkTo, never re-aimed at the old room`).toHaveLength(1);
      expect(host.keys.has('KeyW'), `${name}: the walk let go of the forward key`).toBe(false);
      const legs = (): number => log.mock.calls.map((c) => String(c[0])).filter((l) => /walk (stall|route|leg|search)/.test(l)).length;
      const seen = legs();
      await pump(100);
      expect(legs(), `${name}: no leg after the teleport`).toBe(seen);
    };

    it('indoors to another room of the same landblock, 25 m away, through portal space (the strict-ta4 case: a jump under PORTAL_JUMP_M)', async () => {
      await teleportCase('indoor-same-landblock', 0xa9b40105, () => { host.screenName = 'portal-space'; host.me.cell = 0xa9b4021e; host.me.x = host.me.x + 12; host.me.y = host.me.y - 22; });
    });

    it('outdoors into another landblock\'s dungeon, through portal space', async () => {
      await teleportCase('outdoor-to-other-landblock', HOLTBURG, () => { host.screenName = 'portal-space'; host.me.cell = 0x860201ab; host.me.x = 3.3; host.me.y = -59.5; });
    });

    it('indoors to the open of the same landblock, 60 m on, with no portal space seen (the jump of the body is the sign)', async () => {
      await teleportCase('indoor-to-outdoor-jump', 0xa9b40105, () => { host.me.cell = HOLTBURG; host.me.y = host.me.y - 60; });
    });

    it('outdoors, 55 m away inside the landblock, with no portal space seen', async () => {
      await teleportCase('outdoor-jump', HOLTBURG, () => { host.me.x = host.me.x + 40; host.me.y = host.me.y - 38; });
    });

    it('a short hop that is not a teleport (the body walks 3 m a second) does not end the walk', async () => {
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, { alive: () => true } as never);
      await pump(15);
      host.me.y = host.me.y + 5; // a 5 m step in one tick: a lag spike, no portal
      await pump(3);
      expect(host.keys.has('KeyW'), 'still walking').toBe(true);
      await pump(400);
      const r = await p;
      expect(r.message).not.toMatch(/portal/i);
    });
  });

  describe('a portal step counts as done after a forced move on the way up to the portal', () => {
    const PORTAL = 0x7a9b0012;
    const portalAction = (): never => ({ kind: 'usePortal', step: 1, label: 'Central Courtyard', name: 'Portal to the Central Courtyard', point: { x: LB_X + 80, y: LB_Y + 70, z: 94 }, indoor: false, to: {}, locked: false, distanceM: 50 }) as never;
    const setupPortal = (): void => {
      host.add({ guid: PORTAL, name: 'Portal to the Central Courtyard', objectDescFlags: 0x40000, x: 80, y: 70 });
    };
    /** The body is walking up to the portal; at `after` ms the portal takes it (portal space 3 s, then the arrival a long way off). Times in host.t, noted when they fire. */
    const stamps = { enteredAt: -1, arrivedAt: -1 };
    const trip = (after: number): void => {
      setTimeout(() => { stamps.enteredAt = host.t; host.screenName = 'portal-space'; host.me.x = 20; host.me.y = 150; }, after);
      setTimeout(() => { stamps.arrivedAt = host.t; host.screenName = 'world'; }, after + 3000);
    };

    it('the walk up to the portal goes through it: the step answers ok only after the arrival, and no second use of the portal is sent', async () => {
      setupPortal();
      trip(2000);
      const walks = spyWalks();
      let done: { result: string; message: string } | null = null;
      const p = travel().usePortal(portalAction(), { alive: () => true } as never);
      void p.then((r) => { done = r; });
      let doneAt = -1;
      for (let i = 0; i < 400 && !done; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); if (done && doneAt < 0) doneAt = host.t; }
      expect(done, host.sent.join('\n')).not.toBeNull();
      expect(done!.result, done!.message).toBe('ok');
      expect(done!.message).toMatch(/the portal was taken on the way up to it/);
      expect(walks, 'the approach walk ran (the path under test)').toHaveLength(1);
      expect(host.sent.filter((x) => x === `use ${PORTAL.toString(16)}`), 'no use of a portal that is no longer there').toEqual([]);
      // The trip's own end: the step waited for the arrival (portal space over, 2 s + 3 s after the start).
      expect(stamps.enteredAt, 'the portal took the body mid-walk').toBeGreaterThan(0);
      expect(stamps.arrivedAt, 'the arrival had come when the step answered').toBeGreaterThan(0);
      expect(doneAt, 'answered only after the arrival').toBeGreaterThanOrEqual(stamps.arrivedAt);
    });
  });

  describe('a closed door is never turned back for once it is behind the body', () => {
    it('doorBehind: ahead and beside are not behind; more than 0.3 m back along the way on is', () => {
      const from = { x: 0, y: 0 }, aim = { x: 10, y: 0 };
      expect(AgentApi.doorBehind(from, aim, { x: 5, y: 0 })).toBe(false);
      expect(AgentApi.doorBehind(from, aim, { x: 0.5, y: 1.2 })).toBe(false);
      expect(AgentApi.doorBehind(from, aim, { x: -0.2, y: 0.5 })).toBe(false);
      expect(AgentApi.doorBehind(from, aim, { x: -0.5, y: 0.5 })).toBe(true);
      expect(AgentApi.doorBehind(from, aim, { x: -1.5, y: 0.3 })).toBe(true);
      expect(AgentApi.doorBehind(from, from, { x: -9, y: 0 })).toBe(false);
    });
  });

  describe('loot', () => {
    it('ac_loot answers only once the corpse is shut: no Use of it is outstanding, and none is sent afterwards', async () => {
      host.me.combatMode = 'melee';
      host.add({ guid: 0x80000070, name: 'Corpse of Sparring Golem', objectDescFlags: 0x2000, x: 82, y: 22 });
      host.add({ guid: 0x80000071, name: 'Academy Token', cell: null, containerId: 0x80000070 });
      // The server: a Use of a closed container opens it, a Use of the one you view shuts it. Each answers 0.6 s after the Use (it is outstanding till then).
      host.use = (g: number) => {
        host.sent.push(`use ${g.toString(16)}`);
        const closing = host.container?.guid === g;
        setTimeout(() => { host.container = closing ? null : { guid: g, items: [{ guid: 0x80000071, name: 'Academy Token' }] }; }, 600);
        return true;
      };
      host.pickUp = (g: number) => { host.sent.push(`pickup ${g.toString(16)}`); host.inv.push({ guid: g, name: 'Academy Token', where: 'main pack' }); return true; };
      const loot = api.surface().loot as (c: unknown, m: string | null) => Promise<{ ok: boolean; message: string }>;
      const p = loot(0x80000070, '^Academy Token$');
      let done: { ok: boolean; message: string } | null = null;
      void p.then((r) => { done = r; });
      for (let i = 0; i < 100 && !done; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
      expect(done, host.sent.join('\n')).not.toBeNull();
      expect(done!.ok, done!.message).toBe(true);
      expect(host.container, 'the corpse is shut when the loot answers').toBeNull();
      const uses = host.sent.filter((s) => s === 'use 80000070');
      expect(uses).toHaveLength(2); // the open and the close
      // The client closes a container still open when the body walks beyond its use radius (CloseCurrentContainer: a Use of the corpse), and that
      // landed in the middle of the next travel leg. Walk the body 30 m off and run the client's rule every tick: with the corpse shut, it sends nothing.
      host.me.y += 30;
      for (let i = 0; i < 300; i++) {
        if (host.container?.guid === 0x80000070 && Math.hypot(host.me.x - 82, host.me.y - 22) > 6) host.use(0x80000070);
        run(api, host, 100);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(host.sent.filter((s) => s === 'use 80000070'), 'no late Use of the corpse after the loot answered').toHaveLength(2);
    });
  });
  describe('review fixes (PR 750): edges of the forced move', () => {
    const PORTAL = 0x7a9b0012;
    const ctl = { alive: () => true } as never;
    const portalAction = (): never => ({ kind: 'usePortal', step: 1, label: 'Central Courtyard', name: 'Portal to the Central Courtyard', point: { x: LB_X + 80, y: LB_Y + 70, z: 94 }, indoor: false, to: {}, locked: false, distanceM: 50 }) as never;
    const talkAction = (): never => ({ kind: 'talk', step: 1, label: 'Academy Foreman', name: 'Academy Foreman', point: { x: LB_X + 80, y: LB_Y + 70, z: 94 }, indoor: false, distanceM: 50 }) as never;
    const stamps = { enteredAt: -1, arrivedAt: -1 };
    /** The forced move at `after` ms: with portal space (3 s, then the arrival far off), or only a jump of the body (no screen change at all). */
    const force = (after: number, how: 'portal-space' | 'jump'): void => {
      setTimeout(() => {
        stamps.enteredAt = host.t; host.me.x = 20; host.me.y = 150;
        if (how === 'portal-space') { host.screenName = 'portal-space'; setTimeout(() => { stamps.arrivedAt = host.t; host.screenName = 'world'; }, 3000); }
      }, after);
    };
    /** Runs a step to its answer on the fake clock; returns it and how long (host ms) it took. */
    const answer = async <T>(p: Promise<T>): Promise<{ r: T; took: number; doneAt: number }> => {
      let r: T | null = null;
      const t0 = host.t;
      let doneAt = -1;
      void p.then((v) => { r = v; });
      for (let i = 0; i < 4000 && r === null; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); if (r !== null && doneAt < 0) doneAt = host.t; }
      expect(r, 'the step answered').not.toBeNull();
      return { r: r as T, took: doneAt - t0, doneAt };
    };

    it('F1: a walk begun in portal space whose arrival moves the body 60 m is not ended as a teleport: it walks on from where it arrived', async () => {
      host.screenName = 'portal-space';
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, ctl);
      await pump(5);
      const from = { x: host.me.x, y: host.me.y };
      host.me.x = 125; host.me.y = 60; // the arrival, 60 m from where the walk began and 45 m from the goal
      host.screenName = 'world';
      expect(Math.hypot(host.me.x - from.x, host.me.y - from.y), 'the move is over PORTAL_JUMP_M').toBeGreaterThan(40);
      await pump(5);
      expect(host.keys.has('KeyW'), 'still walking after the arrival').toBe(true);
      await pump(600);
      const r = await p;
      expect(r.result, r.message).toBe('ok');
      expect(r.message).not.toMatch(/portal/i);
      expect(Math.hypot(host.me.x - 80, host.me.y - 60), 'it walked the 45 m from the arrival to the goal').toBeLessThan(1.6);
    });

    it('F1: a second portal after the first world tick of such a walk does end it', async () => {
      host.screenName = 'portal-space';
      const p = travel().walk({ kind: 'walk', ...leg(80, 60) } as never, ctl);
      await pump(5);
      host.screenName = 'world';
      await pump(5);
      host.screenName = 'portal-space';
      await pump(3);
      const r = await p;
      expect(r.message).toMatch(/portal/i);
    });

    it('F2: a portal step whose forced move was only a jump of the body (no portal space sampled) answers within seconds, not at the 300 s trip limit', async () => {
      host.add({ guid: PORTAL, name: 'Portal to the Central Courtyard', objectDescFlags: 0x40000, x: 80, y: 70 });
      force(2000, 'jump');
      const { r, took } = await answer(travel().usePortal(portalAction(), ctl));
      expect(stamps.enteredAt, 'the body jumped mid-walk (the path under test ran)').toBeGreaterThan(0);
      expect(r.result, r.message).toBe('ok');
      expect(r.message).toMatch(/the portal was taken on the way up to it/);
      expect(took, `answered in ${took} ms`).toBeLessThan(15_000);
    });

    it('F9 talk: a forced move through portal space ends the walk to the NPC and the step waits for the arrival; a bare jump does not wait', async () => {
      host.add({ guid: 0x80002210, name: 'Academy Foreman', itemType: 0x10, objectDescFlags: 0, x: 80, y: 70 });
      force(2000, 'portal-space');
      const a = await answer(travel().talk(talkAction(), ctl));
      expect(a.r.result, a.r.message).toBe('ok');
      expect(a.r.message).toMatch(/a forced move ended the walk to Academy Foreman/);
      expect(stamps.arrivedAt, 'the portal trip happened').toBeGreaterThan(0);
      expect(a.doneAt, 'answered only after the arrival').toBeGreaterThanOrEqual(stamps.arrivedAt);
      expect(host.sent.filter((x) => x.startsWith('talk') || x.startsWith('use 80002210')), 'no use of an NPC left behind').toEqual([]);
      // The same with a bare jump: no arrival line will come, so no waiting for one.
      host.me.x = 70; host.me.y = 20; host.screenName = 'world';
      stamps.enteredAt = -1;
      force(host.t - host.t + 1000, 'jump');
      const b = await answer(travel().talk(talkAction(), ctl));
      expect(stamps.enteredAt).toBeGreaterThan(0);
      expect(b.r.result, b.r.message).toBe('ok');
      expect(b.took, `answered in ${b.took} ms`).toBeLessThan(15_000);
    });

    it('F9 runUseStep (a portal walked to): the walk that went through a portal ends the step after the arrival; a bare jump answers at once', async () => {
      host.add({ guid: PORTAL, name: 'Portal to the Central Courtyard', objectDescFlags: 0x40000, x: 80, y: 70 });
      const ctx = { api, now: () => host.t, sleep: async (ms: number) => { run(api, host, ms); await vi.advanceTimersByTimeAsync(ms); }, alive: () => true };
      force(2000, 'portal-space');
      const a = await answer(runUseStep(ctx, { kind: 'use-portal', id: PORTAL } as never, { point: null, usePortalDistance: 3 }));
      expect(a.r.ok, a.r.message).toBe(true);
      expect(a.r.message).toMatch(/went through a portal on the way to Portal to the Central Courtyard; \d+ s in portal space/);
      expect(a.doneAt).toBeGreaterThanOrEqual(stamps.arrivedAt);
      expect(host.sent.filter((x) => x === `use ${PORTAL.toString(16)}`), 'the portal it went through is not used again').toEqual([]);
      host.me.x = 70; host.me.y = 20; host.screenName = 'world'; stamps.enteredAt = -1;
      force(1000, 'jump');
      const b = await answer(runUseStep(ctx, { kind: 'use-portal', id: PORTAL } as never, { point: null, usePortalDistance: 3 }));
      expect(stamps.enteredAt).toBeGreaterThan(0);
      expect(b.r.ok, b.r.message).toBe(true);
      expect(b.r.message).toMatch(/0 s in portal space/);
      expect(b.took).toBeLessThan(15_000);
    });
  });

  describe('review fixes (PR 750): what travel hands walkTo, and what it makes of the answer', () => {
    const fakeWalk = (answer: Record<string, unknown>): Array<Parameters<AgentApi['walkTo']>[1]> => {
      const seen: Array<Parameters<AgentApi['walkTo']>[1]> = [];
      api.walkTo = ((_t: unknown, o?: Parameters<AgentApi['walkTo']>[1]) => { seen.push(o); return Promise.resolve({ ok: true, message: 'arrived', ...answer }); }) as typeof api.walkTo;
      return seen;
    };
    const far = (): never => ({ kind: 'walk', ...leg(80, 60) }) as never;
    const ctl = { alive: () => true } as never;
    const mk = (extra: Record<string, unknown> = {}) => createAgentTravelHost(api, { now: () => host.t, sleep: async () => undefined, ...extra } as never);

    it('a travel leg asks walkTo to stop on aggro and keeps the default stop-when-attacked; a host that runs past attackers asks for flee and walking through hits', async () => {
      const a = fakeWalk({});
      await mk().walk(far(), ctl);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ within: 1, stopOnAggro: true, onAwayKeepGoing: true });
      expect(a[0]!.stopWhenAttacked, 'the default (on) is not switched off').not.toBe(false);
      expect(a[0]!.flee).toBeUndefined();
      expect(typeof a[0]!.giveUp, 'the host\'s own progress watch').toBe('function');
      const b = fakeWalk({});
      await mk({ runPastAttackers: true }).walk(far(), ctl);
      expect(b[0]).toMatchObject({ flee: true, stopOnAggro: false, walkThroughHits: true, onAwayKeepGoing: true });
      expect(b[0]!.stopWhenAttacked).not.toBe(false);
    });

    it('walkTo answers read back: attacked and aggro are attacked, a timeout is timeout, anything else is stuck, ok is ok', async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ ok: false, attacked: true, message: 'hit' }, 'attacked'],
        [{ ok: false, aggro: true, message: 'a monster noticed you' }, 'attacked'],
        [{ ok: false, message: 'timed out 4.0 m short after 90 s' }, 'timeout'],
        [{ ok: false, message: 'stuck 4.0 m short (walls all round)' }, 'stuck'],
        [{ ok: true, message: 'arrived' }, 'ok'],
      ];
      for (const [ans, want] of cases) {
        fakeWalk(ans);
        const r = await mk().walk(far(), ctl);
        expect(r.result, JSON.stringify(ans)).toBe(want);
      }
    });
  });

  describe('review fixes (PR 750): a closed door behind the body, an NPC that wanders across the leg', () => {
    it('F7: a closed door 0.9 m behind the body (along the way on) is not walked back to and used', async () => {
      // A slab just before the doorway point (76.5, 40) blocks the straight leg to it, so the walk looks for a closed door in the way (the path under test).
      host.wall = (x, y) => Math.abs(x - 76.0) < 0.15 && Math.abs(y - 40) < 0.6;
      host.me.x = 75.5; host.me.y = 40;
      const door = host.add({ guid: 0x80000066, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 74.6, y: 40 });
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 85, y: 40 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 76.5, y: 40, z: 94 }, to]) as typeof host.route;
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
      run(api, host, 60_000);
      const r = await p;
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(r.ok, r.message + lines.join('\n')).toBe(true);
      expect(lines.some((l) => /walk leg blocked straight/.test(l)), 'the straight leg was blocked, so the walk looked for a door (the path under test ran)').toBe(true);
      expect(host.sent, 'the door behind was not used').not.toContain(`use ${door.guid.toString(16)}`);
      expect(lines.some((l) => /going to open Door #80000066/.test(l))).toBe(false);
    });

    it('F6: an NPC that steps onto the leg and then keeps shuffling 0.7 m a second on it is replanned round once (keyed by the NPC, not by where it stands)', async () => {
      host.wall = (_x, y) => y > 500;
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const p = travel().walk({ kind: 'walk', ...leg(80, 70) } as never, { alive: () => true } as never);
      await pump(25);
      expect(host.me.y, 'the walk is under way and the NPC will stand ahead of the body').toBeLessThan(40);
      const npc = host.add({ guid: 0x80002203, name: 'Wandering Pathwarden', itemType: 0x10, objectDescFlags: 0, x: 80, y: 50 });
      let dir = 1;
      const wander = setInterval(() => { npc.y += dir * 0.7; if (npc.y > 51.5 || npc.y < 48.5) dir = -dir; }, 1000);
      await pump(700);
      clearInterval(wander);
      const lines = log.mock.calls.map((c) => String(c[0]));
      const replans = lines.filter((l) => /a body stands on the way/.test(l)).length;
      expect(replans, `the guard fired (the path under test ran): ${lines.slice(-4).join(' | ')}`).toBeGreaterThanOrEqual(1);
      expect(replans, `replanned ${replans} times`).toBeLessThanOrEqual(1);
      await p;
    });

    it('F4: a lever door the walk routed round, then an unrelated stop (called off), carries no lever-only reason', async () => {
      const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;
      let eastOpen = false;
      host.wall = (x, y) => {
        const onWall = (inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9;
        return onWall && !(inBand(x, 83.5, 0.5) && y > 39.4 && y < 40.6 && eastOpen);
      };
      host.me.x = 70; host.me.y = 40;
      host.add({ guid: 0x70145013, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, x: 75.8, y: 40 });
      const eastDoor = host.add({ guid: 0x8000004a, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 84.2, y: 40 });
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: Array<{ x: number; y: number; z: number }> }) => {
        const westShut = opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5);
        return westShut ? [{ x: 85, y: 40, z: 94 }, { x: 83.5, y: 40, z: 94 }, to] : [{ x: 76.5, y: 40, z: 94 }, to];
      }) as typeof host.route;
      const use = host.use;
      host.use = (g: number) => { if (g === eastDoor.guid) { eastOpen = true; eastDoor.physicsState = 0x4; } return use(g); };
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      // An unrelated stop: the caller gives up (the host's own progress watch) after the walk went round by the east doorway, when the route held is
      // empty or shifted on (a route read at the end said "no route" and attached the lever door).
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, giveUp: () => (eastOpen && host.me.x < 83 ? 'no nearer the goal (host watch)' : null) });
      run(api, host, 30_000);
      const r = await p;
      expect(log.mock.calls.some((c) => /walk route: routing round Door #70145013: shut and won't open by hand .* another doorway route exists/.test(String(c[0]))), 'the lever door was left out of the route (the path under test ran)').toBe(true);
      expect(host.sent, 'the walk went through the east doorway').toContain('use 8000004a');
      expect(r.ok).toBe(false);
      expect(r.message, 'the stop was the host\'s giveUp, past the east doorway').toMatch(/^stopped [\d.]+ m short: no nearer the goal \(host watch\)/);
      expect(r.reason, `a stop that is not the lever door carries no lever-only reason (${r.message.split('\n')[0]})`).toBeUndefined();
    });
  });
});
