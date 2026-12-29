/**
 * The create waiting line (dreamweave/net/createLane.ts, ?createlane=): new world objects are created over several frames, and
 * nothing else is delayed or reordered. Real wire bytes, connection dispatch, session gate, message handler, blob gate and object
 * table (tests/_harness/createLaneClient.ts); the clock and the frames are fake.
 */
import { describe, expect, it } from 'vitest';
import { ME, createClient, objectState, wire, worldState, type Client, type CreateSpec } from './_harness/createLaneClient.js';
import { CREATE_LANE_COVERED_BUDGET_MS } from '../packages/renderer/src/dreamweave/net/createLane.js';
import { CREATE_LANE_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const A = 0x80000101;
const B = 0x80000102;
const C = 0x80000103;
const ITEM = 0x80000201;

const creature = (guid: number, over: Partial<CreateSpec> = {}): CreateSpec => ({ guid, x: 10 + (guid & 0xff), ...over });
const held = (guid: number, holder: number, over: Partial<CreateSpec> = {}): CreateSpec => ({ guid, x: 10, parent: holder, wielder: holder, itemType: 1, ...over });
const present = (c: Client): number[] => [...c.som.getAllObjects().keys()].sort((a, b) => a - b);

/** A client with `n` creatures sent in one burst. */
function burst(n: number, cost: number, first = 0x80001000): Client {
  const c = createClient({ lane: true, cost: () => cost });
  for (let i = 0; i < n; i++) c.receive(wire.create(creature(first + i)));
  return c;
}

describe('create line: budget', () => {
  it('a lone create runs in its message\'s own turn', () => {
    const c = createClient({ lane: true, cost: () => 40 });
    c.receive(wire.create(creature(A)));
    expect(present(c)).toEqual([A]);
    expect(c.lane!.size).toBe(0);
  });

  it('spends 6 ms a frame while the world shows, in arrival order', () => {
    const c = burst(20, 2);
    expect(c.created.length).toBe(3); // 0, 2 and 4 ms spent: the fourth finds the budget gone
    for (let frame = 0; frame < 3; frame++) {
      const before = c.created.length;
      c.frame();
      expect(c.created.length - before).toBe(3);
    }
    for (let i = 0; i < 10; i++) c.frame();
    expect(c.created).toEqual(Array.from({ length: 20 }, (_, i) => 0x80001000 + i));
  });

  it('spends 24 ms a frame while the tunnel covers the world', () => {
    const c = createClient({ lane: true, cost: () => 2 });
    c.frame(true);
    for (let i = 0; i < 40; i++) c.receive(wire.create(creature(0x80001000 + i)));
    expect(c.created.length).toBe(CREATE_LANE_COVERED_BUDGET_MS / 2);
    c.frame(true);
    expect(c.created.length).toBe(CREATE_LANE_COVERED_BUDGET_MS);
  });

  it('creates at least one a frame whatever it costs', () => {
    const c = burst(5, 50);
    expect(c.created.length).toBe(1);
    for (let n = 2; n <= 5; n++) {
      c.frame();
      expect(c.created.length).toBe(n);
    }
  });

  it('a create that has waited 500 ms runs whatever the budget', () => {
    const c = burst(10, 50);
    c.clock.t += 449; // 50 ms have passed with the first create: 499 ms of waiting
    c.frame();
    expect(c.created.length).toBe(2);
    c.clock.t += 500;
    c.frame();
    expect(c.created.length).toBe(10);
  });

  it('a flood faster than the line drains never waits past the cap', () => {
    const c = createClient({ lane: true, cost: () => 6 });
    const sentAt = new Map<number, number>();
    let worst = 0;
    let overdueAfterFrame = 0;
    let guid = 0x80010000;
    let seen = 0;
    const note = (): void => {
      for (; seen < c.created.length; seen++) worst = Math.max(worst, c.clock.t - sentAt.get(c.created[seen])!);
    };
    for (let frame = 0; frame < 200; frame++) {
      for (let i = 0; i < 4; i++) { sentAt.set(guid, c.clock.t); c.receive(wire.create(creature(guid++))); note(); }
      c.clock.t += 16;
      const started = c.clock.t;
      c.frame();
      note();
      // The rule itself: nothing that was 500 ms old when the frame began is still waiting after it.
      for (const [g, at] of sentAt) if (started - at >= 500 && c.lane!.isWaiting(g)) overdueAfterFrame++;
    }
    expect(c.created.length).toBeGreaterThan(600);
    expect(c.lane!.size).toBeLessThan(200);
    // 500 ms, then the next frame, which runs what was overdue when it began. Longer frames bunch the arrivals, so the excess
    // swings between a frame and a few hundred ms; it is never the whole line run again and again (judged as the drain goes,
    // this worst case is over 1000).
    expect(worst).toBeGreaterThan(400);
    expect(worst).toBeLessThan(800);
    expect(overdueAfterFrame).toBe(0);
  });

  it('a hidden tab drains everything on each beat, and runs arrivals at once', () => {
    const c = burst(30, 5);
    c.frame(false, true);
    expect(c.created.length).toBe(30);
    for (let i = 0; i < 30; i++) c.receive(wire.create(creature(0x80002000 + i)));
    expect(c.created.length).toBe(60);
  });
});

describe('create line: order', () => {
  it('a held item is created after its holder', () => {
    const c = burst(3, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(held(ITEM, A)));
    expect(c.lane!.isWaiting(A) && c.lane!.isWaiting(ITEM)).toBe(true);
    while (c.lane!.size) c.frame();
    expect(c.created.indexOf(A)).toBeLessThan(c.created.indexOf(ITEM));
    expect(c.attached.get(ITEM)).toBe(`${A}:1`);
  });

  it('a holder whose held item is parked for it is created at once', () => {
    const c = createClient({ lane: true, cost: () => 10 });
    c.receive(wire.create(held(ITEM, A))); // before its holder: parked by the blob gate
    c.receive(wire.create(creature(B)));
    c.receive(wire.create(creature(A)));
    expect(present(c)).toContain(ITEM);
    c.receive(wire.propertyInt(ITEM, 19, 5));
    expect(c.som.getAllObjects().get(ITEM)!.value).toBe(5);
  });

  it('a message naming a waiting item creates its holder, then the item, and nothing else', () => {
    const c = burst(3, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(creature(B)));
    c.receive(wire.create(held(ITEM, A)));
    const before = c.created.length;
    c.receive(wire.propertyInt(ITEM, 19, 77));
    expect(c.created.slice(before)).toEqual([A, ITEM]);
    expect(c.lane!.isWaiting(B)).toBe(true);
    expect(c.som.getObject(ITEM)!.value).toBe(77);
  });

  it('a message naming a holder also creates the items waiting on it', () => {
    const c = createClient({ lane: true, cost: () => 10 });
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(held(ITEM, A)));
    expect(c.lane!.isWaiting(ITEM)).toBe(true);
    c.receive(wire.remove(A));
    expect(c.lane!.size).toBe(0);
    expect(c.created).toEqual([A, ITEM]);
  });

  it('a rebuild of a holder comes after the items waiting on it', () => {
    for (const rebuild of [wire.updateObject(creature(A, { name: 'renamed' })), wire.create(creature(A, { instance: 2 }))]) {
      const c = createClient({ lane: true, cost: () => 10 });
      const off = createClient({ lane: false });
      for (const x of [c, off]) { x.receive(wire.create(creature(A))); x.receive(wire.create(held(ITEM, A))); x.receive(rebuild); }
      expect(c.lane!.size).toBe(0);
      expect(worldState(c)).toEqual(worldState(off));
    }
  });

  it('a held item that does not wait is created after its waiting holder', () => {
    const c = burst(1, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create({ guid: ITEM, wielder: A, itemType: 1 })); // no position and no parent: not for the line
    expect(c.created.slice(1)).toEqual([A, ITEM]);
  });

  it('a create or update counts its own id only: a held item does not pull its holder forward', () => {
    const c = burst(1, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(creature(B)));
    c.receive(wire.create(held(ITEM, A)));
    expect(c.lane!.isWaiting(A)).toBe(true);
    c.receive(wire.updateObject(creature(B, { name: 'renamed' })));
    expect(c.lane!.isWaiting(A)).toBe(true);
    expect(c.som.getAllObjects().get(B)!.name).toBe('renamed');
  });

  it('a message that names nothing waiting creates nothing', () => {
    const c = burst(5, 10);
    c.receive(wire.chat());
    c.receive(wire.position(0x8000ffff, 3, 2));
    expect(c.created.length).toBe(1);
  });

  it('a delete of a waiting object creates it, then deletes it', () => {
    const c = burst(1, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.remove(A));
    expect(c.created).toContain(A);
    expect(present(c)).not.toContain(A);
    while (c.lane!.size) c.frame();
    expect(present(c)).not.toContain(A);
  });

  it('finds an id behind a one-byte sequence, in an ungated message and in a game event', () => {
    const c = burst(1, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(creature(B)));
    c.receive(wire.vital(A, 7));
    expect(c.som.getAllObjects().get(A)!.healthCurrent).toBe(7);
    expect(c.lane!.isWaiting(B)).toBe(true);
    c.receive(wire.health(B, 0.5));
    expect(c.som.getAllObjects().get(B)!.staminaCurrent).toBe(50);
  });
});

