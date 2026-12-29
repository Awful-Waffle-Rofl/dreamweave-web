/**
 * Covered loading (dreamweave/acgl2/coverLoad.ts): the destination is fed to acgl2 while the portal tunnel covers the world.
 *
 * acgl2 hears of landblocks only from `Acgl2FeedHub.sync`, whose one per-frame caller is the world draw, and the draw is skipped under the
 * tunnel: the first frame drawn again built the whole destination at once, and the tunnel's hold read "ready" because acgl2 had been told
 * nothing. These tests drive the REAL hub, `CoverLoad`, hold gate and `Acgl2` (its real `WorldLoader`) over real dat blocks, on a fake GL and
 * a fake clock. Nothing is drawn.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import type { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { LandblockEvents } from '../packages/world-geom/src/records/landblockEvents.js';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.js';
import { Acgl2CellFeedHub, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import { CoverLoad, COVER_FRAME_WORKER_LIMIT_MS, COVER_LOAD_BUDGET_MS, COVER_LOAD_WORKER_BUDGET_MS, coverLoadBudget, playerFocus, type CoverLoadTarget } from '../packages/renderer/src/dreamweave/acgl2/coverLoad.js';
import { createWorldReadyGate, WORLD_READY_CAP_MS, WORLD_READY_CONTENT_WAIT_MS, type WorldReadySource } from '../packages/renderer/src/dreamweave/acgl2/worldReady.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { blockRecord, worldDigest } from './_harness/acgl2BlockRecord.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const id = (bx: number, by: number): number => (((bx << 24) | (by << 16) | 0xffff) >>> 0);
const square = (bx: number, by: number, r: number): number[] => {
  const out: number[] = [];
  for (let x = bx - r; x <= bx + r; x++) for (let y = by - r; y <= by + r; y++) out.push(id(x, y));
  return out;
};
/** Holtburg and Eastham: two towns, each with buildings, lamps and scenery. */
const HOLTBURG = [0xa9, 0xb4] as const;
const EASTHAM = [0xce, 0x94] as const;

/**
 * `worldDigest` of the 3x3 blocks round Holtburg and Eastham as main built them BEFORE covered loading (recorded at origin/main f8809c98b
 * with the same harness): one-shot and sliced loads share one build path now, so comparing them alone cannot show that path is unchanged.
 * A change that means to alter what a block holds records a new value.
 */
const MAIN_DIGEST = '81c305e6b656e12c9d92dbc68605e4e4b3bae38d9a79200d683b0963d3cd8f75';

/** A dat that can hold files back: a held file reads null and counts as a streaming miss until `arrive`. */
class HeldDat {
  readonly held = new Set<number>();
  readonly read = new Set<number>();
  /** Reads of a held file. */
  missed = 0;
  constructor(private readonly db: { getFileData(i: number): ArrayBuffer | null }) {}
  getFileData(i: number): ArrayBuffer | null {
    if (this.held.has(i)) { this.missed++; noteDatMiss(); return null; }
    this.read.add(i);
    return this.db.getFileData(i);
  }
  isResident(i: number): boolean { return !this.held.has(i); }
  hasFile(i: number): boolean { return this.held.has(i) || this.db.getFileData(i) !== null; }
}

function rng(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s >>> 8) % n; };
}

