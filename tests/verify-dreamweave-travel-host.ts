/**
 * DreamWeave auto-travel host (dreamweave/autoplay/travelHost.ts): the navFollow actions over a FAKE agent API. Only the surface the
 * host and routeNodes read is faked; the point is what each action asks of the API and how its answer maps to a result.
 */
import { describe, expect, it } from 'vitest';
import type { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { parseMapCoords } from '../packages/renderer/src/agent/AgentApi.js';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.js';
import { mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.js';
import type { GemAction, PortalAction, RecallAction, TalkAction, WalkAction } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';

const ALIVE = { alive: () => true };
const land = { cell: 0xa9b4001c, x: 96, y: 48, z: 12 };
const here = { x: 1000, y: 2000, z: 5 };

interface FakeOpts {
  pos?: { x: number; y: number; z: number };
  nearby?: Array<Record<string, unknown>>;
  inventory?: Array<{ guid: number; name: string }>;
  walk?: { ok: boolean; message: string; attacked?: boolean };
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
    self: () => ({ pos, cell: '0x00000000', combatMode: 'peace' }),
    nearby: () => o.nearby ?? [],
    inventory: () => o.inventory ?? [],
    status: () => ({ screen: 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    stopMoving: () => { calls.push('stop'); return { ok: true, message: '' }; },
    say: (t: string) => { calls.push(`say ${t}`); if (o.portalOnSay) portal(); return { ok: true, message: `sent: ${t}` }; },
    use: async (t: number | string) => { calls.push(`use ${String(t)}`); if (o.portalOnUse) portal(); return { ok: true, message: 'used' }; },
    walkTo: async (target: string | number, opts: Record<string, unknown>) => { walkArgs.push({ target: String(target), opts }); return o.walk ?? { ok: true, message: 'arrived' }; },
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
