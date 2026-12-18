/**
 * DreamWeave auto-travel host (dreamweave/autoplay/travelHost.ts): the navFollow actions over a FAKE agent API. Only the surface the
 * host and routeNodes read is faked; the point is what each action asks of the API and how its answer maps to a result.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseNavRoute, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { stepPoint } from '../packages/renderer/src/dreamweave/nav/navFollow.js';
import type { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { parseMapCoords } from '../packages/renderer/src/agent/AgentApi.js';
import { HOP_MAX, HOP_MIN_LEFT_MS, HOPPABLE, LEAVES_PLACE, NOT_HOPPABLE, NO_PROGRESS_M, NO_PROGRESS_MS, NO_PROGRESS_TIER_RESETS, createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.js';
import { mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.js';
import type { GemAction, PortalAction, RecallAction, TalkAction, WalkAction } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenSnapshot = ((): NavStep[] => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^snapshot: ([0-9a-f]+)$/.exec(line.trim());
    if (m) { const r = parseNavRoute(fromHex(m[1]!)); if (r.ok) return r.msg.steps; }
  }
  throw new Error('golden snapshot missing');
})();
const [, G_PORTAL, G_WALK] = goldenSnapshot as [NavStep, NavStep, NavStep];

const ALIVE = { alive: () => true };
const land = { cell: 0xa9b4001c, x: 96, y: 48, z: 12 };
const here = { x: 1000, y: 2000, z: 5 };

interface FakeOpts {
  pos?: { x: number; y: number; z: number };
  nearby?: Array<Record<string, unknown>>;
  inventory?: Array<{ guid: number; name: string }>;
  walk?: { ok: boolean; message: string; attacked?: boolean };
  /** Answers to successive walkTo calls (the last repeats); wins over `walk`. */
  walks?: Array<{ ok: boolean; message: string; attacked?: boolean }>;
  /** Where the character stands now, read on every `self()`. */
  posNow?: () => { x: number; y: number; z: number };
  /** The cell the character stands in now, read on every `self()` (default one fixed cell). */
  cellNow?: () => string;
  /** Runs when `use` is called (a test moves the character through its own portal). */
  onUse?: () => void;
  /** How far a portal moves the character along x (default 5000 m: another landblock). */
  portalShift?: number;
  /** Chat lines and portal events appear after this many calls to `say` / `use`. */
  portalOnSay?: boolean;
  portalOnUse?: boolean;
}

function fakeApi(o: FakeOpts = {}) {
  const calls: string[] = [];
  let pos = o.pos ?? here;
  let seq = 0;
  const events: Array<{ seq: number; type: string; text: string }> = [];
  const portal = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }, { seq: ++seq, type: 'portal', text: 'arrived' }); pos = { x: pos.x + (o.portalShift ?? 5000), y: pos.y, z: pos.z }; };
  const walkArgs: Array<{ target: string; opts: Record<string, unknown> }> = [];
  const api = {
    self: () => ({ pos: o.posNow ? o.posNow() : pos, cell: o.cellNow ? o.cellNow() : '0x00000000', combatMode: 'peace' }),
    nearby: () => o.nearby ?? [],
    inventory: () => o.inventory ?? [],
    status: () => ({ screen: 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    stopMoving: () => { calls.push('stop'); return { ok: true, message: '' }; },
    say: (t: string) => { calls.push(`say ${t}`); if (o.portalOnSay) portal(); return { ok: true, message: `sent: ${t}` }; },
    use: async (t: number | string) => { calls.push(`use ${String(t)}`); o.onUse?.(); if (o.portalOnUse) portal(); return { ok: true, message: 'used' }; },
    walkTo: async (target: string | number, opts: Record<string, unknown>) => { walkArgs.push({ target: String(target), opts }); if (o.walks) return o.walks[Math.min(walkArgs.length - 1, o.walks.length - 1)]!; return o.walk ?? { ok: true, message: 'arrived' }; },
    vendorOpen: () => false,
  };
  return { api: api as unknown as AgentApi, calls, walkArgs };
}

const host = (o: FakeOpts = {}) => {
  const f = fakeApi(o);
  return { ...f, host: createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: (() => { let t = 0; return () => (t += 50); })() }) };
};

