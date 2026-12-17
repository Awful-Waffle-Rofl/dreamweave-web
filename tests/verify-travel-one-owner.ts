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
    it('doorBehind: ahead and beside are not behind; more than a metre back along the way on is', () => {
      const from = { x: 0, y: 0 }, aim = { x: 10, y: 0 };
      expect(AgentApi.doorBehind(from, aim, { x: 5, y: 0 })).toBe(false);
      expect(AgentApi.doorBehind(from, aim, { x: 0.5, y: 1.2 })).toBe(false);
      expect(AgentApi.doorBehind(from, aim, { x: -0.5, y: 0.5 })).toBe(false);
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
});