describe('create line: lookups, lifecycle, errors', () => {
  it('a lookup by id creates a waiting object; an enumeration does not list it', () => {
    const c = burst(1, 10);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create(creature(B)));
    expect(present(c)).not.toContain(A);
    expect(c.som.getObject(A)?.guid).toBe(A);
    expect(present(c)).toContain(A);
    expect(c.lane!.isWaiting(B)).toBe(true);
    expect(c.som.getObject(0x8000ffff)).toBeUndefined();
  });

  it('a teleport creates everything that arrived before it', () => {
    const c = burst(8, 10);
    c.receive(wire.teleport());
    expect(c.atTeleport).toEqual([present(c)]);
    expect(c.atTeleport[0].length).toBe(8);
    expect(c.lane!.size).toBe(0);
  });

  it('teardown (relog) and a disconnect empty the line without creating, and the line works again', () => {
    for (const end of [(c: Client) => c.lane!.clear(), (c: Client) => c.disconnect()]) {
      const c = burst(8, 10);
      end(c);
      expect(c.lane!.size).toBe(0);
      c.som.clear();
      for (let i = 0; i < 5; i++) c.frame();
      expect(c.created.length).toBe(1);
      c.receive(wire.create(creature(A)));
      c.receive(wire.create(creature(B)));
      expect(present(c)).toContain(A);
      c.frame();
      expect(present(c)).toEqual([A, B]);
    }
  });

  it('a gate release goes through the line', async () => {
    const c = createClient({ lane: true, cost: () => 10 });
    const release = c.holdGate();
    for (let i = 0; i < 10; i++) c.receive(wire.create(creature(0x80001000 + i)));
    expect(c.created.length).toBe(0);
    c.frame(true);
    await release();
    expect(c.created.length).toBe(3); // 24 ms covered
    expect(c.lane!.size).toBe(7);
  });

  it('a create that throws does not stop the line', () => {
    const c = createClient({ lane: true, cost: () => 10, throws: new Set([B]) });
    for (const g of [A, B, C]) c.receive(wire.create(creature(g)));
    while (c.lane!.size) c.frame();
    expect(c.errors).toEqual([B]);
    expect(c.created).toEqual([A, C]);
  });

  it('nothing waits outside a world session', () => {
    const c = createClient({ lane: true, cost: () => 50, inWorld: () => false });
    for (const g of [A, B, C]) c.receive(wire.create(creature(g)));
    expect(c.created).toEqual([A, B, C]);
  });

  it('own inventory, contained items, missiles and known objects never wait', () => {
    const c = burst(1, 50);
    c.receive(wire.create(creature(A)));
    c.receive(wire.create({ guid: ITEM, container: ME, itemType: 1 }));
    c.receive(wire.create({ guid: ITEM + 1, x: 4, wielder: ME, parent: ME, itemType: 1 }));
    c.receive(wire.create({ guid: ITEM + 2, x: 4, container: C, itemType: 1 }));
    c.receive(wire.create({ guid: ITEM + 3, x: 4, missile: true }));
    expect(c.inventory.has(ITEM) && c.inventory.has(ITEM + 1)).toBe(true);
    expect(c.contained.get(ITEM + 2)).toBe(C);
    expect(c.created).toContain(ITEM + 3);
    expect(c.lane!.size).toBe(1);
    const known = 0x80001000;
    c.receive(wire.create(creature(known, { name: 'again', instance: 2 })));
    expect(c.som.getAllObjects().get(known)!.name).toBe('again');
    expect(c.lane!.size).toBe(1);
  });
});