describe.skipIf(!HAS_DATS)('covered loading (needs DAT files)', () => {
  let region: RegionDesc;
  let portal: ReturnType<typeof openDat>;
  let cell: ReturnType<typeof openDat>;

  beforeAll(async () => {
    const { RegionDesc: Region } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    portal = openDat(DAT_PATHS.portal);
    cell = openDat(DAT_PATHS.cell);
    region = new Region(new DatReader(portal.getFileData(0x13000000)!));
  }, 300_000);

  function world(dats: { portal?: unknown; cell?: unknown } = {}): Acgl2 {
    const a = new Acgl2({ gl: createFakeGl().gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: (dats.cell ?? cell) as never, portal: (dats.portal ?? portal) as never, region });
    return a;
  }

  const records = (a: Acgl2, ids: number[]): unknown[] => ids.map((i) => blockRecord(a, i));
  const liveParts = (a: Acgl2): number => (a.world as unknown as { liveParts: number }).liveParts;
  const held = (a: Acgl2): number => a.statics!.stats.held;
  const built = (a: Acgl2): number => [...a.loader!.blocks.values()].reduce((n, b) => n + b.statics + b.buildings + b.scenery, 0);

  function assertSame(got: Acgl2, want: Acgl2, ids: number[]): void {
    const g = records(got, ids), w = records(want, ids);
    for (let k = 0; k < ids.length; k++) expect(g[k], `block ${ids[k].toString(16)}`).toEqual(w[k]);
    expect(liveParts(got), 'live part rows').toBe(liveParts(want));
    expect(held(got), 'held animated statics').toBe(held(want));
    expect(got.queuedBuilds()).toBe(0);
  }

  const oneShot = (ids: number[], dats?: { portal?: unknown; cell?: unknown }): Acgl2 => {
    const a = world(dats);
    for (const i of ids) a.loadBlock(i, true);
    return a;
  };

  // ------------------------------------------------------------------------------------------------------- the world is the same

  it('a deferred, stepped load holds the same parts, statics, glow lights and terrain as a one-shot load', () => {
    const ids = [...square(...HOLTBURG, 1), ...square(...EASTHAM, 1)];
    const want = oneShot(ids);
    const got = world();
    got.setDeferredBuilds(true);
    got.setFocus(id(...HOLTBURG));
    for (const i of ids) got.loadBlock(i, true);
    expect(built(got), 'nothing is built in loadBlock').toBe(0);
    expect(got.queuedBuilds()).toBe(ids.length);
    let steps = 0;
    while (got.stepBuild()) steps++;
    // Not vacuous: the data has hundreds of objects and lamps, and the build took about one step for each.
    expect(built(want)).toBeGreaterThan(500);
    expect(want.glow.count).toBeGreaterThan(0);
    expect(steps).toBeGreaterThan(500);
    assertSame(got, want, ids);
  }, 120_000);

  it('random loads, unloads, object ring moves, evictions and late files end in the one-shot world', () => {
    const ids = [...square(...HOLTBURG, 1), ...square(...EASTHAM, 1)];
    // Which files a load of these blocks reads, so that some of them can be held back.
    const probeP = new HeldDat(portal), probeC = new HeldDat(cell);
    oneShot(ids, { portal: probeP, cell: probeC });
    for (const seed of [1, 7, 23]) {
      const r = rng(seed);
      const hp = new HeldDat(portal), hc = new HeldDat(cell);
      for (const f of probeP.read) if (f !== 0x13000000 && r(8) === 0) hp.held.add(f);
      for (const f of probeC.read) if (r(8) === 0) hc.held.add(f);
      expect(hp.held.size + hc.held.size).toBeGreaterThan(5);
      const a = world({ portal: hp, cell: hc });
      const free = (a.world as unknown as { freeSlots: number[] }).freeSlots;
      free.splice(0, free.length - 12); // a small world, so blocks evict one another
      a.setDeferredBuilds(true);
      const want = new Map<number, boolean>(); // block -> objects shown, as a host would remember it
      for (let op = 0; op < 600; op++) {
        const i = ids[r(ids.length)];
        const k = r(20);
        if (op % 97 === 0) a.setFocus(ids[r(ids.length)]);
        if (k < 6) { const objects = r(3) !== 0; a.loadBlock(i, objects); if (objects) want.set(i, true); else if (!want.has(i)) want.set(i, false); }
        else if (k === 6) { a.unloadBlock(i); want.delete(i); }
        else if (k === 7) { a.setObjectsLoaded(i, false); if (want.has(i)) want.set(i, false); }
        else if (k === 8 && hp.held.size > 0) { hp.held.delete([...hp.held][r(hp.held.size)]); a.retryAfterArrival(); }
        else if (k === 9 && hc.held.size > 0) { hc.held.delete([...hc.held][r(hc.held.size)]); a.retryAfterArrival(true); }
        else a.stepBuild();
      }
      expect(a.loader!.evicted, `seed ${seed}: evictions happened`).toBeGreaterThan(0);
      hp.held.clear(); hc.held.clear();
      for (let round = 0; round < 40 && (a.queuedBuilds() > 0 || a.loader!.waitingBlocks > 0); round++) { while (a.stepBuild()) { /* finish */ } a.retryAfterArrival(true); }
      expect(a.loader!.waitingBlocks).toBe(0);
      // What the world holds now (evictions removed some), rebuilt in one go.
      const live = [...a.loader!.blocks.keys()];
      const ref = world();
      for (const i of live) ref.loadBlock(i, want.get(i) === true);
      expect(built(ref)).toBeGreaterThan(100);
      assertSame(a, ref, live);
    }
  }, 300_000);

  it('a lost context in the middle of a stepped build does not change the world', () => {
    const ids = square(...HOLTBURG, 1);
    const want = oneShot(ids);
    const got = world();
    got.setDeferredBuilds(true);
    got.setFocus(id(...HOLTBURG));
    for (const i of ids) got.loadBlock(i, true);
    for (let k = 0; k < 120; k++) got.stepBuild();
    expect(got.queuedBuilds()).toBeGreaterThan(0);
    got.restoreContext();
    expect(got.finishPrograms()).toBeNull();
    while (got.stepBuild()) { /* finish */ }
    assertSame(got, want, ids);
  }, 120_000);

  it('turning deferred builds off finishes a half built block, and asking for a queued block again never builds it twice', () => {
    const one = id(...HOLTBURG);
    const want = oneShot([one]);
    const got = world();
    got.setDeferredBuilds(true);
    got.loadBlock(one, true);
    got.loadBlock(one, true);
    got.setObjectsLoaded(one, true);
    expect(got.queuedBuilds()).toBe(1);
    for (let k = 0; k < 20; k++) got.stepBuild();
    got.loadBlock(one, true);
    expect(got.queuedBuilds()).toBe(1);
    got.setDeferredBuilds(false);
    assertSame(got, want, [one]);
  }, 60_000);

  it('a near block queued while a far one is being built is built next', () => {
    const [far, near] = [id(...EASTHAM), id(...HOLTBURG)];
    const got = world();
    got.setDeferredBuilds(true);
    got.setFocus(near);
    got.loadBlock(far, true);
    expect(got.stepBuild()).toBe(true);
    got.loadBlock(near, true);
    expect(got.stepBuild(1), 'the near build is not hidden behind the far one').toBe(true);
    while (got.stepBuild(1)) { /* the near block */ }
    expect(got.queuedBuilds(1)).toBe(0);
    expect(got.queuedBuilds()).toBe(1);
    // ... and the same when the focus moves to the far block's side.
    got.setFocus(far);
    expect(got.stepBuild(1)).toBe(true);
    while (got.stepBuild()) { /* finish */ }
    assertSame(got, oneShot([far, near]), [far, near]);
  }, 60_000);

  it('one-shot and stepped loads both hold what main held before covered loading', () => {
    const ids = [...square(...HOLTBURG, 1), ...square(...EASTHAM, 1)];
    expect(worldDigest(oneShot(ids), ids)).toBe(MAIN_DIGEST);
    const got = world();
    got.setDeferredBuilds(true);
    got.setFocus(id(...HOLTBURG));
    for (const i of ids) got.loadBlock(i, true);
    while (got.stepBuild()) { /* every step */ }
    expect(worldDigest(got, ids)).toBe(MAIN_DIGEST);
  }, 120_000);

  // ------------------------------------------------------------------------------------------------- files that arrive late

  /** The GfxObj / Setup files a one-shot load of `one` reads. */
  const modelFiles = (one: number): number[] => {
    const probe = new HeldDat(portal);
    oneShot([one], { portal: probe });
    return [...probe.read].filter((f) => (f >>> 24) === 0x01 || (f >>> 24) === 0x02);
  };

  it('a file that arrives while its block is still being built is picked up without the poll', () => {
    const one = id(...HOLTBURG);
    const want = oneShot([one]);
    let checked = 0;
    for (const file of modelFiles(one)) {
      const hp = new HeldDat(portal);
      hp.held.add(file);
      const a = world({ portal: hp });
      a.setDeferredBuilds(true);
      a.loadBlock(one, true);
      while (hp.missed === 0 && a.stepBuild()) { /* up to the step that misses the file */ }
      if (hp.missed === 0 || a.queuedBuilds() === 0) continue; // the build never missed it, or missed it on its last step
      hp.held.clear();
      a.retryAfterArrival(); // the arrival signal: the block is still a job, so it is in no retry list
      while (a.stepBuild()) { /* finish */ }
      expect(a.loader!.waitingBlocks, `file ${file.toString(16)}`).toBe(0);
      expect(blockRecord(a, one), `file ${file.toString(16)}`).toEqual(blockRecord(want, one));
      if (++checked === 3) break;
    }
    expect(checked).toBe(3);
  }, 120_000);

  it('a file that reads as resident and never reads queues the block again once, not for ever', () => {
    const one = id(...HOLTBURG);
    const file = modelFiles(one)[0];
    const hp = new HeldDat(portal);
    hp.held.add(file);
    hp.isResident = () => true; // a lying dat: the peek says yes, the read misses
    const a = world({ portal: hp });
    a.setDeferredBuilds(true);
    a.loadBlock(one, true);
    let steps = 0;
    while (steps < 50_000 && a.stepBuild()) steps++;
    expect(hp.missed).toBeGreaterThan(0);
    expect(steps).toBeLessThan(5_000);
    expect(a.queuedBuilds()).toBe(0);
    expect(a.loader!.waitingBlocks).toBe(1);
  }, 60_000);

  it('a block that throws when the deferred builds end does not strand the other blocks', () => {
    const [bad, good] = [id(...HOLTBURG), id(...EASTHAM)];
    const a = world();
    a.setDeferredBuilds(true);
    a.loadBlock(bad, true);
    a.loadBlock(good, true);
    const lib = a.lib! as unknown as { objectFor(objId: number, building: boolean): unknown };
    const real = lib.objectFor.bind(lib);
    let thrown = false;
    lib.objectFor = (o, b) => { if (!thrown) { thrown = true; throw new Error('bad record'); } return real(o, b); };
    expect(() => a.setDeferredBuilds(false)).toThrow('bad record');
    expect(a.queuedBuilds()).toBe(0);
    expect(blockRecord(a, good)).toEqual(blockRecord(oneShot([good]), good));
  }, 60_000);

  // ------------------------------------------------------------------------------------------------- the covered frames

  interface Rig {
    a: Acgl2; events: LandblockEvents; hub: Acgl2FeedHub; cover: CoverLoad; log: string[];
    clock: { t: number; perRead: number };
    focus: { bx: number; by: number };
    settles: number;
    /** What the next upload call costs on the fake clock, ms. */
    settleCost: number;
    /** Stands in for a world with no free block slot. */
    full: boolean;
    frame(covered?: boolean): void;
    arrive(bx: number, by: number, r: number, unload?: number[]): number[];
  }
  function rig(opts: { enabled?: boolean; a?: Acgl2; cells?: { hub: Acgl2CellFeedHub; sources: CellFrameSources } } = {}): Rig {
    const a = opts.a ?? world();
    const events = new LandblockEvents();
    const hub = new Acgl2FeedHub((where, err) => { throw new Error(`${where}: ${String(err)}`); }, events);
    const clock = { t: 0, perRead: 1 };
    const log: string[] = [];
    const focus = { bx: HOLTBURG[0] as number, by: HOLTBURG[1] as number };
    const target: CoverLoadTarget = {
      setFocus: (i) => a.setFocus(i),
      setDeferredBuilds: (on) => a.setDeferredBuilds(on),
      stepBuild: (ring) => { const ran = a.stepBuild(ring); if (ran) log.push('step'); return ran; },
      queuedBuilds: (ring) => a.queuedBuilds(ring),
      owedBlocks: (ring) => a.owedBlocks(ring),
      get freeBlockSlots() { return r.full ? 0 : a.freeBlockSlots; },
    };
    const r = { a, events, hub, log, clock, focus, settles: 0, settleCost: 0, full: false } as Rig;
    r.cover = new CoverLoad({
      hub,
      target: () => target,
      cells: () => opts.cells ?? null,
      focus: () => focus,
      settle: () => { r.settles++; clock.t += r.settleCost; a.settleUploads(); },
      clock: () => (clock.t += clock.perRead),
      onError: (where, err) => { throw new Error(`${where}: ${String(err)}`); },
    }, () => opts.enabled ?? true, '');
    hub.attach({
      loadBlock: (i, objects) => { log.push(`load ${i >>> 16}`); return a.loadBlock(i, objects); },
      setObjectsLoaded: (i, on) => a.setObjectsLoaded(i, on),
      unloadBlock: (i) => { log.push(`unload ${i >>> 16}`); a.unloadBlock(i); },
    });
    r.frame = (covered = true) => r.cover.step(covered);
    /** A teleport's streaming: the old area unloads, the new terrain loads, and the object streamer shows every block's objects. */
    r.arrive = (bx, by, radius, unload = []) => {
      focus.bx = bx; focus.by = by;
      const ids = square(bx, by, radius);
      events.pushUnloaded(unload);
      events.pushLoaded(ids);
      for (const i of ids) hub.objectsShown(i, true);
      return ids;
    };
    return r;
  }
  const run = (r: Rig, covered = true, cap = 100_000): number => {
    let n = 0;
    while (n < cap && (n === 0 || r.cover.pacing) && (r.hub.unsynced > 0 || r.hub.queuedLoads > 0 || r.hub.queuedUnloads > 0 || r.a.queuedBuilds() > 0 || n === 0)) { r.frame(covered); n++; }
    return n;
  };
  const gateOf = (r: Rig): { gate: ReturnType<typeof createWorldReadyGate>; source: WorldReadySource } => {
    const source: WorldReadySource = { readiness: () => r.a.readiness(), settle: () => { r.a.settleUploads(); }, owed: () => r.cover.owed() };
    return { gate: createWorldReadyGate(() => source), source };
  };

  it('under the cover the destination reaches acgl2 and is built over many frames, with no draw', () => {
    const r = rig();
    const ids = r.arrive(...HOLTBURG, 2);
    // Objects signals came before any sync: acgl2 has heard nothing yet, exactly as under a skipped draw.
    expect(r.a.loader!.blocks.size).toBe(0);
    const frames = run(r);
    expect(frames).toBeGreaterThan(20);
    expect(r.a.loader!.blocks.size).toBe(ids.length);
    expect(r.a.queuedBuilds()).toBe(0);
    expect(r.settles).toBe(frames);
    expect(r.a.readiness().uploadDebt).toBe(0);
    const want = world();
    want.setFocus(id(...HOLTBURG));
    for (const i of ids) want.loadBlock(i, true);
    assertSame(r.a, want, ids);
  }, 120_000);

  it('a frame runs steps until the budget is spent, and at least one even with none', () => {
    const r = rig();
    r.cover.budgetMs = 8;
    r.arrive(...HOLTBURG, 1);
    let max = 0;
    for (let k = 0; k < 6; k++) {
      const before = r.cover.readings.steps;
      r.frame();
      max = Math.max(max, r.cover.readings.steps - before);
    }
    // The clock ticks 1 ms per read, and a step reads it at least twice, so 8 ms is a handful of steps, never dozens.
    expect(max).toBeGreaterThanOrEqual(2);
    expect(max).toBeLessThanOrEqual(8);
    r.cover.budgetMs = 0;
    const before = r.cover.readings.steps;
    for (let k = 0; k < 5; k++) r.frame();
    expect(r.cover.readings.steps - before).toBe(5);
    r.cover.budgetMs = 1000;
    const big = r.cover.readings.steps;
    r.frame();
    expect(r.cover.readings.steps - big, 'a host may raise the budget').toBeGreaterThan(100);
    expect(coverLoadBudget('', true)).toBe(COVER_LOAD_BUDGET_MS);
    expect(coverLoadBudget('?coverloadms=40', true)).toBe(40);
    expect(coverLoadBudget('?coverloadms=40', false)).toBe(COVER_LOAD_BUDGET_MS);
  }, 60_000);

  it('order: the block under the player, its neighbours, then outward; unloads first only when the world is short of slots', () => {
    const near = (k: number, ring: number): boolean => Math.max(Math.abs((k >>> 8) - HOLTBURG[0]), Math.abs((k & 0xff) - HOLTBURG[1])) <= ring;
    const roomy = rig();
    const old = roomy.arrive(...EASTHAM, 1);
    run(roomy);
    roomy.log.length = 0;
    roomy.arrive(...HOLTBURG, 2, old);
    run(roomy);
    const loads = roomy.log.filter((l) => l.startsWith('load')).map((l) => Number(l.slice(5)));
    expect(loads[0]).toBe((HOLTBURG[0] << 8) | HOLTBURG[1]);
    expect(loads.slice(0, 9).every((k) => near(k, 1))).toBe(true);
    expect(loads.slice(9).some((k) => near(k, 1))).toBe(false);
    const firstUnload = roomy.log.findIndex((l) => l.startsWith('unload'));
    expect(firstUnload, 'the near blocks and their objects come before the old area').toBeGreaterThan(roomy.log.indexOf(`load ${loads[8]}`));
    expect(firstUnload).toBeLessThan(roomy.log.indexOf(`load ${loads[9]}`));

    const full = rig();
    const before = full.arrive(...EASTHAM, 1);
    run(full);
    full.full = true;
    full.log.length = 0;
    full.arrive(...HOLTBURG, 1, before);
    run(full);
    expect(full.log[0].startsWith('unload'), 'no free slot: an unload first').toBe(true);
    expect(full.a.loader!.blocks.size).toBe(9);
  }, 120_000);

  it('a second teleport while a block is half built leaves the second destination alone', () => {
    const r = rig();
    const first = r.arrive(...EASTHAM, 1);
    for (let k = 0; k < 30; k++) r.frame();
    expect(r.a.queuedBuilds(), 'a build is under way').toBeGreaterThan(0);
    const second = r.arrive(...HOLTBURG, 1, first);
    run(r);
    const want = world();
    want.setFocus(id(...HOLTBURG));
    for (const i of second) want.loadBlock(i, true);
    expect(r.a.loader!.blocks.size).toBe(second.length);
    assertSame(r.a, want, second);
  }, 120_000);

  // ------------------------------------------------------------------------------------------------------------- the hold

  it('the hold waits for the blocks the player stands in and next to, not for the rest', () => {
    const r = rig();
    const { gate } = gateOf(r);
    r.arrive(...HOLTBURG, 3);
    gate.arm(0);
    let now = 0;
    r.frame();
    gate.tick(now);
    expect(gate.hold(now), 'acgl2 has only begun').toBe(true);
    let frames = 1;
    while (r.a.owedBlocks(1) + r.hub.queuedNear(r.focus.bx, r.focus.by, 1) > 0) {
      expect(gate.hold(now), `frame ${frames}: near blocks still owed`).toBe(true);
      r.frame(); gate.tick(now); now += 1; frames++;
      expect(now).toBeLessThan(WORLD_READY_CONTENT_WAIT_MS);
    }
    expect(frames).toBeGreaterThan(10);
    expect(gate.hold(now)).toBe(false);
    expect(r.hub.queuedLoads + r.a.queuedBuilds(), 'the far blocks are still to do').toBeGreaterThan(0);
    run(r);
    expect(r.a.loader!.blocks.size).toBe(49);
  }, 120_000);

  it('owed content adds at most 0.3 s to the hold, and the 6 s cap still stands', () => {
    const hc = new HeldDat(cell);
    hc.held.add(id(...HOLTBURG)); // the block under the player never arrives
    const r = rig({ a: world({ cell: hc }) });
    const { gate, source } = gateOf(r);
    r.arrive(...HOLTBURG, 1);
    gate.arm(1000);
    for (let k = 0; k < 400; k++) r.frame();
    gate.tick(1100);
    expect(r.cover.owed()).toBeGreaterThan(0);
    expect(gate.hold(1100)).toBe(true);
    expect(gate.hold(1100 + WORLD_READY_CONTENT_WAIT_MS - 1)).toBe(true);
    expect(gate.hold(1100 + WORLD_READY_CONTENT_WAIT_MS)).toBe(false);

    const stuck = createWorldReadyGate(() => ({ ...source, readiness: () => ({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 }) }));
    stuck.arm(0);
    stuck.tick(1);
    expect(stuck.hold(WORLD_READY_CAP_MS - 1)).toBe(true);
    expect(stuck.hold(WORLD_READY_CAP_MS)).toBe(false);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------- after the cover

  it('a frame that shows the world leaves nothing near the player unbuilt, keeps budgeting the rest, then stops', () => {
    const r = rig();
    r.cover.budgetMs = 0;
    r.arrive(...HOLTBURG, 2);
    r.frame();
    r.frame(false);
    expect(r.a.owedBlocks(1) + r.hub.queuedNear(r.focus.bx, r.focus.by, 1)).toBe(0);
    expect(r.cover.readings.nearFlushed).toBeGreaterThan(0);
    expect(r.cover.pacing).toBe(true);
    expect(r.a.queuedBuilds() + r.hub.queuedLoads).toBeGreaterThan(0);
    r.cover.budgetMs = 1000;
    for (let k = 0; k < 200 && r.cover.pacing; k++) r.frame(false);
    expect(r.cover.pacing).toBe(false);
    expect(r.a.loader!.blocks.size).toBe(25);
    // Back to today's behaviour: a block fed outside a cover is built at once.
    r.a.unloadBlock(id(...HOLTBURG));
    r.a.loadBlock(id(...HOLTBURG), true);
    expect(r.a.queuedBuilds()).toBe(0);
  }, 120_000);

  it('switched off, a covered frame feeds nothing and the gate judges acgl2 readiness alone, as before', () => {
    const r = rig({ enabled: false });
    const { gate } = gateOf(r);
    r.arrive(...HOLTBURG, 1);
    gate.arm(0);
    r.frame();
    expect(r.a.loader!.blocks.size).toBe(0);
    expect(r.hub.unsynced).toBeGreaterThan(0);
    expect(r.cover.pacing).toBe(false);
    expect(r.cover.owed()).toBeUndefined();
    r.a.settleUploads();
    gate.tick(1);
    expect(gate.hold(1)).toBe(false);
    r.hub.sync();
    expect(r.a.loader!.blocks.size).toBe(9);
    expect(built(r.a)).toBeGreaterThan(0);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------------ env cells

  it('env cells load a few a frame under the cover, those near the player first, and unloads come before loads', () => {
    const calls: string[] = [];
    const cellHub = new Acgl2CellFeedHub((where, err) => { throw new Error(`${where}: ${String(err)}`); });
    cellHub.attach({ loadCell: (c) => { calls.push(`load ${c.toString(16)}`); return true; }, unloadCell: (c) => { calls.push(`unload ${c.toString(16)}`); }, setCellFrame: () => {} });
    const block = (bx: number, by: number): number => (bx << 8) | by;
    const meshes = (n: number): Map<number, { visible: boolean }> => new Map(Array.from({ length: n }, (_, k) => [0x100 + k, { visible: true }]));
    const surface = new Map([[block(HOLTBURG[0] + 4, HOLTBURG[1]), { meshes: meshes(3), stabSet: new Set<number>() }], [block(...HOLTBURG), { meshes: meshes(3), stabSet: new Set<number>() }]]);
    const sources = { surface: () => surface, dungeon: { active: () => false, cells: () => new Map() } } as unknown as CellFrameSources;
    const r = rig({ cells: { hub: cellHub, sources } });
    r.cover.budgetMs = 0;
    const { gate } = gateOf(r);
    gate.arm(0);
    r.frame(); // nothing streamed yet: the one step is a cell
    expect(calls.length).toBe(1);
    expect(calls[0].startsWith('load a9b4')).toBe(true);
    r.frame(); r.frame();
    expect(calls.slice(0, 3).every((c) => c.startsWith('load a9b4'))).toBe(true);
    expect(calls.length).toBe(3);
    for (let k = 0; k < 3; k++) r.frame();
    expect(calls.length).toBe(6);
    surface.delete(block(...HOLTBURG));
    surface.set(block(HOLTBURG[0], HOLTBURG[1] + 1), { meshes: meshes(2), stabSet: new Set<number>() });
    calls.length = 0;
    r.frame();
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['unload', 'unload', 'unload', 'load']);
    expect(r.cover.owed(), 'one near cell still to load').toBe(1);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------ what "near" means

  it('the focus is the player: the dungeon landblock in a dungeon, whatever the coordinates floor to', () => {
    const f = { bx: -1, by: -1 };
    // A dungeon cell of landblock 0x01E9 at local y = -250: its world coordinates floor two blocks away.
    const z = 0xe9 * 192 - 250;
    expect(Math.floor(z / 192) & 0xff).toBe(0xe7);
    playerFocus(f, true, 0x01e90120, 0x01 * 192 + 30, z);
    expect(f).toEqual({ bx: 0x01, by: 0xe9 });
    playerFocus(f, false, 0, 0xa9 * 192 + 191, 0xb4 * 192 + 1);
    expect(f).toEqual({ bx: 0xa9, by: 0xb4 });
    playerFocus(f, true, 0, 0xa9 * 192, 0xb4 * 192); // flagged but no cell yet: the coordinates
    expect(f).toEqual({ bx: 0xa9, by: 0xb4 });
  });

  /** An env cell hub over one landblock of `n` cells (and `far` cells four blocks away), with a load that can be refused. */
  function cellRig(n: number, far = 0, refuse: (c: number) => boolean = () => false) {
    const calls: string[] = [];
    // `update` also builds the draw frame, which needs a real camera: only the load and retry half is under test here.
    const cellHub = new Acgl2CellFeedHub((where, err) => { if (where !== 'build') throw new Error(`${where}: ${String(err)}`); });
    cellHub.attach({
      loadCell: (c) => { calls.push(`load ${c.toString(16)}`); return !refuse(c); }, unloadCell: () => {}, setCellFrame: () => {},
      lastRefusalWasMiss: () => true,
    });
    const block = (bx: number, by: number): number => (bx << 8) | by;
    const meshes = (k: number): Map<number, { visible: boolean }> => new Map(Array.from({ length: k }, (_, j) => [0x100 + j, { visible: true }]));
    const surface = new Map([[block(...HOLTBURG), { meshes: meshes(n), stabSet: new Set<number>() }], [block(HOLTBURG[0] + 4, HOLTBURG[1]), { meshes: meshes(far), stabSet: new Set<number>() }]]);
    const sources = { surface: () => surface, dungeon: { active: () => false, cells: () => new Map() } } as unknown as CellFrameSources;
    return { calls, cellHub, sources, cells: { hub: cellHub, sources } };
  }

  it('a frame that shows the world loads the near cells and keeps budgeting the far ones', () => {
    const c = cellRig(5, 4);
    const r = rig({ cells: c.cells });
    r.cover.budgetMs = 0;
    r.frame();
    expect(c.calls).toHaveLength(1);
    r.frame(false);
    expect(c.calls.filter((l) => l.startsWith('load a9b4')), 'every near cell at once').toHaveLength(5);
    expect(c.calls.length, 'not the far ones').toBeLessThanOrEqual(6);
    expect(r.cover.pacing).toBe(true);
    for (let k = 0; k < 10 && r.cover.pacing; k++) {
      const before = c.calls.length;
      r.frame(false);
      expect(c.calls.length - before).toBeLessThanOrEqual(1);
    }
    expect(c.calls).toHaveLength(9);
    expect(r.cover.pacing).toBe(false);
    expect(c.cellHub.deferLoads).toBe(false);
  }, 60_000);

  it('a near cell still waiting for a file is owed, as a near block is', () => {
    const c = cellRig(3, 0, (id) => (id & 0xffff) === 0x101);
    const r = rig({ cells: c.cells });
    r.cover.budgetMs = 1000;
    r.frame();
    expect(c.calls).toHaveLength(3);
    expect(r.cover.owed()).toBe(1);
    r.frame();
    expect(r.cover.owed()).toBe(1);
  }, 60_000);

  it('a near cell refused for a file is asked again as soon as the file arrives, and the hold releases', () => {
    let here = false;
    const c = cellRig(1, 0, () => !here);
    const r = rig({ cells: c.cells });
    const { gate } = gateOf(r);
    gate.arm(0);
    r.frame(); gate.tick(0);
    expect(r.cover.owed()).toBe(1);
    expect(gate.hold(0)).toBe(true);
    here = true;
    c.cellHub.noteArrival(); // the streamed file is here at once
    let released = Infinity;
    for (let k = 1; k <= 40 && released === Infinity; k++) {
      const now = k * 16.7;
      r.frame(); gate.tick(now);
      if (!gate.hold(now)) released = now;
    }
    expect(c.calls, 'the refusal and one retry').toHaveLength(2);
    expect(r.cover.owed()).toBe(0);
    expect(released, 'well before the 300 ms content wait').toBeLessThan(100);
  }, 60_000);

  it('a frame both paced and drawn retries a refused cell no more often than the draw alone', () => {
    const retries = (paced: boolean): number => {
      const c = cellRig(1, 0, () => true);
      for (let k = 0; k < 300; k++) {
        if (paced) c.cellHub.syncPaced(c.sources, () => true, () => true, false, true);
        c.cellHub.update(c.sources, {} as never, k);
      }
      return c.calls.length;
    };
    const tick = (): number => {
      const c = cellRig(1, 0, () => true);
      for (let k = 0; k < 300; k++) c.cellHub.syncPaced(c.sources, () => true, () => true);
      return c.calls.length;
    };
    const drawOnly = retries(false);
    expect(drawOnly, 'the backoff does retry').toBeGreaterThan(1);
    expect(retries(true)).toBeLessThanOrEqual(drawOnly);
    expect(tick(), 'covered and not drawn, the pacer keeps the retry clock').toBeGreaterThan(1);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------------ the budget

  it('the uploads of one frame come out of the next frame budget, and a step still runs', () => {
    const r = rig();
    r.cover.budgetMs = 8;
    r.arrive(...HOLTBURG, 1);
    const steps = (): number => { const before = r.cover.readings.steps; r.frame(); return r.cover.readings.steps - before; };
    expect(steps()).toBeGreaterThan(1);
    r.settleCost = 8;
    steps();
    expect(steps()).toBe(1);
    r.settleCost = 0;
    steps();
    expect(steps()).toBeGreaterThan(1);
  }, 60_000);

  it('the budget is larger only while something else draws the tunnel and no world is drawn', () => {
    const r = rig();
    r.arrive(...HOLTBURG, 3);
    const steps = (covered: boolean, drawn: boolean): number => { const before = r.cover.readings.steps; r.cover.step(covered, drawn); return r.cover.readings.steps - before; };
    const main = steps(true, false);
    r.cover.tunnelDrawnByWorker = () => true;
    const worker = steps(true, false);
    const fading = steps(true, true);
    expect(COVER_LOAD_WORKER_BUDGET_MS).toBeGreaterThan(COVER_LOAD_BUDGET_MS);
    // A single step has taken 25 ms on the test PC, and no frame should pass about 50 ms: the network and sound run on this thread too.
    expect(COVER_LOAD_WORKER_BUDGET_MS).toBeLessThanOrEqual(25);
    expect(worker).toBeGreaterThan(main * 2);
    expect(fading).toBeLessThan(worker / 2);
  }, 60_000);

  it('with a worker drawing, what the ring pump took comes out of the frame\'s budget, that frame only', () => {
    const r = rig();
    r.arrive(...HOLTBURG, 3);
    const steps = (): number => { const before = r.cover.readings.steps; r.cover.step(true, false); return r.cover.readings.steps - before; };
    const main = steps();
    r.cover.spentElsewhere(40);
    expect(steps()).toBeGreaterThanOrEqual(main / 2); // a main-thread tunnel: its own budget, the pump not counted
    r.cover.tunnelDrawnByWorker = () => true;
    const alone = steps();
    r.cover.spentElsewhere(40);
    const shared = steps();
    expect(shared).toBeLessThan(alone / 2);
    expect(steps()).toBeGreaterThan(shared * 2);
    expect(COVER_FRAME_WORKER_LIMIT_MS).toBeGreaterThanOrEqual(40);
    expect(COVER_FRAME_WORKER_LIMIT_MS).toBeLessThanOrEqual(45);
  }, 60_000);
});
