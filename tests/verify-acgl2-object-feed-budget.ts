/**
 * acgl2 host: the server-object feed's time budget (`sources.workBudgetMs`, `?buildbudget=`).
 *
 * The real feed over a fake layer whose `create` and appearance `set` move an injected clock, so a frame's work is exactly what was started in it. Pinned:
 *   - a frame's builds and dresses stop being started once they reach the budget, at least one item goes through every frame, and nothing is starved;
 *   - order: the local player, the selected object and the attacker, then nearest; bodies (undressed) before dresses; held items never before their holder;
 *   - one character on its own is built, dressed and given its held items on the same frame, whatever they cost;
 *   - removal and reset while queued; a look change of a drawn character is rebuilt at once;
 *   - a dress that missed a streamed file is tried again when files arrive, not only on the backoff;
 *   - without the budget (absent, 0, `?buildbudget=0`) the feed behaves as before: every body at once, DRESSES_PER_FRAME dresses, the backoff alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noteDatMiss } from '@ac/dat-parser/streaming/DatMiss.js';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import {
  Acgl2ObjectFeed, DRESSES_PER_FRAME, FeedWhy, FEED_WORK_BUDGET_MS, FEED_WORK_STARVE_MS, FEED_WORK_DRESS_STARVE_MS, MISS_ARRIVAL_WINDOW_FRAMES, OBJECT_REFUSED_RETRY_FRAMES,
  type Acgl2ObjectDresser, type Acgl2ObjectTarget, type FeedObject, type FeedPlayer, type ObjectFeedSources,
} from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { TestNode } from './_harness/testNode.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { copyRecord, hangCopy, takeCopyOff } from './_harness/heldCopyFixture.ts';

const KNOBS: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, dynFeed: 0, listFix: true, feedFx: true };
const BUDGET = 6;
/** The frame time outside the feed's work, as the fake clock sees it. */
const FRAME_MS = 16;

// ---------------------------------------------------------------------------------------------------------------- fakes

class Clock { t = 1000; }

type Fed = FeedObject & { mesh: TestNode; record: ObjectRecord };

function rootAt(x: number): TestNode {
  const g = new TestNode();
  for (let i = 0; i < 4; i++) { const p = new TestNode(); p.name = `part_${i}`; p.add(new TestNode()); g.add(p); }
  g.position.set(x, 0, 0);
  return g;
}

/** A recoloured creature `x` metres from the player, unless `over` says otherwise. */
function creature(guid: number, x: number, over: Partial<Record<keyof FeedObject, unknown>> = {}): Fed {
  const mesh = rootAt(x);
  return {
    guid, setupId: 0x02000001, itemType: ItemType.Creature, objectDescFlags: 0, mesh, record: recordFromRoot(mesh),
    basePalette: 0, subPalettes: [{ paletteId: 1, offset: 0, length: 1 }], textureChanges: [], animPartChanges: [], wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
    ...over,
  } as unknown as Fed;
}

/** The node `wield` hung for each item, so a test can take it off again. */
const copyNodes = new Map<number, TestNode>();
const unwield = (item: Fed): void => takeCopyOff(copyNodes.get(item.guid)!);

/** A held item (not a world object the feed walks by itself: `wielderId`), hung on its holder's part 1. */
function wield(holder: Fed, itemGuid: number, setupId = 0x02000009): Fed {
  const item = creature(itemGuid, 0, { itemType: ItemType.MeleeWeapon, wielderId: holder.guid, setupId });
  const node = new TestNode();
  node.name = 'wielded_1';
  node.userData.wieldedGuid = itemGuid;
  node.userData.acWieldedPlacement = 3;
  hangCopy(holder.mesh.getObjectByName('part_1')!, node);
  expect(copyRecord(node)!.heldGuid).toBe(itemGuid);
  copyNodes.set(itemGuid, node);
  return item;
}

interface Costs { build: number; dress: number }

class Layer implements Acgl2ObjectTarget {
  next = 1;
  readonly live = new Map<number, number>(); // handle -> setupId
  readonly attached = new Map<number, number>(); // item handle -> holder handle
  readonly posed = new Set<number>();
  /** Every create, attach and dress in order, as `kind:handle`. */
  readonly log: string[] = [];
  constructor(private readonly clock: Clock, private readonly costs: Costs) {}
  create(init: { setupId: number }): number { this.clock.t += this.costs.build; const h = this.next++; this.live.set(h, init.setupId); this.log.push(`create:${h}`); return h; }
  setPose(h: number): boolean { if (!this.live.has(h)) return false; this.posed.add(h); return true; }
  attach(holder: number, item: number): boolean {
    if (!this.live.has(holder) || !this.live.has(item)) return false;
    this.attached.set(item, holder); this.log.push(`attach:${item}`);
    return true;
  }
  detach(item: number): boolean { return this.attached.delete(item); }
  hide(h: number): boolean { this.posed.delete(h); return this.live.has(h); }
  remove(h: number): boolean {
    for (const [it, holder] of [...this.attached]) if (holder === h) { this.attached.delete(it); this.live.delete(it); }
    this.attached.delete(h); this.posed.delete(h);
    return this.live.delete(h);
  }
  isFiled(h: number): boolean { return this.posed.has(h); }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setTranslucency(): boolean { return true; }
  setLuminosity(): boolean { return true; }
  setDiffuse(): boolean { return true; }
}

class Dresser implements Acgl2ObjectDresser {
  readonly calls: number[] = [];
  /** Dresses that came back whole. */
  readonly whole = new Set<number>();
  /** Streamed reads each object still has to make before it is whole: a dress with any left misses one (and counts a dat miss). */
  readonly reads = new Map<number, number>();
  /** Reads of each new object (`reads` is filled from it on the first dress). */
  readsEach = 0;
  /** Reads that are resident now: `arrive` lets every object's next read through. */
  private arrived = new Map<number, number>();
  constructor(private readonly clock: Clock, private readonly costs: Costs, private readonly layer: Layer) {}
  private need(h: number): number { return this.reads.get(h) ?? this.readsEach; }
  arrive(): void { for (const h of this.layer.live.keys()) if (this.need(h) > 0) this.arrived.set(h, (this.arrived.get(h) ?? 0) + 1); }
  set(h: number): boolean {
    this.calls.push(h); this.layer.log.push(`dress:${h}`);
    let left = this.need(h);
    if ((this.arrived.get(h) ?? 0) > 0) { left--; this.arrived.set(h, 0); this.reads.set(h, left); }
    if (left > 0) { noteDatMiss(); this.clock.t += 0.2; return true; }
    this.clock.t += this.costs.dress; this.whole.add(h);
    return true;
  }
  complete(h: number): boolean { return this.whole.has(h); }
}

