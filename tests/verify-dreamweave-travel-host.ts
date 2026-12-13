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
import { NO_PROGRESS_MS, createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.js';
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
  /** Chat lines and portal events appear after this many calls to `say` / `use`. */
  portalOnSay?: boolean;
  portalOnUse?: boolean;
}

function fakeApi(o: FakeOpts = {}) {
  const calls: string[] = [];
  let pos = o.pos ?? here;
  let seq = 0;
  const events: Array<{ seq: number; type: string; text: string }> = [];
  const portal = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }, { seq: ++seq, type: 'portal', text: 'arrived' }); pos = { x: pos.x + 5000, y: pos.y, z: pos.z }; };
  const walkArgs: Array<{ target: string; opts: Record<string, unknown> }> = [];
  const api = {
    self: () => ({ pos: o.posNow ? o.posNow() : pos, cell: '0x00000000', combatMode: 'peace' }),
    nearby: () => o.nearby ?? [],
    inventory: () => o.inventory ?? [],
    status: () => ({ screen: 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    stopMoving: () => { calls.push('stop'); return { ok: true, message: '' }; },
    say: (t: string) => { calls.push(`say ${t}`); if (o.portalOnSay) portal(); return { ok: true, message: `sent: ${t}` }; },
    use: async (t: number | string) => { calls.push(`use ${String(t)}`); if (o.portalOnUse) portal(); return { ok: true, message: 'used' }; },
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
  const indoorWalk = (): WalkAction => walkAction({ indoor: true, point: { x: 5000, y: 9000, z: 0 }, distanceM: 71 });
  const central = { guid: 0x5000_0002, name: 'Central Courtyard', kind: 'portal', dist: 10, bearing: 90, relBearing: 0, dz: 0 };
  const exit = { guid: 0x5000_0003, name: 'Exit to Sanamar', kind: 'portal', dist: 5, bearing: 0, relBearing: 0, dz: 0 };
  const NO_ROUTE = { ok: false, message: 'stopped 71.0 m short: no way on foot to there' };

  it('the progress watch gives up after NO_PROGRESS_MS without the body coming nearer, and a nearer step resets it', async () => {
    let t = 0;
    let x = 1000;
    const f = fakeApi({ posNow: () => ({ x, y: 2000, z: 0 }) });
    const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
    await h.walk(indoorWalk(), ALIVE);
    const giveUp = f.walkArgs[0]!.opts.giveUp as () => string | null;
    expect(giveUp()).toBeNull();
    t = NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    x += 10; // 10 m nearer: the clock restarts
    expect(giveUp()).toBeNull();
    t += NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    t += 2000;
    expect(giveUp()).toMatch(/no nearer the goal in 40 s/);
  });

  it('indoors, a failed walk uses the nearest portal that is not the way out, then walks again', async () => {
    const h = host({ nearby: [exit, central], portalOnUse: true, walks: [NO_ROUTE, { ok: true, message: 'arrived' }] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toContain('through Central Courtyard');
    // the failed walk, the use step's own walk to the portal, the walk after it
    expect(h.walkArgs).toHaveLength(3);
    expect(h.calls.filter((c) => c.startsWith('use '))).toEqual([`use ${central.guid}`]);
  });

  it('a walk that still fails after the hop is stuck and says how many hops it made', async () => {
    const h = host({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE, { ok: true, message: 'arrived' }, NO_ROUTE] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toMatch(/after 1 portal hop/);
  });

  it('the dungeon\'s way out is never a hop, and with no other portal the walk fails as before', async () => {
    const h = host({ nearby: [exit], portalOnUse: true, walks: [NO_ROUTE] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(h.calls.filter((c) => c.startsWith('use '))).toEqual([]);
    expect(h.walkArgs).toHaveLength(1);
  });

  it('an outdoor walk, or one stopped by an attack, never hops', async () => {
    const out = host({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE] });
    await out.host.walk(walkAction({ indoor: false }), ALIVE);
    expect(out.calls).toEqual([]);
    const hit = host({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(hit.calls).toEqual([]);
  });
});
