/**
 * The agent API keeps no memory of places. It saved them by object number in browser storage, and the server gives a
 * number out again (ACE GuidManager: 6 hours while it runs, at once after a restart), so a carried item could answer to
 * the number of an old saved place: a strict playtest's "use the carried portal gem" walked 9.4 km toward a town for ten
 * minutes (2026-12-22). A carried item is never walked to, a list saved by an older build is deleted, and what the last
 * portal trip and a walk under way need they keep themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { pickAgentStorage } from '../tools/ac-agent/pageStorage.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const GEM = 0x80000f01;
const CREATURE = 0x10;
const VENDOR_FLAG = 0x200;
const PORTAL_FLAG = 0x40000;
const PLACES_KEY = 'acAgent.places.Claude Test';

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

let host: FakeHost;
let api: AgentApi;
let store: Map<string, string>;

beforeEach(() => {
  vi.useFakeTimers();
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  host = new FakeHost();
  // A wall between you and everything north of it: a straight walk stops short, so a use or give there plans a walk.
  host.wall = (_x, y) => y > 24 && y < 25.5;
  api = new AgentApi(host);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** You have not moved and no movement key is down. */
const expectStoodStill = (): void => {
  expect([host.me.x, host.me.y]).toEqual([80, 20]);
  expect([...host.keys]).toEqual([]);
};
/** The number of walks the walker was asked for. */
const walks = (): { n: () => number } => {
  const spy = vi.spyOn(api, 'walkTo');
  return { n: () => spy.mock.calls.length };
};
const carry = (guid: number, name: string, where: 'pack' | 'equipped' = 'pack', stale?: { flags?: number; itemType?: number; y?: number }): void => {
  host.inv.push({ guid, name, where, stack: 1 } as (typeof host.inv)[number]);
  // What the client can still hold for a thing picked up from the ground: its record, at the old world position.
  if (stale) host.add({ guid, name, itemType: stale.itemType ?? 0x800, objectDescFlags: stale.flags ?? 0, x: 80, y: stale.y ?? 120 });
};