const live: Acgl2ObjectFeed[] = [];
afterEach(() => { for (const f of live.splice(0)) f.dispose(); });

interface Rig {
  clock: Clock; layer: Layer; dresser: Dresser; feed: Acgl2ObjectFeed; world: Map<number, Fed>;
  /** The fake costs, read at every create and dress: a test may change them. */
  costs: Costs;
  selected: number; attacker: number; errors: string[];
  /** One frame; the answer is the fake ms its builds and dresses took. */
  frame(): number;
  run(n: number): void;
  drawn(): number;
  whole(): number;
}

function rig(objs: Fed[] = [], opts: { budget?: number | null; costs?: Partial<Costs>; player?: Fed; /** The clock moves this far (ms) at every read, as a real one does. */ tick?: number; make?: (sources: ObjectFeedSources, onError: (w: string, e: unknown) => void) => Acgl2ObjectFeed } = {}): Rig {
  const clock = new Clock();
  const costs: Costs = { build: 2.5, dress: 9, ...opts.costs };
  const layer = new Layer(clock, costs);
  const dresser = new Dresser(clock, costs, layer);
  const world = new Map<number, Fed>(objs.map((o) => [o.guid, o]));
  const me = opts.player;
  const player: FeedPlayer | null = me ? { guid: me.guid, obj: me, frames: null, record: me.record, heldItem: (g) => world.get(g) } : null;
  let frameNo = 0;
  const r: Rig = {
    clock, costs, layer, dresser, world, selected: 0, attacker: 0, errors: [], feed: null as unknown as Acgl2ObjectFeed,
    frame() { const t0 = clock.t; r.feed.update(++frameNo, KNOBS); const spent = clock.t - t0; clock.t += FRAME_MS; return spent; },
    run(n) { for (let i = 0; i < n; i++) r.frame(); },
    drawn() { return [...r.world.values()].filter((o) => !o.wielderId && r.feed.isDrawn(o.guid)).length; },
    whole() { return dresser.whole.size; },
  };
  const budget = opts.budget === undefined ? BUDGET : opts.budget;
  const sources: ObjectFeedSources = {
    objects: () => world,
    frames: () => null,
    appearanceOf: () => ({ paletteColors: [1, 2, 3] }),
    now: () => (clock.t += opts.tick ?? 0),
    ...(budget === null ? {} : { workBudgetMs: () => budget }),
    ...(player ? { player: () => player } : {}),
    selectedGuid: () => r.selected,
    attackerGuid: () => r.attacker,
  };
  const onError = (where: string, err: unknown): void => { r.errors.push(`${where}: ${err instanceof Error ? err.message : String(err)}`); };
  r.feed = opts.make ? opts.make(sources, onError) : new Acgl2ObjectFeed(sources, onError);
  live.push(r.feed);
  r.feed.attach(layer, dresser);
  return r;
}

/** The local player at the origin, not recoloured: distances are measured from it. */
const meAtOrigin = (): Fed => creature(0x50000001, 0, { objectDescFlags: ObjectDescriptionFlag.Player, subPalettes: [] });

/** Thirty recoloured creatures, 6 to 20 m out, nearest last in the walk so map order is not the answer. */
const crowd = (n = 30, base = 0x80001000): Fed[] => Array.from({ length: n }, (_, i) => creature(base + i, 6 + (14 * (n - 1 - i)) / Math.max(1, n - 1)));

// ---------------------------------------------------------------------------------------------------------------- tests

describe('the held-copy fixture', () => {
  it('refuses a copy name whose location is not a number: such a copy would never attach', () => {
    const c = creature(0x80000001, 8);
    const node = new TestNode();
    node.name = 'wielded_8000a001';
    node.userData.wieldedGuid = 0x8000a001;
    expect(() => hangCopy(c.mesh.getObjectByName('part_1')!, node)).toThrow(/wielded_/);
  });
});

describe('the frame\'s budget', () => {
  it('thirty arriving together: no frame starts work past the budget plus one item; every body is drawn well before the last dress', () => {
    const r = rig(crowd());
    const spent: number[] = [];
    let allDrawn = -1, allWhole = -1;
    for (let f = 0; f < 80 && allWhole < 0; f++) {
      spent.push(r.frame());
      if (allDrawn < 0 && r.drawn() === 30) allDrawn = f;
      if (r.whole() === 30) allWhole = f;
    }
    expect(Math.max(...spent)).toBeLessThan(BUDGET + 9);
    expect(allDrawn).toBeGreaterThan(0); // not all in one frame
    expect(allDrawn).toBeLessThanOrEqual(10); // 30 builds of 2.5 ms, three started a frame
    expect(allWhole).toBeGreaterThan(allDrawn);
    expect(allWhole).toBeLessThanOrEqual(41); // one 9 ms dress a frame after the bodies
    expect(r.errors).toEqual([]);
  });

  it('an item larger than the budget still goes through: exactly one a frame, until all are done', () => {
    const r = rig(crowd(5), { costs: { build: 50, dress: 50 } });
    for (let f = 0; f < 10; f++) {
      const before = r.layer.log.length;
      expect(r.frame()).toBe(50);
      expect(r.layer.log.length - before).toBe(1);
    }
    expect(r.drawn()).toBe(5);
    expect(r.whole()).toBe(5);
    expect(r.frame()).toBe(0);
  });

  it('cheap work is not capped by count: many cheap dresses go in one frame', () => {
    const r = rig(crowd(30), { costs: { build: 0.05, dress: 0.1 } });
    r.run(1);
    expect(r.drawn()).toBe(30);
    expect(r.whole()).toBe(30);
  });

  it('a body that waits says so: not drawn, no handle, counted as waiting', () => {
    const objs = crowd(10);
    const r = rig(objs, { costs: { build: 50 } });
    r.feed.traceWhy(true);
    r.run(1);
    const waiting = objs.filter((o) => r.feed.handleOf(o.guid) < 0);
    expect(waiting.length).toBe(9);
    for (const o of waiting) { expect(r.feed.isDrawn(o.guid)).toBe(false); expect(r.feed.whyOf(o.guid)).toBe(FeedWhy.Waiting); }
    expect(r.feed.counts.declined[FeedWhy.Waiting]).toBe(9);
  });
});