describe('create line: switch', () => {
  it('?createlane=0 leaves no line and no lookup hook', () => {
    const c = createClient({ lane: false, cost: () => 50 });
    expect(c.lane).toBeNull();
    expect(c.som.createWaiting).toBeNull();
    for (const g of [A, B, C]) c.receive(wire.create(creature(g)));
    expect(c.created).toEqual([A, B, C]);
  });

  it('is on by default in DreamWeave only, and =0 turns it off', () => {
    const on = (search: string, dreamWeave: boolean): boolean => perfSwitchOn('createlane', { search, dreamWeave, urlOverrides: false, dreamWeaveDefault: CREATE_LANE_DREAMWEAVE_DEFAULT });
    expect([on('', true), on('', false), on('?createlane=0', true)]).toEqual([true, false, false]);
  });
});

/* ── The same end state with the line on and off ─────────────────────────────────────────── */

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each object's own messages in the order a server would send them; the streams are then interleaved at random. */
function scenario(r: () => number): Uint8Array[] {
  const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)];
  const creatures = Array.from({ length: 14 }, (_, i) => 0x80000100 + i);
  const updates = (guid: number, instance: number, n: number): Uint8Array[] => {
    let seq = 1;
    return Array.from({ length: n }, () => {
      seq++;
      return pick([
        () => wire.position(guid, Math.floor(r() * 90), seq, instance),
        () => wire.motion(guid, instance),
        () => wire.setState(guid, pick([0, 0x400, 0x4000]), seq, instance),
        () => wire.propertyInt(guid, 19, Math.floor(r() * 1000)),
        () => wire.vital(guid, 1 + Math.floor(r() * 9)),
        () => wire.health(guid, r()),
        () => wire.appearance(guid, seq, instance),
        () => wire.updateObject({ guid, instance, x: 5, name: `upd${seq}` }),
      ])();
    });
  };
  const streams: Uint8Array[][] = creatures.map((guid) => {
    const s = [wire.create(creature(guid)), ...updates(guid, 1, Math.floor(r() * 4))];
    const end = r();
    if (end < 0.15) s.push(wire.remove(guid));
    else if (end < 0.3) s.push(wire.remove(guid), wire.create(creature(guid, { instance: 2 })), ...updates(guid, 2, 2));
    else if (end < 0.36) s.push(wire.create(creature(guid, { name: 'resent' })));
    return s;
  });
  for (let i = 0; i < 8; i++) {
    const item = 0x80000200 + i;
    const holder = pick(creatures);
    const shape = r();
    const s: Uint8Array[] = [];
    if (shape < 0.3) s.push(wire.parent(holder, item), wire.create(held(item, holder))); // ACE: the ParentEvent first
    else if (shape < 0.6) s.push(wire.create(held(item, holder)));
    else if (shape < 0.75) s.push(wire.create({ guid: item, wielder: holder, itemType: 1 }), wire.parent(holder, item));
    else s.push(wire.create({ guid: item, x: 20 + i, itemType: 1 }), wire.parent(holder, item));
    s.push(...updates(item, 1, Math.floor(r() * 2)));
    const end = r();
    if (end < 0.15) s.push(wire.remove(item));
    else if (end < 0.25) s.push(wire.pickup(item));
    streams.push(s);
  }
  streams.push([wire.create({ guid: 0x80000300, container: ME, itemType: 1 })]);
  streams.push([wire.create({ guid: 0x80000301, x: 3, missile: true }), wire.remove(0x80000301)]);
  streams.push([wire.create({ guid: 0x80000302, x: 3, container: creatures[0], itemType: 1 })]);
  streams.push([wire.chat(), wire.chat()]);
  if (r() < 0.5) streams.push([wire.teleport()]);

  const out: Uint8Array[] = [];
  // Creates come mostly first, as a server sends an area: a stream is picked in order of list position, loosely.
  while (streams.some((s) => s.length)) {
    const live = streams.filter((s) => s.length);
    out.push(live[Math.floor(r() * r() * live.length)].shift()!);
  }
  return out;
}