describe('a carried item is used where you stand', () => {
  it('its number equals a place saved by an older build: the use is sent here and no walk starts', async () => {
    store.set(PLACES_KEY, JSON.stringify([[GEM, { name: 'Town Crier', kind: 'npc', cell: 0xa9b40019, x: 80, y: 120, z: 94, at: 1 }]]));
    carry(GEM, 'Portal Gem');
    run(api, host, 200);
    const asked = walks();
    const r = await settle(api, host, api.use(GEM), 30_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
    expect(host.sent).toContain(`use ${GEM.toString(16)}`);
    expect(r?.ok).toBe(true);
  });

  for (const where of ['pack', 'equipped'] as const) {
    it(`an old world position the client still holds (${where}): use sends it here`, async () => {
      carry(GEM, 'Portal Gem', where, {});
      run(api, host, 200);
      const asked = walks();
      const r = await settle(api, host, api.use(GEM), 30_000);
      expect(asked.n()).toBe(0);
      expectStoodStill();
      expect(host.sent).toContain(`use ${GEM.toString(16)}`);
      expect(r?.ok, r?.message).toBe(true);
    });
  }

  for (const [where, released] of [['pack', false], ['equipped', false], ['pack', true]] as const) {
    it(`walk_to its number (${where}${released ? ', the old record released' : ''}): refused at once, you carry it`, async () => {
      carry(GEM, 'Portal Gem', where, {});
      if (released) host.objs.get(GEM)!.lost = true;
      run(api, host, 200);
      const r = await settle(api, host, api.walkTo(GEM), 30_000);
      expect(r).toEqual({ ok: false, message: 'walking to Portal Gem: you carry or wear it, so there is nothing to walk to' });
      expectStoodStill();
    });
  }

  it('pick_up of its number (from a side pack): sent from here, no walk', async () => {
    carry(GEM, 'Portal Gem', 'pack', {});
    run(api, host, 200);
    const asked = walks();
    await settle(api, host, api.pickUp(GEM), 60_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
    expect(host.sent).toContain(`pickup ${GEM.toString(16)}`);
  });

  it('loot of its number: no walk to the old position', async () => {
    carry(GEM, 'Sack', 'pack', {});
    run(api, host, 200);
    const asked = walks();
    const r = await settle(api, host, api.loot(GEM, null), 60_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
    expect(r?.message ?? '').not.toContain("couldn't reach");
  });

  it('no server walk is waited out for it: an old position takes the use no longer than none does', async () => {
    const took = async (): Promise<number> => {
      const from = host.t;
      await settle(api, host, api.use(GEM), 60_000);
      return host.t - from;
    };
    carry(GEM, 'Portal Gem');
    run(api, host, 200);
    const without = await took();
    host.add({ guid: GEM, name: 'Portal Gem', itemType: 0x800, x: 80, y: 120 });
    run(api, host, 200);
    expect(await took()).toBe(without);
  });

  it('give to a thing you carry: no walk', async () => {
    carry(GEM, 'Portal Gem', 'pack', {});
    carry(GEM + 1, 'Peas');
    run(api, host, 200);
    const asked = walks();
    await settle(api, host, api.give(GEM + 1, GEM, null), 60_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
  });

  it('a carried record the client files as a portal: no walk into it', async () => {
    carry(GEM, 'Portal Gem', 'pack', { flags: PORTAL_FLAG });
    run(api, host, 200);
    const asked = walks();
    await settle(api, host, api.use(GEM), 60_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
  });

  it('a carried record the client files as a vendor: no walk up to it after the use', async () => {
    carry(GEM, 'Portal Gem', 'pack', { flags: VENDOR_FLAG, itemType: CREATURE });
    run(api, host, 200);
    const asked = walks();
    await settle(api, host, api.use(GEM), 60_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
  });

  it('a namesake lying in view is not taken for the one you carry', async () => {
    host.me.cell = 0x86020100;
    host.wall = null;
    carry(GEM, 'Portal Gem');
    host.add({ guid: GEM, name: 'Portal Gem', itemType: 0x800, cell: 0x86020100, x: 80, y: 120 });
    host.add({ guid: GEM + 2, name: 'Portal Gem', itemType: 0x800, cell: 0x86020100, x: 80, y: 30 });
    run(api, host, 200);
    const asked = walks();
    await settle(api, host, api.use('Portal Gem'), 30_000);
    expect(asked.n()).toBe(0);
    expectStoodStill();
    expect(host.sent.filter((s) => s.startsWith('use'))).toEqual([`use ${GEM.toString(16)}`]);
  });
});

describe('a place list saved by an older build', () => {
  it('is deleted once, and nothing else in storage changes', () => {
    const others: Array<[string, string]> = [
      ['acAgent.places.Someone Else', '[]'], ['acAgent.corpses.Claude Test', '[]'], ['acAgent.seenKinds.Claude Test', '{}'], ['ac.settings', '{"a":1}'],
    ];
    store.set(PLACES_KEY, '[[1,{}]]');
    for (const [k, v] of others) store.set(k, v);
    host.add({ guid: 0x80000e30, name: 'Town Crier', itemType: CREATURE, x: 80, y: 30 });
    run(api, host, 200);
    expect(store.has(PLACES_KEY)).toBe(false);
    for (const [k, v] of others) expect(store.get(k)).toBe(v);
    // Once: nothing writes it again, and a second look does not go after the key.
    store.set(PLACES_KEY, 'left by the test');
    run(api, host, 2000);
    expect(store.get(PLACES_KEY)).toBe('left by the test');
  });

  it('is not carried between launches of the agent page', () => {
    expect(pickAgentStorage([[PLACES_KEY, '[]'], ['acAgent.corpses.Claude Test', '[]'], ['ac.settings', '1']]))
      .toEqual([['acAgent.corpses.Claude Test', '[]']]);
  });
});

/** Walk past the wall-free side of the portal and through it, to the landscape of another landblock. */
const tripBy = (guid: number): void => {
  host.me.x = 80; host.me.y = 28.5;
  run(api, host, 200);
  host.screenName = 'portal-space';
  run(api, host, 500);
  host.me.cell = 0x00070143; host.me.x = 60; host.me.y = 60;
  host.screenName = 'world';
  run(api, host, 2500);
  host.objs.delete(guid);
  run(api, host, 200);
};

describe('after the last portal trip, the portal by name, out of view', () => {
  const PORTAL = 0x7a9b4080;
  const NOTE = 'you came through Portal to Town Network 3 s ago';
  beforeEach(() => {
    host.wall = null;
    host.cellSealed = (c) => (c & 0xffff) >= 0x100;
    host.add({ guid: PORTAL, name: 'Portal to Town Network', itemType: 0x10000, objectDescFlags: PORTAL_FLAG, x: 80, y: 30 });
    run(api, host, 200);
    tripBy(PORTAL);
  });

  it('use says you are through', async () => {
    const r = await settle(api, host, api.use('Portal to Town Network'), 10_000);
    expect(r?.ok).toBe(true);
    expect(r?.message).toContain(`used Portal to Town Network: ${NOTE}`);
    expect(host.sent.filter((s) => s.startsWith('use'))).toEqual([]);
  });

  it('walk_to says so too, and starts no walk', async () => {
    const r = await settle(api, host, api.walkTo('Portal to Town Network'), 10_000);
    expect(r?.ok).toBe(false);
    expect(r?.message).toContain(NOTE);
    expectStoodStill_at(60, 60);
  });

  it('another portal in view on its spot is the same one', async () => {
    host.add({ guid: PORTAL + 1, name: 'Town Gate', itemType: 0x10000, objectDescFlags: PORTAL_FLAG, cell: 0xa9b40019, x: 80, y: 30 });
    run(api, host, 200);
    const r = await settle(api, host, api.use(PORTAL + 1), 10_000);
    expect(r?.message).toContain(NOTE);
  });

  it('a thing you carry that has the portal\'s number since is used, not "through"', async () => {
    carry(PORTAL, 'Peas');
    const r = await settle(api, host, api.use(PORTAL), 30_000);
    expect(r?.message).not.toContain('you came through');
    expect(host.sent).toContain(`use ${PORTAL.toString(16)}`);
  });
});

describe('after an outdoor to outdoor trip, while the client still holds the portal', () => {
  const PORTAL = 0x7a9b4080;
  const NAME = 'Portal to Town Network';
  const NOTE = 'you came through Portal to Town Network';
  beforeEach(() => {
    host.wall = null;
    host.add({ guid: PORTAL, name: NAME, itemType: 0x10000, objectDescFlags: PORTAL_FLAG, x: 80, y: 30 });
    host.me.x = 80; host.me.y = 28.5;
    run(api, host, 200);
    host.screenName = 'portal-space';
    run(api, host, 500);
    host.me.cell = 0x10100019; host.me.x = 60; host.me.y = 60;
    // Released out of range, not yet deleted (world/ObjectMaint.ts holds it 25 s).
    host.objs.get(PORTAL)!.lost = true;
    host.screenName = 'world';
    run(api, host, 2500);
  });

  it('use by name says you are through', async () => {
    const r = await settle(api, host, api.use(NAME), 10_000);
    expect(r?.ok).toBe(true);
    expect(r?.message).toContain(`used ${NAME}: ${NOTE}`);
    expectStoodStill_at(60, 60);
  });

  for (const [how, target] of [['name', NAME], ['number', PORTAL]] as const) {
    it(`walk_to by ${how} says so too, and starts no walk`, async () => {
      const r = await settle(api, host, api.walkTo(target), 10_000);
      expect(r?.ok).toBe(false);
      expect(r?.message).toContain(NOTE);
      expectStoodStill_at(60, 60);
    });
  }

  it('a portal of the same name standing near you is walked to', async () => {
    host.add({ guid: PORTAL + 1, name: NAME, itemType: 0x10000, objectDescFlags: PORTAL_FLAG, cell: 0x10100019, x: 60, y: 90 });
    run(api, host, 200);
    const r = await settle(api, host, api.walkTo(NAME), 30_000);
    expect(r?.message).not.toContain('you came through');
    expect(host.me.y).toBeGreaterThan(75);
  });
});

describe('after a short hop to the next landblock, with the portal still in view', () => {
  const PORTAL = 0x7a9b4080;
  const NAME = 'Portal to Town Network';
  beforeEach(() => {
    host.wall = null;
    host.add({ guid: PORTAL, name: NAME, itemType: 0x10000, objectDescFlags: PORTAL_FLAG, x: 80, y: 30 });
    host.me.x = 80; host.me.y = 28.5;
    run(api, host, 200);
    host.screenName = 'portal-space';
    run(api, host, 500);
    // The landblock to the south, 52 m from the portal.
    host.me.cell = 0xa9b30020; host.me.x = 80; host.me.y = 170;
    host.screenName = 'world';
    run(api, host, 2500);
  });

  // The last is a route's portal step (agent/routeNodes.ts).
  for (const [how, target, opts] of [['name', NAME, {}], ['number', PORTAL, {}], ['number, into it', PORTAL, { within: 0.5, enterPortal: true }]] as const) {
    it(`walk_to by ${how} walks to it`, async () => {
      const r = await settle(api, host, api.walkTo(target, opts), 30_000);
      expect(r?.message).not.toContain('you came through');
      expect(host.me.y).toBeGreaterThan(200);
    });
  }
});

function expectStoodStill_at(x: number, y: number): void {
  expect([host.me.x, host.me.y]).toEqual([x, y]);
  expect([...host.keys]).toEqual([]);
}

describe('a target that goes out of view during a walk', () => {
  const ID = 0x80000e30;
  const kinds: Array<[string, { itemType: number; objectDescFlags: number }]> = [
    ['an NPC', { itemType: CREATURE, objectDescFlags: 0 }],
    ['a portal', { itemType: 0x10000, objectDescFlags: PORTAL_FLAG }],
  ];
  beforeEach(() => { host.wall = null; });

  for (const [what, k] of kinds) {
    it(`${what}: the walk goes on to where it was`, async () => {
      host.add({ guid: ID, name: 'Far Thing', ...k, x: 80, y: 60 });
      run(api, host, 200);
      let looks = 0;
      const r = await settle(api, host, api.walkTo(ID, { within: 2 }), 30_000, () => {
        looks++;
        if (looks === 10) host.objs.get(ID)!.lost = true; // released out of range first (world/ObjectMaint.ts)
        if (looks === 20) host.objs.delete(ID);
      });
      expect(r?.ok).toBe(true);
      expect(host.me.y).toBeGreaterThan(52);
    });
  }

  it('dropped by the client during a port the walk began in: not "vanished" while still in portal space', async () => {
    host.add({ guid: ID, name: 'Far Thing', itemType: CREATURE, x: 80, y: 60 });
    run(api, host, 200);
    host.screenName = 'portal-space';
    let looks = 0;
    const r = await settle(api, host, api.walkTo(ID, { within: 2 }), 5_000, () => { if (++looks === 10) host.objs.delete(ID); });
    expect(r).toBeNull();
    api.stopMoving();
  });

  it('a thing lying about that leaves view is not walked on to', async () => {
    host.add({ guid: ID, name: 'Far Thing', itemType: 0x800, x: 80, y: 60 });
    run(api, host, 200);
    let looks = 0;
    const r = await settle(api, host, api.walkTo(ID, { within: 2 }), 30_000, () => {
      looks++;
      if (looks === 10) host.objs.get(ID)!.lost = true;
      if (looks === 20) host.objs.delete(ID);
    });
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/vanished/);
    expect(host.me.y).toBeLessThan(45);
  });

  it('removed by the server while in view: the walk ends, as before', async () => {
    host.add({ guid: ID, name: 'Far Thing', itemType: CREATURE, x: 80, y: 60 });
    run(api, host, 200);
    let looks = 0;
    const r = await settle(api, host, api.walkTo(ID, { within: 2 }), 30_000, () => { if (++looks === 10) host.objs.delete(ID); });
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/vanished/);
    expect(host.me.y).toBeLessThan(40);
  });
});