/** A real clock moves between two reads; the ordering must not hang on by how much. */
const TICK = 0.001;

describe('order', () => {
  const builtOrder = (r: Rig, guids: number[]): number[] => {
    const at = guids.map((g) => ({ g, h: r.feed.handleOf(g) })).filter((x) => x.h > 0).sort((a, b) => a.h - b.h);
    return at.map((x) => x.g);
  };

  it('the local player, then the selected object and the attacker, then nearest first', () => {
    const me = creature(0x50000001, 0, { objectDescFlags: ObjectDescriptionFlag.Player });
    const far = creature(0x80000001, 40), mid = creature(0x80000002, 20), near = creature(0x80000003, 5), sel = creature(0x80000004, 60), atk = creature(0x80000005, 70);
    const r = rig([far, mid, near, sel, atk], { costs: { build: 50, dress: 0 }, player: me, tick: TICK });
    r.selected = sel.guid; r.attacker = atk.guid;
    r.run(6);
    expect(builtOrder(r, [me.guid, far.guid, mid.guid, near.guid, sel.guid, atk.guid])).toEqual([me.guid, sel.guid, atk.guid, near.guid, mid.guid, far.guid]);
  });

  it('dresses follow the same order, after the bodies', () => {
    const objs = crowd(4);
    const r = rig(objs, { costs: { build: 0.1, dress: 50 }, player: meAtOrigin(), tick: TICK });
    r.selected = objs[0]!.guid; // the farthest
    const dressed: number[] = [];
    for (let f = 0; f < 4; f++) { r.run(1); expect(r.drawn()).toBe(4); dressed.push(r.dresser.calls[f]!); }
    const want = [objs[0]!, objs[3]!, objs[2]!, objs[1]!].map((o) => r.feed.handleOf(o.guid));
    expect(dressed).toEqual(want);
  });

  it('a far character is not starved while nearer ones keep arriving', () => {
    const far = creature(0x80000001, 90);
    const r = rig([far], { costs: { build: 10, dress: 0 }, player: meAtOrigin(), tick: TICK });
    r.world.set(0x80000002, creature(0x80000002, 5)); // two bodies: the far one is not "alone"
    let next = 0x80000010, at = -1;
    const t0 = r.clock.t;
    for (let f = 0; f < 120 && at < 0; f++) {
      r.run(1);
      if (r.feed.isDrawn(far.guid)) at = f;
      r.world.set(next, creature(next, 5)); next++;
    }
    expect(at).toBeGreaterThan(5); // nearer ones did go first
    expect(r.clock.t - t0).toBeLessThan(FEED_WORK_STARVE_MS + 4 * (FRAME_MS + 10));
  });

  it('a dress is not starved while bodies keep using the budget up', () => {
    const a = creature(0x80000001, 90), b = creature(0x80000002, 91);
    const r = rig([a, b], { costs: { build: 10, dress: 3 }, player: meAtOrigin(), tick: TICK });
    let next = 0x80000010, at = -1;
    const t0 = r.clock.t;
    for (let f = 0; f < 120 && at < 0; f++) {
      r.run(1);
      const h = r.feed.handleOf(a.guid);
      if (h > 0 && r.dresser.whole.has(h)) at = f;
      r.world.set(next, creature(next, 5)); r.world.set(next + 1, creature(next + 1, 5)); next += 2;
    }
    expect(at).toBeGreaterThanOrEqual(0);
    expect(r.clock.t - t0).toBeLessThan(FEED_WORK_DRESS_STARVE_MS + 8 * (FRAME_MS + 13)); // nearer ones keep arriving: it goes once its own wait is long
  });
});

describe('held items', () => {
  it('a held item is never built or attached before its holder, and every holder gets it', () => {
    const holders = crowd(8);
    const items = holders.map((h, i) => wield(h, 0x80002000 + i));
    const r = rig([...holders, ...items], { costs: { build: 4, dress: 4 } });
    for (let f = 0; f < 60; f++) {
      r.run(1);
      for (const [item, holder] of r.layer.attached) {
        expect(r.layer.posed.has(holder), `holder of ${item}`).toBe(true);
        expect(r.layer.log.indexOf(`create:${holder}`)).toBeLessThan(r.layer.log.indexOf(`create:${item}`));
      }
      for (const [h, setup] of r.layer.live) if (setup === 0x02000009) expect(r.layer.attached.has(h), 'an item alone').toBe(true);
    }
    expect(r.layer.attached.size).toBe(8);
    expect(r.whole()).toBe(16);
    expect(r.feed.counts.copies).toBe(8);
    expect(r.feed.counts.copiesRefused).toBe(0);
    expect(r.errors).toEqual([]);
  });
});

describe('a plain held item', () => {
  it('appears with its holder\'s body, ahead of the holder\'s dress', () => {
    const holders = crowd(8);
    const items = holders.map((h, i) => { const item = wield(h, 0x80002000 + i); (item as { subPalettes: unknown }).subPalettes = []; return item; });
    const r = rig([...holders, ...items], { costs: { build: 1, dress: 50 } });
    r.run(1);
    expect(r.drawn()).toBeGreaterThan(1);
    expect(r.layer.attached.size).toBe(r.drawn());
    expect(r.whole()).toBeLessThan(r.drawn());
  });
});