const walkAction = (over: Partial<WalkAction> = {}): WalkAction => ({ kind: 'walk', step: 2, label: 'Walk to Pin 2', point: { x: 9000, y: 11000, z: 12 }, within: 3, indoor: false, distanceM: 500, ...over });
const portalAction = (point = { x: here.x, y: here.y + 2, z: here.z }): PortalAction => ({ kind: 'usePortal', step: 1, label: 'Take Portal to Holtburg', name: 'Portal to Holtburg', point, indoor: false, to: land, locked: false, distanceM: 2 });

describe('travel host: where the character is', () => {
  it('position is the agent\'s own, with no realm', () => {
    expect(host().host.position()).toEqual({ ...here, realm: null });
  });
});

describe('travel host: walk', () => {
  it('walks to the step\'s place by precise map coordinates and maps the answers', async () => {
    const ok = host();
    expect(await ok.host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'ok' });
    const call = ok.walkArgs[0]!;
    expect(call.target).toBe(mapCoordsText({ x: 9000, y: 11000 }));
    const back = parseMapCoords(call.target)!;
    expect(Math.hypot(back.x - 9000, back.y - 11000)).toBeLessThan(0.1);
    expect(call.opts).toMatchObject({ within: 3, stopOnAggro: true });
    expect(call.opts).not.toHaveProperty('z'); // outdoors: no storey

    const indoor = host();
    await indoor.host.walk(walkAction({ indoor: true }), ALIVE);
    expect(indoor.walkArgs[0]!.opts).toMatchObject({ z: 12 });

    expect(await host({ walk: { ok: false, message: 'timed out 12.0 m short after 90 s' } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(await host({ walk: { ok: false, message: 'stuck 12.0 m short' } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(await host({ walk: { ok: false, message: 'a Drudge attacked', attacked: true } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'attacked' });
  });

  it('a dungeon-frame step (the golden portal, cell 0x00070145, local 60,-80): precise text, the storey passed as z', async () => {
    const p = stepPoint(G_PORTAL);
    const h = host();
    await h.host.walk(walkAction({ point: p, indoor: true }), ALIVE);
    expect(h.walkArgs[0]!.target).toBe(mapCoordsText(p));
    expect(h.walkArgs[0]!.opts).toMatchObject({ z: 0 });
  });

  it('every golden step\'s place survives the map-coordinate text within 5 cm', () => {
    for (const s of [G_PORTAL, G_WALK]) {
      const p = stepPoint(s);
      const back = parseMapCoords(mapCoordsText(p))!;
      expect(Math.hypot(back.x - p.x, back.y - p.y)).toBeLessThan(0.05);
    }
  });

  it('a step in landblock column or row 0 with negative local metres is refused without asking walkTo', async () => {
    const h = host();
    const r = await h.host.walk(walkAction({ point: { x: -10, y: 1264, z: 0 }, indoor: true }), ALIVE);
    expect(r).toMatchObject({ result: 'stuck', message: 'step lies outside the map-coordinate range' });
    expect(h.walkArgs).toHaveLength(0);
    const far = await h.host.usePortal({ ...portalAction({ x: -10, y: 1264, z: 0 }), indoor: true, distanceM: 1000 }, ALIVE);
    expect(far).toMatchObject({ result: 'stuck' });
    expect(h.walkArgs).toHaveLength(0);
  });

  it('the walker is told to give up once the controller says the step is over', async () => {
    const h = host();
    let alive = true;
    await h.host.walk(walkAction(), { alive: () => alive });
    const giveUp = h.walkArgs[0]!.opts.giveUp as () => string | null;
    expect(giveUp()).toBeNull();
    alive = false;
    expect(giveUp()).toBe('the route moved on');
  });
});

describe('travel host: recall and gem', () => {
  const recall = (command: string | null, spell: string | null): RecallAction => ({ kind: 'recall', step: 0, label: 'Recall', command, spell, to: land });
  const gem = (item: string): GemAction => ({ kind: 'useGem', step: 0, label: `Use ${item}`, item, to: land });

  it('a recall command is said, and the trip waited out', async () => {
    const h = host({ portalOnSay: true });
    expect(await h.host.recall(recall('/dn', null), ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain('say /dn');
  });

  it('a recall command that takes nowhere is refused after its wait', async () => {
    expect(await host().host.recall(recall('/dn', null), ALIVE)).toMatchObject({ result: 'refused' });
  });

  it('a gem is used by its name; one not carried is missing', async () => {
    const h = host({ inventory: [{ guid: 77, name: 'Stamped Mines Gem' }], portalOnUse: true });
    expect(await h.host.useGem(gem('stamped mines gem'), ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain('use 77');
    const none = host({ inventory: [{ guid: 5, name: 'Pea' }] });
    expect(await none.host.useGem(gem('Stamped Mines Gem'), ALIVE)).toMatchObject({ result: 'missing' });
    expect(none.calls.filter((c) => c.startsWith('use'))).toEqual([]);
  });

  it('a gem used that opens no portal space is refused', async () => {
    const h = host({ inventory: [{ guid: 77, name: 'Stamped Mines Gem' }] });
    expect(await h.host.useGem(gem('Stamped Mines Gem'), ALIVE)).toMatchObject({ result: 'refused' });
  });
});

describe('travel host: portal and talk', () => {
  const portalObj = { guid: 0x5000_0001, name: 'Portal to Holtburg', kind: 'portal', dist: 2, bearing: 0, relBearing: 0, dz: 0 };

  it('a portal at the step\'s place is found by position and used until the character is through', async () => {
    const h = host({ nearby: [portalObj], portalOnUse: true });
    const r = await h.host.usePortal(portalAction(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain(`use ${0x5000_0001}`);
    expect(h.walkArgs).toHaveLength(0); // already within reach: no approach walk
  });

  it('far from the portal it walks there first, and a failed approach is that walk\'s result', async () => {
    const far = portalAction({ x: here.x + 3000, y: here.y, z: here.z });
    const h = host({ walk: { ok: false, message: 'stuck 40.0 m short' } });
    expect(await h.host.usePortal({ ...far, distanceM: 3000 }, ALIVE)).toMatchObject({ result: 'stuck' });
    expect(h.walkArgs[0]!.opts).toMatchObject({ within: 8 });
  });

  it('no portal near the place is missing', async () => {
    const h = host({ nearby: [] });
    expect(await h.host.usePortal(portalAction(), ALIVE)).toMatchObject({ result: 'missing' }); // the host's clock runs on: 30 s pass
  });

  it('talk: no such NPC near the place is missing; the right one is used and its teleport waited out', async () => {
    const act: TalkAction = { kind: 'talk', step: 0, label: 'Talk to Marae Lassel', name: 'Marae Lassel', point: { x: here.x, y: here.y + 3, z: here.z }, indoor: false, to: land, distanceM: 3 };
    const none = host({ nearby: [] });
    expect(await none.host.talk(act, ALIVE)).toMatchObject({ result: 'missing' });

    const npc = { guid: 0x7000_0002, name: 'Marae Lassel', kind: 'npc', dist: 3, bearing: 0, relBearing: 0, dz: 0 };
    const h = host({ nearby: [npc], portalOnUse: true });
    expect(await h.host.talk(act, ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain(`use ${0x7000_0002}`);
  });
});

describe('travel host: a walk that cannot finish fails fast, and hops a portal when the rooms are joined only by one', () => {
  // The goal and the body share a landblock (192 m squares): x 5000 / 192 = 26, y 9000 / 192 = 46.
  const goal = { x: 5000, y: 9000, z: 0 };
  const near = { x: 5010, y: 9010, z: 0 };
  const indoorWalk = (over: Partial<WalkAction> = {}): WalkAction => walkAction({ indoor: true, point: goal, distanceM: 71, ...over });
  const portalAt = (guid: number, name: string, dist = 10, dz = 0) => ({ guid, name, kind: 'portal', dist, bearing: 90, relBearing: 0, dz });
  const central = portalAt(0x5000_0002, 'Central Courtyard');
  const second = portalAt(0x5000_0004, 'Inner Hall', 12);
  const exit = portalAt(0x5000_0003, 'Exit to Sanamar', 5);
  const NO_ROUTE = { ok: false, message: 'stopped 71.0 m short: no way on foot to there' };
  const OK = { ok: true, message: 'arrived' };
  const uses = (h: { calls: string[] }): string[] => h.calls.filter((c) => c.startsWith('use '));
  const hostAt = (o: FakeOpts) => host({ pos: near, portalShift: 40, ...o });

  it('the progress watch gives up after NO_PROGRESS_MS without the body coming nearer, and a nearer step resets it', async () => {
    let t = 0;
    let x = 1000;
    const f = fakeApi({ posNow: () => ({ x, y: 2000, z: 0 }) });
    const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
    await h.walk(indoorWalk({ point: { x: 1100, y: 2000, z: 0 } }), ALIVE);
    const giveUp = f.walkArgs[0]!.opts.giveUp as () => string | null;
    expect(giveUp()).toBeNull();
    t = NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    x += 10; // 10 m nearer: the clock restarts
    expect(giveUp()).toBeNull();
    t += NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    t += 2000;
    expect(giveUp()).toMatch(/no nearer the goal in 20 s/);
  });

  it('the threshold is NO_PROGRESS_M: creeping 0.2 m nearer every 10 s never resets the clock, 2 m does', async () => {
    const run = async (stepM: number): Promise<string | null> => {
      let t = 0;
      let x = 1000;
      const f = fakeApi({ posNow: () => ({ x, y: 2000, z: 0 }) });
      const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
      await h.walk(indoorWalk({ point: { x: 1200, y: 2000, z: 0 } }), ALIVE);
      const giveUp = f.walkArgs[0]!.opts.giveUp as () => string | null;
      let why: string | null = null;
      for (let i = 0; i < 12 && why === null; i++) { t += 10_000; x += stepM; why = giveUp(); }
      return why;
    };
    expect(NO_PROGRESS_M).toBe(1.5);
    expect(await run(0.2)).toMatch(/no nearer/);
    expect(await run(2.0)).toBeNull();
  });

  // Straight-line distance is not the only progress: a doorway route can lead away from the goal (StoneTool), and a search tier is work (Mnemosyne).
  describe('other progress: new cells, a shorter route, a new search tier', () => {
    type Progress = { tierStarts: number; routeLeftM: number | null };
    const setup = async (indoor: boolean) => {
      const clock = { t: 0 };
      const body = { x: 1000, cell: 0x01230100 };
      const f = fakeApi({ posNow: () => ({ x: body.x, y: 2000, z: 0 }), cellNow: () => `0x${body.cell.toString(16).padStart(8, '0')}` });
      const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => clock.t });
      await h.walk(indoor ? indoorWalk({ point: { x: 1100, y: 2000, z: 0 } }) : walkAction({ indoor: false, point: { x: 9000, y: 11000, z: 0 } }), ALIVE);
      const o = f.walkArgs[0]!.opts;
      return { clock, body, giveUp: o.giveUp as () => string | null, progress: o.progress as Progress };
    };

    it('hands walkTo the progress object it reads, starting empty', async () => {
      const { progress } = await setup(true);
      expect(progress).toEqual({ tierStarts: 0, routeLeftM: null });
    });

    it('a corridor leading away from the goal for 30 s, entering a new cell every 5 s, does not give up; standing still afterwards does', async () => {
      const { clock, body, giveUp } = await setup(true);
      expect(giveUp()).toBeNull();
      for (let i = 0; i < 12; i++) { clock.t += 5000; body.x -= 4; body.cell += 1; expect(giveUp(), `at ${clock.t} ms`).toBeNull(); }
      // 60 s of walking away, never nearer: the same cell from here on is the stall the watch is for.
      clock.t += NO_PROGRESS_MS - 1000;
      expect(giveUp()).toBeNull();
      clock.t += 2000;
      expect(giveUp()).toMatch(/no nearer the goal in 20 s/);
    });

    it('a body standing in one cell for NO_PROGRESS_MS gives up, and pacing between two cells earns nothing past the first visit', async () => {
      const still = await setup(true);
      expect(still.giveUp()).toBeNull();
      still.clock.t += NO_PROGRESS_MS + 1000;
      expect(still.giveUp()).toMatch(/no nearer the goal in 20 s/);
      const pace = await setup(true);
      let why: string | null = null;
      for (let i = 0; i < 12 && why === null; i++) { pace.clock.t += 5000; pace.body.cell = 0x01230100 + (i % 2); why = pace.giveUp(); }
      expect(why).toMatch(/no nearer/);
    });

    it('a doorway route that gets shorter is progress even while the straight line grows; creeping 0.2 m a poll is not', async () => {
      const run = async (stepM: number): Promise<string | null> => {
        const { clock, body, giveUp, progress } = await setup(true);
        let why: string | null = null;
        progress.routeLeftM = 200;
        for (let i = 0; i < 12 && why === null; i++) { clock.t += 10_000; body.x -= 5; progress.routeLeftM -= stepM; why = giveUp(); }
        return why;
      };
      expect(await run(3)).toBeNull();
      expect(await run(0.2)).toMatch(/no nearer/);
    });

    it('a new search tier restarts the clock once, and only NO_PROGRESS_TIER_RESETS tiers per walk', async () => {
      const { clock, giveUp, progress } = await setup(true);
      // One tier, counted once: 15 s on, the clock restarts; the same count again earns nothing more.
      clock.t += 15_000; progress.tierStarts = 1; expect(giveUp()).toBeNull();
      clock.t += 15_000; expect(giveUp()).toBeNull();
      clock.t += 6000; expect(giveUp()).toMatch(/no nearer/);
      // A ladder that never stops (a new tier every 15 s) holds the walk for the cap, then lets it give up.
      const fresh = await setup(true);
      let alive = 0;
      for (let i = 1; i <= NO_PROGRESS_TIER_RESETS + 3; i++) {
        fresh.clock.t += 15_000; fresh.progress.tierStarts = i;
        if (fresh.giveUp() !== null) break;
        alive = i;
      }
      expect(NO_PROGRESS_TIER_RESETS).toBe(6);
      // The last reset is at 6 x 15 s; the next poll (15 s on) is still inside its window, the one after is cut.
      expect(alive).toBe(NO_PROGRESS_TIER_RESETS + 1);
    });

    it('outdoors the watch stays off, whatever the cells, route and tiers say (as before)', async () => {
      const { clock, body, giveUp, progress } = await setup(false);
      expect(giveUp()).toBeNull();
      clock.t += 10 * NO_PROGRESS_MS;
      expect(giveUp()).toBeNull();
      body.cell += 1; progress.tierStarts = 3; progress.routeLeftM = 10;
      clock.t += 10 * NO_PROGRESS_MS;
      expect(giveUp()).toBeNull();
    });
  });

  it('the watch is for indoor walks only, and every walk starts a fresh one', async () => {
    let t = 0;
    const f = fakeApi({ posNow: () => near });
    const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
    await h.walk(walkAction({ indoor: false, point: { x: 9000, y: 11000, z: 0 } }), ALIVE);
    const outdoor = f.walkArgs[0]!.opts.giveUp as () => string | null;
    outdoor();
    t = 10 * NO_PROGRESS_MS;
    expect(outdoor()).toBeNull();
    await h.walk(indoorWalk(), ALIVE);
    const indoor = f.walkArgs[1]!.opts.giveUp as () => string | null;
    expect(indoor()).toBeNull(); // first look at this walk: its own clock starts here, not at t = 0
  });

  it('indoors, a no-route walk uses the nearest portal that is not the way out, then walks again', async () => {
    const h = hostAt({ nearby: [exit, central], portalOnUse: true, walks: [NO_ROUTE, OK] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toContain('through Central Courtyard');
    // the failed walk, the use step's own walk to the portal, the walk after it
    expect(h.walkArgs).toHaveLength(3);
    expect(uses(h)).toEqual([`use ${central.guid}`]);
  });

  it('the hop count is HOP_MAX: two untried portals, every walk failing, exactly HOP_MAX uses', async () => {
    const h = hostAt({ nearby: [central, second, portalAt(0x5000_0005, 'Third', 14)], portalOnUse: true, walks: [NO_ROUTE, OK, NO_ROUTE, OK, NO_ROUTE] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(HOP_MAX).toBe(2);
    expect(uses(h)).toHaveLength(HOP_MAX);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toMatch(/after 2 portal hops/);
  });

  it('a use that fails is not a hop: the next portal is tried, and only successes count', async () => {
    // walks: the failed walk; the use step's walk to portal 1 fails (refused); to portal 2 succeeds; the walk after it succeeds.
    const h = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, NO_ROUTE, OK] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toContain('through Inner Hall');
  });

  it('after the hop the walk is run again under its own answer: attacked stays attacked, a timeout stays a timeout', async () => {
    const hit = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, OK, { ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(uses(hit)).toHaveLength(1);
    const slow = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, OK, { ok: false, message: 'timed out 12.0 m short after 90 s' }] });
    expect(await slow.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(uses(slow)).toHaveLength(1);
  });

  it('a hop is not started without HOP_MIN_LEFT_MS of the step left, and the second hop needs it too', async () => {
    const short = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE] });
    const r = await short.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => HOP_MIN_LEFT_MS - 1 });
    expect(r).toMatchObject({ result: 'stuck' });
    expect(uses(short)).toEqual([]);
    expect(r.message).toContain('too little of the step');
    let left = HOP_MIN_LEFT_MS + 5000;
    const late = hostAt({ nearby: [central, second], portalOnUse: true, onUse: () => { left = HOP_MIN_LEFT_MS - 1; }, walks: [NO_ROUTE, OK, NO_ROUTE] });
    await late.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => left });
    expect(uses(late)).toHaveLength(1);
  });

  it('the trip\'s time counts: no hop with 44 s left, a hop with 46 s', async () => {
    expect(HOP_MIN_LEFT_MS).toBe(45_000);
    const no = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE, OK] });
    expect(await no.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => 44_000 })).toMatchObject({ result: 'stuck' });
    expect(uses(no)).toEqual([]);
    const yes = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE, OK] });
    expect(await yes.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => 46_000 })).toMatchObject({ result: 'ok' });
    expect(uses(yes)).toHaveLength(1);
  });

  // The real texts walkTo gives (AgentApi.ts line numbers at the time of writing).
  const REAL: Array<[string, string, boolean]> = [
    ['13226 no way out of here on foot', 'stuck 12.0 m short: no way out of here on foot, nor by any jump or drop your health can take. The ground you can reach is closed in (about 30 m²). Go back the way you came (ac_trace), or /lifestone if you are trapped.', true],
    ['12774 went round in circles', 'stuck 12.0 m short: the walk went round in circles (back where it was 40 s ago, no nearer), so no walkable way', true],
    ['14541 cut off', 'stopped 71.0 m short: no way on foot to there: no doorway, stair or ramp joins the two parts either way (the openings overhead are 6+ m up, past your 1.1 m jump)', true],
    ['11556 a body stands in the doorway', 'stuck 9.0 m short (Drudge #7a1 stands in the doorway at 12 N (cell 0x720201F2), and its body blocks the opening: the doorway route there goes only through that doorway, no other doorway leads there, and it is not a door a walk opens). ac_appraise or ac_look at it', false],
    ['11417 locked door, a key lies about', 'stuck 5.0 m short (the only doorway route goes through Door #701d2021, found locked). A Iron Key lies 8 m away: pick it up (ac_pick_up) and walk again, and the walk uses it on the locked door.', false],
    ['a door that will not open', 'stopped 3.0 m short: a door that will not open', false],
    ['stuck for another cause', 'stuck 4.0 m short (Door #12 would not open: it needs a lever)', false],
  ];
  it.each(REAL)('the real walkTo text %s is hoppable: %s', (_n, text, hop) => {
    expect(HOPPABLE.test(text) && !NOT_HOPPABLE.test(text)).toBe(hop);
  });

  it('a body standing in the only doorway, or a key lying about, does not hop even when the cut-off note is appended to the same message', async () => {
    const note = ' no way on foot to there: no doorway, stair or ramp joins the two parts either way';
    for (const i of [3, 4]) {
      const h = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: REAL[i]![1] + note }, OK] });
      expect(await h.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
      expect(h.calls).toEqual([]);
    }
  });

  it('a chain: a portal that stays in the landblock the walk set off in is a link, one that leaves both stops', async () => {
    // set off in landblock x 25 (4800..4991), goal in 26 (4992..5183): +40 twice stays in the origin landblock (links of a chain), +5000 leaves both
    const chain = host({ pos: { x: 4800, y: 9010, z: 0 }, nearby: [central, second], portalOnUse: true, portalShift: 40, walks: [NO_ROUTE, OK, NO_ROUTE, OK, OK] });
    expect(await chain.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'ok' });
    expect(uses(chain)).toHaveLength(2);
    const away = host({ pos: { x: 4800, y: 9010, z: 0 }, nearby: [central, second], portalOnUse: true, portalShift: 5000, walks: [NO_ROUTE, OK, OK] });
    const r = await away.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toContain("left the goal's landblock");
    expect(uses(away)).toHaveLength(1);
  });

  it('a failure a portal cannot fix never hops: a point out of range, a door', async () => {
    const neg = hostAt({ nearby: [central], portalOnUse: true });
    expect(await neg.host.walk(indoorWalk({ point: { x: -10, y: 1264, z: 0 } }), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(neg.calls).toEqual([]);
    const door = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: 'stopped 3.0 m short: a door that will not open' }] });
    expect(await door.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(door.calls).toEqual([]);
  });

  it('a hop that leaves the goal\'s landblock stops there: stuck, no walk from the new place', async () => {
    const h = hostAt({ portalShift: 4000, nearby: [portalAt(0x5000_0006, 'Holtburg')], portalOnUse: true, walks: [NO_ROUTE, OK, OK] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toContain("left the goal's landblock through Holtburg");
    expect(uses(h)).toHaveLength(1);
    expect(h.walkArgs).toHaveLength(2); // the failed walk and the use step's walk to the portal; none after the hop
  });

  it('an attack or a timeout on the walk to the portal ends the step with that answer, with no use', async () => {
    const far = portalAt(0x5000_0008, 'Far Portal', 30); // beyond NEAR_USE_M: the host walks to it first
    const hit = hostAt({ nearby: [far, second], portalOnUse: true, walks: [NO_ROUTE, { ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(uses(hit)).toEqual([]);
    const slow = hostAt({ nearby: [far, second], portalOnUse: true, walks: [NO_ROUTE, { ok: false, message: 'timed out 12.0 m short after 90 s' }] });
    expect(await slow.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(uses(slow)).toEqual([]);
  });

  it('a portal on another storey is not the way on, and a nearer one on this floor wins', async () => {
    const below = portalAt(0x5000_0007, 'Pit Portal', 4, -8);
    const h = hostAt({ nearby: [below, central], portalOnUse: true, walks: [NO_ROUTE, OK, OK] });
    await h.host.walk(indoorWalk(), ALIVE);
    expect(uses(h)).toEqual([`use ${central.guid}`]);
  });

  it('the dungeon\'s way out is never a hop, with no other portal the walk fails as before', async () => {
    const h = hostAt({ nearby: [exit], portalOnUse: true, walks: [NO_ROUTE] });
    expect(await h.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(uses(h)).toEqual([]);
    expect(h.walkArgs).toHaveLength(1);
  });

  it.each([['Exit to Sanamar', true], ['Leave the Hall', true], ['Return to Town', true], ['Recall Point', true], ['Town Network', true], ['Returning Hall', false], ['Central Courtyard', false]])('LEAVES_PLACE on %s is %s', (name, leaves) => {
    expect(LEAVES_PLACE.test(name)).toBe(leaves);
  });

  it('an outdoor walk, or one stopped by an attack, never hops, and a walk under attack that is interrupted is not hopped', async () => {
    const out = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE] });
    await out.host.walk(walkAction({ indoor: false }), ALIVE);
    expect(out.calls).toEqual([]);
    const hit = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(hit.calls).toEqual([]);
  });
});