describe('create line: the same world with the line on and off', () => {
  it('over 300 random interleavings, after every message and at the end', () => {
    let waited = 0;
    let longest = 0;
    let teleports = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const messages = scenario(r);
      const costs = rng(seed * 7 + 1);
      const on = createClient({ lane: true, cost: () => 1 + Math.floor(costs() * 8) });
      const off = createClient({ lane: false });
      for (const m of messages) {
        on.receive(m);
        off.receive(m);
        longest = Math.max(longest, on.lane!.size);
        if (on.lane!.size) waited++;
        // Whatever exists with the line on looks exactly as without it; whatever is missing is still waiting.
        for (const o of off.som.getAllObjects().values()) {
          const mine = on.som.getAllObjects().get(o.guid);
          if (!mine) expect(on.lane!.isWaiting(o.guid), `seed ${seed}: 0x${o.guid.toString(16)} is gone`).toBe(true);
          else expect(objectState(on, mine), `seed ${seed} after ${[...m].map((v) => v.toString(16).padStart(2, '0')).join('')}`).toBe(objectState(off, o));
        }
        for (const g of on.som.getAllObjects().keys()) expect(off.som.getAllObjects().has(g), `seed ${seed}: 0x${g.toString(16)} is extra`).toBe(true);
        if (r() < 0.15) { const covered = r() < 0.3; on.clock.t += r() * 40; on.frame(covered); }
      }
      for (let i = 0; i < 100 && on.lane!.size; i++) { on.clock.t += 16; on.frame(); }
      expect(on.lane!.size).toBe(0);
      expect(worldState(on), `seed ${seed}`).toEqual(worldState(off));
      expect([...on.inventory], `seed ${seed}`).toEqual([...off.inventory]);
      expect([...on.contained].sort(), `seed ${seed}`).toEqual([...off.contained].sort());
      expect(on.atTeleport, `seed ${seed}`).toEqual(off.atTeleport);
      expect(on.errors).toEqual([]);
      teleports += off.atTeleport.length;
    }
    // The comparison is not of two clients that both created everything at once.
    expect(longest).toBeGreaterThanOrEqual(8);
    expect(waited).toBeGreaterThan(1000);
    expect(teleports).toBeGreaterThan(50);
  });
});