describe('one character on its own is not split', () => {
  const lone = (): Fed[] => { const c = creature(0x80000001, 8); return [c, wield(c, 0x80002001), wield(c, 0x80002002)]; };

  it('built, dressed and given its held items on the same frame, as without a budget', () => {
    const costs = { build: 6, dress: 20 };
    const on = rig(lone(), { costs }), off = rig(lone(), { costs, budget: null });
    on.run(1); off.run(1);
    expect(on.drawn()).toBe(1);
    expect(on.layer.attached.size).toBe(2);
    expect(on.whole()).toBe(3);
    expect([...on.layer.log].sort()).toEqual([...off.layer.log].sort());
  });

  it('also while another character still waits for its dress', () => {
    const slow = creature(0x80000009, 30);
    const r = rig([slow], { costs: { build: 6, dress: 20 } });
    r.dresser.readsEach = 1;
    r.run(40); // slow is partly dressed and due again on its backoff
    r.dresser.readsEach = 0;
    const objs = lone();
    for (const o of objs) r.world.set(o.guid, o);
    const before = r.layer.attached.size;
    r.run(1);
    expect(r.feed.isDrawn(objs[0]!.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(before + 2);
    expect(r.dresser.whole.has(r.feed.handleOf(objs[0]!.guid))).toBe(true);
  });
});

describe('while queued', () => {
  it('an object removed before it was built is never built', () => {
    const objs = crowd(6);
    const r = rig(objs, { costs: { build: 50 } });
    r.run(1);
    const gone = objs.filter((o) => r.feed.handleOf(o.guid) < 0).slice(0, 2);
    for (const o of gone) r.world.delete(o.guid);
    r.run(30);
    expect(r.layer.live.size).toBe(4);
    for (const o of gone) expect(r.feed.handleOf(o.guid)).toBe(-1);
    expect(r.feed.counts.tracked).toBe(4);
    expect(r.errors).toEqual([]);
  });

  for (const [name, reset] of [['release (the feed switched off: a relog)', (r: Rig) => r.feed.release()], ['detach and attach (a lost layer)', (r: Rig) => { r.feed.detach(); r.layer.live.clear(); r.layer.posed.clear(); r.feed.attach(r.layer, r.dresser); }]] as const) {
    it(`${name} drops the queue: the old objects are not built, the new world is`, () => {
      const r = rig(crowd(6), { costs: { build: 50 } });
      r.run(2);
      reset(r);
      r.world.clear();
      const fresh = crowd(3, 0x80003000);
      for (const o of fresh) r.world.set(o.guid, o);
      r.run(10);
      expect(r.layer.live.size).toBe(3);
      expect(r.feed.counts.tracked).toBe(3);
      expect(r.drawn()).toBe(3);
      expect(r.errors).toEqual([]);
    });
  }

  it('a new look on a drawn character is rebuilt at once, held item and all, however busy the frame: nothing blinks out', () => {
    const me = creature(0x80000001, 30); // farther than the newcomers: queued with them it would wait
    const item = wield(me, 0x80002001);
    const r = rig([me, item], { player: meAtOrigin() });
    r.run(2);
    for (const o of crowd(6)) r.world.set(o.guid, o);
    r.world.set(me.guid, { ...me, textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: 2 }] } as Fed);
    r.run(1);
    expect(r.feed.isDrawn(me.guid)).toBe(true);
    expect([...r.layer.attached.values()]).toEqual([r.feed.handleOf(me.guid)]);
  });
});

describe('a dress that waits for a streamed texture', () => {
  /** Frames until every dress is whole, with files arriving every third frame. */
  const framesToWhole = (r: Rig, n: number): number => {
    for (let f = 0; f < 600; f++) {
      r.run(1);
      if (r.whole() === n) return f;
      if (f % 3 === 2) { r.dresser.arrive(); r.feed.filesArrived(); }
    }
    return Infinity;
  };

  it('is tried again when files arrive: two reads in a row take two arrivals, not two backoffs', () => {
    const r = rig(crowd(6), { costs: { build: 0.1, dress: 1 } });
    r.dresser.readsEach = 2;
    expect(framesToWhole(r, 6)).toBeLessThanOrEqual(8);
    expect(r.errors).toEqual([]);
  });

  it('without the budget it waits for the backoff, as before', () => {
    const r = rig(crowd(3), { budget: null });
    r.dresser.readsEach = 2;
    expect(framesToWhole(r, 3)).toBeGreaterThanOrEqual(2 * OBJECT_REFUSED_RETRY_FRAMES);
  });

  it('an arrival retry does not lengthen the backoff, and an arrival with nothing missing retries nothing', () => {
    const r = rig(crowd(2), { costs: { build: 0.1, dress: 1 } });
    r.dresser.readsEach = 1;
    r.run(1);
    const first = r.dresser.calls.length;
    for (let i = 0; i < 6; i++) { r.feed.filesArrived(); r.run(1); } // signals for other files: each asks once, still missing
    expect(r.dresser.calls.length).toBeLessThanOrEqual(first + 12);
    r.run(OBJECT_REFUSED_RETRY_FRAMES); // the first backoff is still the short one
    expect(r.dresser.calls.length).toBeGreaterThan(first + 12);
    r.dresser.arrive(); r.feed.filesArrived(); r.run(1);
    expect(r.whole()).toBe(2);
    const done = r.dresser.calls.length;
    for (let i = 0; i < 5; i++) { r.feed.filesArrived(); r.run(1); }
    expect(r.dresser.calls.length).toBe(done);
  });

  it('a held copy is tried again on arrival too', () => {
    const c = creature(0x80000001, 8);
    const item = wield(c, 0x80002001);
    const r = rig([c, item]);
    r.dresser.readsEach = 2;
    expect(framesToWhole(r, 2)).toBeLessThanOrEqual(8);
    expect(r.layer.attached.size).toBe(1);
  });
});

describe('under a crowd', () => {
  /** Run one frame and say whether `holder` has a held item attached after it. */
  const holding = (r: Rig, holder: Fed): boolean => { r.run(1); return [...r.layer.attached.values()].includes(r.feed.handleOf(holder.guid)); };

  it('a recoloured weapon swapped during an arrival is in the hand on every frame', () => {
    const c = creature(0x80000001, 30);
    const sword = wield(c, 0x80002001);
    const r = rig([c, sword], { player: meAtOrigin() });
    r.run(3);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    expect(holding(r, c)).toBe(true);
    unwield(sword);
    r.world.delete(sword.guid);
    const axe = wield(c, 0x80002002);
    r.world.set(axe.guid, axe);
    const missing: number[] = [];
    for (let f = 0; f < 60; f++) if (!holding(r, c)) missing.push(f);
    expect(missing).toEqual([]);
  });

  it('holders that arrived Hidden have shown nothing yet: their recoloured items are still spread when they unhide', () => {
    const holders = crowd(8).map((h) => { (h as { physicsState: number }).physicsState = PhysicsState.Hidden; return h; });
    const items = holders.map((h, i) => wield(h, 0x80002000 + i));
    const r = rig([...holders, ...items], { costs: { build: 0.1, dress: 50 }, player: meAtOrigin() });
    r.run(20);
    expect(r.layer.attached.size).toBe(0);
    for (const h of holders) (h as { physicsState: number }).physicsState = 0;
    r.run(1);
    expect(r.layer.attached.size).toBe(1);
    r.run(20);
    expect(r.layer.attached.size).toBe(8);
  });

  const relook = (r: Rig, o: Fed, texture = 2): void => { r.world.set(o.guid, { ...(r.world.get(o.guid) ?? o), textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: texture }] } as Fed); };

  it('a partly dressed character that changes look under a crowd is dressed on the rebuild frame: it does not lose its colours', () => {
    const c = creature(0x80000001, 30);
    const r = rig([c], { player: meAtOrigin() });
    r.dresser.readsEach = 1; // never arrives: partly dressed for good
    r.run(1);
    r.dresser.readsEach = 0;
    r.dresser.reads.set(r.feed.handleOf(c.guid), 1);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.run(1);
    const before = r.feed.handleOf(c.guid);
    relook(r, c);
    r.run(1);
    const h = r.feed.handleOf(c.guid);
    expect(h).not.toBe(before);
    expect(r.dresser.calls).toContain(h);
    expect(r.dresser.whole.has(h)).toBe(true);
  });

  it('a character never dressed that changes look stays in the queue', () => {
    const r = rig(crowd(30), { player: meAtOrigin() });
    r.run(12);
    const waiting = [...r.world.values()].filter((o) => r.feed.handleOf(o.guid) > 0 && !r.dresser.calls.includes(r.feed.handleOf(o.guid)))
      .sort((a, b) => b.record.pos[0] - a.record.pos[0])[0]!; // the farthest: every nearer one is dressed before it
    relook(r, waiting);
    r.run(1);
    expect(r.dresser.calls).not.toContain(r.feed.handleOf(waiting.guid));
  });

  it('a holder still waiting for another item keeps a swapped weapon in hand on every frame', () => {
    const c = creature(0x80000001, 30);
    const sword = wield(c, 0x80002001);
    wield(c, 0x80002005); // its object is not there yet: the holder never holds everything
    const r = rig([c, sword], { player: meAtOrigin() });
    r.run(3);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.run(1);
    unwield(sword);
    r.world.delete(sword.guid);
    const axe = wield(c, 0x80002002);
    r.world.set(axe.guid, axe);
    const missing: number[] = [];
    for (let f = 0; f < 60; f++) { r.run(1); if (![...r.layer.attached.values()].includes(r.feed.handleOf(c.guid))) missing.push(f); }
    expect(missing).toEqual([]);
  });

  it('a weapon unwielded on one frame and replaced two frames later is in the hand the frame it arrives', () => {
    const c = creature(0x80000001, 30);
    const sword = wield(c, 0x80002001);
    wield(c, 0x80002005);
    const r = rig([c, sword], { player: meAtOrigin() });
    r.run(3);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.run(1);
    unwield(sword);
    r.world.delete(sword.guid);
    r.run(2);
    const axe = wield(c, 0x80002002);
    r.world.set(axe.guid, axe);
    r.run(1);
    expect([...r.layer.attached.values()]).toContain(r.feed.handleOf(c.guid));
  });

  it('a holder that has shown nothing gets recoloured items that arrive later in their turn', () => {
    const holders = crowd(8);
    const r = rig(holders, { costs: { build: 0.1, dress: 50 }, player: meAtOrigin() });
    r.run(20);
    for (const item of holders.map((h, i) => wield(h, 0x80002000 + i))) r.world.set(item.guid, item);
    r.run(1);
    expect(r.layer.attached.size).toBe(1);
  });

  it('an own character already built is dressed again before any stranger\'s body', () => {
    const me = creature(0x50000001, 0, { objectDescFlags: ObjectDescriptionFlag.Player });
    const r = rig([], { player: me });
    r.dresser.readsEach = 1;
    r.run(1);
    const h = r.feed.handleOf(me.guid);
    expect(r.dresser.whole.has(h)).toBe(false);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.dresser.arrive();
    r.feed.filesArrived();
    const from = r.layer.log.length;
    r.run(1);
    expect(r.layer.log[from]).toBe(`dress:${h}`);
    expect(r.dresser.whole.has(h)).toBe(true);
  });

  for (const [name, budget] of [['with the budget', BUDGET], ['as without one', null]] as const) {
    it(`thirty characters changing look on one frame, ${name}: DRESSES_PER_FRAME of them are dressed on it`, () => {
      // With the budget the local player is among them: it is dressed on the frame whatever the cap says.
      const me = budget === null ? undefined : creature(0x50000001, 0, { objectDescFlags: ObjectDescriptionFlag.Player });
      const objs = crowd(30);
      const r = rig(objs, { budget, ...(me ? { player: me } : {}) });
      const all = me ? [...objs, me] : objs;
      r.run(80);
      expect(r.whole()).toBe(all.length);
      for (const o of objs) relook(r, o);
      if (me) (me as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 1, newTexture: 2 }];
      const before = r.dresser.calls.length;
      r.run(1);
      expect(r.dresser.calls.length - before).toBe(DRESSES_PER_FRAME + (me ? 1 : 0));
      if (me) expect(r.dresser.whole.has(r.feed.handleOf(me.guid))).toBe(true);
      r.run(80);
      expect(all.every((o) => r.dresser.whole.has(r.feed.handleOf(o.guid)))).toBe(true);
    });
  }

  /** Thirty creatures out of the crowd, each with a recoloured weapon in hand, all shown. */
  function armed(budget: number | null): { r: Rig; holders: Fed[]; items: Fed[] } {
    const holders = crowd(30);
    const items = holders.map((h, i) => wield(h, 0x80002000 + i));
    const r = rig([...holders, ...items], { budget, player: meAtOrigin() });
    r.run(120);
    expect(r.layer.attached.size).toBe(30);
    return { r, holders, items };
  }
  /** One frame's dresses. */
  const dressesOfAFrame = (r: Rig): number => { const before = r.dresser.calls.length; r.run(1); return r.dresser.calls.length - before; };

  for (const [name, budget] of [['with the budget', BUDGET], ['as without one', null]] as const) {
    it(`thirty holders swapping their weapon on one frame, ${name}: DRESSES_PER_FRAME are dressed on it`, () => {
      const { r, holders, items } = armed(budget);
      items.forEach((sword, i) => {
        unwield(sword);
        r.world.delete(sword.guid);
        const axe = wield(holders[i]!, 0x80003000 + i);
        r.world.set(axe.guid, axe);
      });
      expect(dressesOfAFrame(r)).toBe(DRESSES_PER_FRAME);
      for (let f = 0; f < 9; f++) expect(dressesOfAFrame(r)).toBeLessThanOrEqual(DRESSES_PER_FRAME);
      expect(r.layer.attached.size).toBe(30);
    });

    it(`thirty shown holders unhiding on one frame, ${name}: DRESSES_PER_FRAME are dressed on it`, () => {
      const { r, holders } = armed(budget);
      for (const h of holders) (h as { physicsState: number }).physicsState = PhysicsState.Hidden;
      r.run(2);
      expect(r.layer.attached.size).toBe(0);
      for (const h of holders) (h as { physicsState: number }).physicsState = 0;
      expect(dressesOfAFrame(r)).toBe(DRESSES_PER_FRAME);
      for (let f = 0; f < 9; f++) expect(dressesOfAFrame(r)).toBeLessThanOrEqual(DRESSES_PER_FRAME);
      expect(r.layer.attached.size).toBe(30);
    });

    it(`thirty held items recoloured on one frame, ${name}: they come back DRESSES_PER_FRAME a frame`, () => {
      const { r, items } = armed(budget);
      for (const item of items) relook(r, item);
      expect(dressesOfAFrame(r)).toBe(DRESSES_PER_FRAME);
      for (let f = 0; f < 9; f++) expect(dressesOfAFrame(r)).toBeLessThanOrEqual(DRESSES_PER_FRAME);
      expect(r.layer.attached.size).toBe(30);
    });
  }

  it('three armed characters given a new look under a crowd have their weapons back within two frames, not after the crowd', () => {
    const holders = [creature(0x80000001, 30), creature(0x80000002, 31), creature(0x80000003, 32)];
    const swords = holders.map((h, i) => wield(h, 0x80002001 + i));
    const r = rig([...holders, ...swords], { player: meAtOrigin() });
    r.run(20);
    expect(r.layer.attached.size).toBe(3);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.run(1);
    for (const h of holders) relook(r, h);
    const framesWithout = holders.map(() => 0);
    for (let f = 0; f < 120; f++) {
      r.run(1);
      const held = new Set(r.layer.attached.values());
      holders.forEach((h, i) => { if (!held.has(r.feed.handleOf(h.guid))) framesWithout[i]!++; });
    }
    expect(Math.max(...framesWithout)).toBeLessThanOrEqual(2);
  });

  it('a shown holder that hides and unhides under a crowd has its weapon in hand on the frame it unhides', () => {
    const c = creature(0x80000001, 30);
    const sword = wield(c, 0x80002001);
    const r = rig([c, sword], { player: meAtOrigin() });
    r.run(3);
    for (const o of crowd(30)) r.world.set(o.guid, o);
    r.run(1);
    (c as { physicsState: number }).physicsState = PhysicsState.Hidden;
    r.run(2);
    const inHand = (): boolean => [...r.layer.attached.values()].includes(r.feed.handleOf(c.guid));
    expect(inHand()).toBe(false);
    (c as { physicsState: number }).physicsState = 0;
    r.run(1);
    expect(inHand()).toBe(true);
  });

  it('a crowd that arrives over several frames, farthest first, is dressed nearest first: the last and nearest does not wait for all the others', () => {
    const r = rig([], { player: meAtOrigin() });
    r.run(1);
    const all = Array.from({ length: 60 }, (_, i) => creature(0x80001000 + i, 6 + (59 - i) / 2)); // 35 m first, 6 m last
    // Two a frame, faster than they can be dressed, for longer than a body's wait.
    for (let f = 0; f < 30; f++) { for (const o of all.slice(2 * f, 2 * f + 2)) r.world.set(o.guid, o); r.run(1); }
    const nearest = all[59]!;
    const dressed = (o: Fed): boolean => r.dresser.whole.has(r.feed.handleOf(o.guid));
    const t0 = r.clock.t;
    let frames = 0;
    while (!dressed(nearest) && frames < 100) { r.run(1); frames++; }
    expect(frames).toBeLessThanOrEqual(2);
    expect(r.clock.t - t0).toBeLessThan(150);
    r.run(150);
    expect(all.every(dressed)).toBe(true);
  });

  it('a far character is still dressed while a near one arrives every frame', () => {
    const r = rig([], { player: meAtOrigin() });
    r.run(1);
    const far = creature(0x80000001, 60);
    r.world.set(far.guid, far);
    r.world.set(0x80007fff, creature(0x80007fff, 6)); // not alone
    const t0 = r.clock.t;
    let f = 0;
    for (; f < 300 && !r.dresser.whole.has(r.feed.handleOf(far.guid)); f++) {
      r.world.set(0x80007000 + f, creature(0x80007000 + f, 6));
      r.run(1);
    }
    expect(r.dresser.whole.has(r.feed.handleOf(far.guid))).toBe(true);
    expect(r.clock.t - t0).toBeGreaterThan(FEED_WORK_STARVE_MS); // nearer ones went first
    expect(r.clock.t - t0).toBeLessThan(FEED_WORK_DRESS_STARVE_MS + 300);
  });

  it('a near object that appears every frame does not hold a waiting stranger back for good', () => {
    const r = rig([], { costs: { build: 7, dress: 0 }, player: meAtOrigin() });
    r.run(1);
    const far = [creature(0x80000001, 60), creature(0x80000002, 61)];
    for (const o of far) r.world.set(o.guid, o);
    const t0 = r.clock.t;
    for (let f = 0; f < 100 && !far.every((o) => r.feed.isDrawn(o.guid)); f++) {
      r.world.set(0x80007000 + f, creature(0x80007000 + f, 5, { itemType: ItemType.Misc, subPalettes: [] }));
      r.run(1);
    }
    expect(far.every((o) => r.feed.isDrawn(o.guid))).toBe(true);
    expect(r.clock.t - t0).toBeLessThan(FEED_WORK_STARVE_MS + 5 * (FRAME_MS + 7));
  });

  it('characters released one a frame with two recoloured items each stay inside the budget', () => {
    const r = rig([], { costs: { build: 6, dress: 19.8 }, player: meAtOrigin() });
    r.run(1);
    const spent: number[] = [];
    const all: Fed[] = [];
    for (let f = 0; f < 30; f++) {
      const c = creature(0x80008000 + f, 6 + (f % 14));
      const items = [wield(c, 0x80009000 + 2 * f), wield(c, 0x80009001 + 2 * f)];
      all.push(c, ...items);
      for (const o of [c, ...items]) r.world.set(o.guid, o);
      spent.push(r.frame());
    }
    expect(Math.max(...spent.slice(1))).toBeLessThanOrEqual(FEED_WORK_BUDGET_MS + 6 + 19.8 + 1e-9);
    r.run(200);
    expect(r.whole()).toBe(all.length);
    expect(r.layer.attached.size).toBe(60);
  });

  it('a character that arrives once the stream has stopped is alone again', () => {
    const r = rig([], { costs: { build: 6, dress: 20 }, player: meAtOrigin() });
    r.run(1);
    r.world.set(0x80000001, creature(0x80000001, 8));
    r.run(3);
    const c = creature(0x80000002, 9);
    r.world.set(c.guid, c);
    r.run(1);
    expect(r.dresser.whole.has(r.feed.handleOf(c.guid))).toBe(true);
  });

  it('two look changes on one frame, while other dresses wait, leave both characters dressed', () => {
    const a = creature(0x80000001, 5), b = creature(0x80000002, 6);
    const r = rig([a, b], { player: meAtOrigin() });
    r.run(8);
    expect(r.whole()).toBe(2);
    for (const o of crowd(10)) r.world.set(o.guid, o);
    r.run(1);
    for (const o of [a, b]) r.world.set(o.guid, { ...o, textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: 2 }] } as Fed);
    r.run(1);
    for (const o of [a, b]) {
      expect(r.feed.isDrawn(o.guid)).toBe(true);
      expect(r.dresser.whole.has(r.feed.handleOf(o.guid)), `dressed ${o.guid.toString(16)}`).toBe(true);
    }
  });

  it('the local player is dressed, held item and all, before any stranger\'s body', () => {
    const me = creature(0x50000001, 0, { objectDescFlags: ObjectDescriptionFlag.Player });
    const sword = wield(me, 0x80002001);
    const r = rig([...crowd(30), sword], { player: me });
    r.run(1);
    const h = r.feed.handleOf(me.guid);
    expect(r.layer.log[0]).toBe(`create:${h}`);
    expect(r.layer.log[1]).toBe(`dress:${h}`);
    expect(r.dresser.whole.has(h)).toBe(true);
    expect([...r.layer.attached.values()]).toContain(h);
  });

  it('one newcomer a frame behind a backlog of dresses waits its turn, and the frame stays within the bound', () => {
    const originals = crowd(20);
    const r = rig(originals, { costs: { build: 0.01 }, player: meAtOrigin() });
    r.run(1);
    expect(r.drawn()).toBe(20);
    r.costs.build = 2.5;
    const late: Fed[] = [];
    let worst = 0;
    for (let f = 0; f < 22; f++) {
      const o = creature(0x80004000 + f, 90);
      late.push(o);
      r.world.set(o.guid, o);
      worst = Math.max(worst, r.frame());
      const waiting = originals.filter((x) => !r.dresser.whole.has(r.feed.handleOf(x.guid))).length;
      if (waiting > 0) for (const x of late) expect(r.dresser.whole.has(r.feed.handleOf(x.guid)), `newcomer dressed with ${waiting} nearer waiting`).toBe(false);
    }
    expect(originals.every((x) => r.dresser.whole.has(r.feed.handleOf(x.guid)))).toBe(true);
    expect(worst).toBeLessThanOrEqual(FEED_WORK_BUDGET_MS + 2.5 + 9);
  });

  it('a missile is built on the frame it appears', () => {
    const r = rig(crowd(30), { player: meAtOrigin() });
    r.run(1);
    const bolt = creature(0x80005000, 40, { itemType: ItemType.Misc, subPalettes: [], physicsState: PhysicsState.Missile });
    r.world.set(bolt.guid, bolt);
    r.run(1);
    expect(r.drawn()).toBeLessThan(31);
    expect(r.feed.isDrawn(bolt.guid)).toBe(true);
  });

  it('a near object that is not a character (a door, a chest) is built ahead of nearer strangers, a far one in its turn', () => {
    const door = creature(0x80005000, 19, { itemType: ItemType.Misc, subPalettes: [], objectDescFlags: ObjectDescriptionFlag.Door });
    const tower = creature(0x80005001, 80, { itemType: ItemType.Misc, subPalettes: [] });
    const r = rig([], { player: meAtOrigin() });
    r.run(1);
    for (const o of [...crowd(30), tower, door]) r.world.set(o.guid, o);
    r.run(1);
    expect(r.feed.isDrawn(door.guid)).toBe(true);
    expect(r.feed.isDrawn(tower.guid)).toBe(false);
  });

  it('a look change on every frame does not hold the waiting bodies back', () => {
    const a = creature(0x80000001, 5);
    const r = rig([a], { costs: { build: 10 }, player: meAtOrigin() });
    r.run(3);
    const late = [creature(0x80000002, 30), creature(0x80000003, 31)];
    for (const o of late) r.world.set(o.guid, o);
    for (let f = 0; f < 5; f++) {
      r.world.set(a.guid, { ...a, textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: 2 + f }] } as Fed);
      r.run(1);
    }
    for (const o of late) expect(r.feed.isDrawn(o.guid)).toBe(true);
  });

  it('a character that appears with a nearer object is still built on its frame', () => {
    const r = rig([], { costs: { build: 6 }, player: meAtOrigin() });
    r.run(1);
    const c = creature(0x80000001, 8), rock = creature(0x80000002, 3, { itemType: ItemType.Misc, subPalettes: [] });
    r.world.set(c.guid, c);
    r.world.set(rock.guid, rock);
    r.run(1);
    expect(r.feed.isDrawn(c.guid)).toBe(true);
    expect(r.dresser.whole.has(r.feed.handleOf(c.guid))).toBe(true);
  });

  it('the worst frame of a long backlog is the budget plus one body and one dress', () => {
    const r = rig(crowd(12), { costs: { build: 5.9, dress: 19.8 }, player: meAtOrigin() });
    r.run(1);
    let worst = 0;
    for (let f = 0; f < 80; f++) {
      if (f < 40) for (const g of [0x80006000 + 2 * f, 0x80006001 + 2 * f]) r.world.set(g, creature(g, 5)); // two a frame: more than the budget starts
      worst = Math.max(worst, r.frame());
    }
    expect(worst).toBeGreaterThan(FEED_WORK_BUDGET_MS + 19.8); // a starved dress did run on top of the bodies
    expect(worst).toBeLessThanOrEqual(FEED_WORK_BUDGET_MS + 5.9 + 19.8 + 1e-9);
  });

  it('nearest first also for work that has waited past the starvation time, on a clock that moves between reads', () => {
    const objs = crowd(60); // walk order: farthest first
    const r = rig(objs, { player: meAtOrigin(), tick: TICK });
    const t0 = r.clock.t;
    for (let f = 0; f < 200 && r.whole() < 60; f++) r.run(1);
    expect(r.whole()).toBe(60);
    expect(r.clock.t - t0).toBeGreaterThan(2 * FEED_WORK_STARVE_MS);
    const at = new Map(objs.map((o) => [r.feed.handleOf(o.guid), o.record.pos[0]]));
    const dressed = r.dresser.calls.map((h) => at.get(h)!);
    expect(dressed).toEqual([...dressed].sort((a, b) => a - b));
  });

  it('a lone drawn character given two recoloured items gets both on the same frame', () => {
    const c = creature(0x80000001, 8);
    const r = rig([c], { costs: { dress: 20 }, player: meAtOrigin() });
    r.run(3);
    for (const item of [wield(c, 0x80002001), wield(c, 0x80002002)]) r.world.set(item.guid, item);
    r.run(1);
    expect(r.layer.attached.size).toBe(2);
    expect(r.whole()).toBe(3);
  });

  it('past MISS_ARRIVAL_WINDOW_FRAMES a file that never came is no longer asked for on arrivals', () => {
    const r = rig([creature(0x80000001, 8), creature(0x80000002, 9)], { costs: { build: 0.1, dress: 1 }, player: meAtOrigin() });
    r.dresser.readsEach = 1; // and nothing ever arrives
    const asked = (): number => { const n = r.dresser.calls.length; for (let i = 0; i < 20; i++) { r.feed.filesArrived(); r.run(1); } return r.dresser.calls.length - n; };
    r.run(2);
    expect(asked()).toBeGreaterThanOrEqual(20); // inside the window every signal asks
    r.run(MISS_ARRIVAL_WINDOW_FRAMES);
    expect(asked()).toBeLessThanOrEqual(2); // the backoff alone
  });
});

describe('the host\'s frame budget (setFrameBudgetMs)', () => {
  it('is honoured from the next frame, and null gives the default back', () => {
    const r = rig(crowd(), { costs: { build: 2.5, dress: 0 } });
    r.run(1);
    expect(r.layer.live.size).toBe(3);
    r.feed.setFrameBudgetMs(30);
    r.run(1);
    expect(r.layer.live.size).toBe(3 + 12);
    r.feed.setFrameBudgetMs(null);
    r.run(1);
    expect(r.layer.live.size).toBe(3 + 12 + 3);
  });

  it('0 leaves only what every frame is guaranteed, however cheap the work; null is not 0', () => {
    const r = rig(crowd(), { costs: { build: 0, dress: 0 } });
    r.feed.setFrameBudgetMs(0);
    r.run(1);
    expect(r.layer.live.size).toBe(1);
    r.run(1);
    expect(r.layer.live.size).toBe(2);
    r.feed.setFrameBudgetMs(null);
    r.run(1);
    expect(r.layer.live.size).toBe(30);
  });

  it('does not turn the budget on where it is off', () => {
    const r = rig(crowd(), { budget: 0, costs: { build: 50, dress: 50 } });
    r.feed.setFrameBudgetMs(6);
    r.run(1);
    expect(r.layer.live.size).toBe(30);
    expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME);
  });
});

describe('without the budget', () => {
  for (const [name, budget] of [['absent', null], ['0', 0]] as const) {
    it(`(${name}) every body is built on the first frame and DRESSES_PER_FRAME dresses a frame follow, whatever they cost`, () => {
      const r = rig(crowd(), { budget, costs: { build: 50, dress: 50 } });
      r.run(1);
      expect(r.drawn()).toBe(30);
      expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME);
      r.run(1);
      expect(r.dresser.calls.length).toBe(2 * DRESSES_PER_FRAME);
    });
  }
});

describe('the game\'s feed (createGameObjectFeed) and ?buildbudget=', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

  /** Frame one of thirty creatures through the game's own constructor, on a DreamWeave page with `search`. */
  async function firstFrame(search: string): Promise<number> {
    vi.resetModules();
    vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave');
    vi.stubGlobal('location', { search });
    const { createGameObjectFeed } = await import('../packages/renderer/src/dreamweave/acgl2/gameObjectFeed.ts');
    const host = { frustum: () => null, shadow: {}, objects: () => null } as unknown as Parameters<typeof createGameObjectFeed>[1];
    const r = rig(crowd(), { costs: { build: 1, dress: 1 }, make: (sources, onError) => createGameObjectFeed(sources, host, onError) });
    r.run(1);
    expect(r.errors).toEqual([]);
    return r.layer.live.size;
  }

  it('is on by default: a first frame builds only what the budget starts', async () => {
    expect(await firstFrame('?offcamerapose=0')).toBe(6); // 1 ms builds, 6 ms budget
  });

  it('?buildbudget=0 gives the unbudgeted feed: every body on the first frame', async () => {
    expect(await firstFrame('?offcamerapose=0&buildbudget=0')).toBe(30);
  });
});
