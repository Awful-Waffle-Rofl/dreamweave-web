/**
 * DreamWeave fork, auto-play planning worker, page side (dreamweave/autoplay/planner/plannerClient.ts and plannerWiring.ts):
 *
 * - Fallback on each failure kind (no Worker, the constructor throws, onerror, onmessageerror, a `failed` reply, a reply that is not what was
 *   asked, a timeout, a page that cannot read the dats, a post that throws): the main-thread function answers, each request settles
 *   exactly once, the worker is terminated and never tried again, for the tour and for the legs alike.
 * - A reply for a request the page no longer waits on is ignored (answered by the fallback, dropped, disposed, a made-up id).
 * - No buffer from the page's dat source is ever transferred: the bytes answer is posted with no transfer list, and over a REAL
 *   MessageChannel the source's cached buffers are still attached after a whole tour.
 * - The guard returns null unless auto-play is allowed, and the holder makes no worker then.
 * - The controller: a plan that arrives after the Thread zone went `inside`, after a turn-off, or after a portal starts nothing.
 * - The ribbon: straight placeholder legs until the answer lands, the answer replaces them, `notReady` asks again after the graph retry
 *   time, a worker that fails hands the route back to the local planner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { setImmediate as realImmediate } from 'node:timers'; // vitest's fake timers patch the global one
import { isDeepStrictEqual } from 'node:util';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { cellStandPoint, findRouteViaOutside, floorsAt, loadCellGraph, routeBarrier, type CellDoor, type CellGraph, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import { guardAutoPlayWorker } from '../packages/renderer/src/dreamweave/automationEntry.ts';
import { AutoPlayController, type RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { dungeonPatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { MAX_NEEDS_PER_REQUEST, PLANNER_TIMEOUT_MS, PlannerClient, yieldMacrotask, type GraphHandOff, type PlannerClientDeps, type PlannerDats, type PlannerWorkerLike } from '../packages/renderer/src/dreamweave/autoplay/planner/plannerClient.ts';
import { createPlannerHolder, datsOf, planDungeonFromSelf, planDungeonPatrol } from '../packages/renderer/src/dreamweave/autoplay/planner/plannerWiring.ts';
import { MAX_FETCH_ROUNDS, type PlannerReply, type PlannerRequest, type TourPlan } from '../packages/renderer/src/dreamweave/autoplay/planner/protocol.ts';
import { updatePatrolRibbon } from '../packages/renderer/src/dreamweave/autoplay/patrolRibbonUpdate.ts';
import { GRAPH_RETRY_MS, RibbonBuffers, RoutePathPlanner, straightLeg } from '../packages/renderer/src/dreamweave/autoplay/routePath.ts';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { channelWorker } from './_harness/plannerScope.ts';
import { cellOf, fakeBytes, scriptedLoader, smallGraph } from './_harness/plannerFakeGraph.ts';
import { createApSpans } from '../packages/renderer/src/dreamweave/autoplay/apSpans.ts';

const DW = { edition: 'dreamweave', features: { automation: false } } as const;
beforeEach(() => setEdition(DW));
afterEach(() => { resetEdition(); vi.useRealTimers(); });

/** A worker the test drives by hand. */
class FakeWorker implements PlannerWorkerLike {
  posted: PlannerRequest[] = [];
  transfers: Array<Transferable[] | undefined> = [];
  terminated = 0;
  throwOnPost = false;
  onmessage: PlannerWorkerLike['onmessage'] = null;
  onerror: PlannerWorkerLike['onerror'] = null;
  onmessageerror: PlannerWorkerLike['onmessageerror'] = null;
  postMessage(m: PlannerRequest, t?: Transferable[]): void {
    if (this.throwOnPost) throw new Error('post failed');
    // Real structured-clone semantics for what the page posts (an uncloneable value throws here as in a browser).
    this.posted.push(structuredClone(m, t ? { transfer: t } : undefined));
    this.transfers.push(t);
  }
  terminate(): void { this.terminated++; }
  reply(m: PlannerReply): void { this.onmessage?.({ data: m }); }
  last(type: PlannerRequest['type']): PlannerRequest & { req: number } {
    return [...this.posted].reverse().find((p) => p.type === type) as PlannerRequest & { req: number };
  }
}

const PLAN: TourPlan = { route: { name: 'DreamWeave Patrol', mode: 'circular', points: ['1.0000N, 2.0000E'], z: [0] }, hold: null, noDrops: true };
const LOCAL_PLAN: TourPlan = { refused: 'LOCAL' };
const TOUR = { landblock: 0x01d20000, cell: 0x01d20100, start: { x: 1, y: 2, z: 3 }, portals: [] as Vec3[] };
const noDats: PlannerDats = { cell: () => null, portal: () => null };

function make(over: Partial<PlannerClientDeps> & { workers?: FakeWorker[]; throwOnMake?: boolean; none?: boolean } = {}) {
  const workers: FakeWorker[] = over.workers ?? [];
  let made = 0;
  const client = new PlannerClient({
    makeWorker: over.makeWorker ?? (() => {
      made++;
      if (over.throwOnMake) throw new Error('no worker for you');
      if (over.none) return null;
      const w = new FakeWorker();
      workers.push(w);
      return w;
    }),
    dats: over.dats ?? noDats,
    landHeightTable: over.landHeightTable ?? (() => null),
    timeoutMs: over.timeoutMs,
    deadlineMs: over.deadlineMs,
    sliceMs: over.sliceMs,
    graphs: over.graphs,
    spans: over.spans,
    now: over.now,
    yieldFrame: over.yieldFrame,
  });
  return { client, workers, made: () => made };
}

/** Counts how many times each request settled and with what. */
function track<T>(p: Promise<T>): { results: Array<{ ok: true; v: T } | { ok: false; e: unknown }>; settled(): Promise<void> } {
  const results: Array<{ ok: true; v: T } | { ok: false; e: unknown }> = [];
  p.then((v) => results.push({ ok: true, v }), (e) => results.push({ ok: false, e }));
  return { results, settled: async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); } };
}

describe('the fallback: every failure kind answers from the main thread, once, and the worker is not tried again', () => {
  const kinds: Array<[string, (w: FakeWorker | null, vi_: typeof vi) => void, { throwOnMake?: boolean; none?: boolean }]> = [
    ['no Worker global (makeWorker answers null)', () => {}, { none: true }],
    ['the constructor throws', () => {}, { throwOnMake: true }],
    ['onerror', (w) => w!.onerror?.({ message: 'boom' }), {}],
    ['onmessageerror', (w) => w!.onmessageerror?.({}), {}],
    ['a failed reply', (w) => w!.reply({ type: 'failed', req: w!.last('tour').req, message: 'x' }), {}],
    ['a reply that is not what was asked (legs for a tour)', (w) => w!.reply({ type: 'legs', req: w!.last('tour').req, polylines: [] }), {}],
    ['a reply with no plan', (w) => w!.reply({ type: 'tour', req: w!.last('tour').req, plan: undefined as never }), {}],
    ['a non-object message', (w) => w!.onmessage?.({ data: null as never }), {}],
    ['a timeout', () => { vi.advanceTimersByTime(PLANNER_TIMEOUT_MS + 1); }, {}],
    ['a post that throws', (w) => { w!.throwOnPost = true; w!.reply({ type: 'need', req: w!.last('tour').req, cell: [1], portal: [] }); }, {}],
    ['a page that cannot read the dats', (w) => w!.reply({ type: 'need', req: w!.last('tour').req, cell: [1], portal: [] }), { /* dats below throw */ }],
  ];
  it.each(kinds)('the tour, on %s', async (name, trigger, opts) => {
    vi.useFakeTimers();
    const dats: PlannerDats = name.includes('cannot read') ? { cell: () => { throw new Error('dat read failed'); }, portal: () => null } : noDats;
    const { client, workers, made } = make({ ...opts, dats });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    if (workers[0]) trigger(workers[0], vi); else trigger(null, vi);
    await vi.advanceTimersByTimeAsync(0);
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]); // settled exactly once, with the main thread's answer
    expect(local).toHaveBeenCalledTimes(1);
    expect(client.available()).toBe(false);
    if (workers[0]) expect(workers[0].terminated).toBe(1);
    // Not tried again this session: the next requests never make a worker, and are answered by the main thread.
    const madeBefore = made();
    const again = await client.tour(TOUR, local);
    expect(again).toEqual(LOCAL_PLAN);
    expect(local).toHaveBeenCalledTimes(2);
    expect(await client.legs({ landblock: TOUR.landblock, lbX: 0, lbY: 0, points: [] })).toBeNull();
    expect(made()).toBe(madeBefore);
    // A reply that straggles in from the dead worker changes nothing.
    workers[0]?.reply({ type: 'tour', req: 1, plan: PLAN });
    await t.settled();
    expect(t.results).toHaveLength(1);
  });

  it.each(kinds.filter(([n]) => !n.includes('legs for a tour') && !n.includes('no plan')))('the legs, on %s: null (the ribbon plans them itself), once', async (name, trigger, opts) => {
    vi.useFakeTimers();
    const dats: PlannerDats = name.includes('cannot read') ? { cell: () => { throw new Error('dat read failed'); }, portal: () => null } : noDats;
    const { client, workers } = make({ ...opts, dats });
    const t = track(client.legs({ landblock: TOUR.landblock, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 5 }] }));
    const w = workers[0] ?? null;
    if (name.includes('failed reply')) w!.reply({ type: 'failed', req: w!.last('legs').req, message: 'x' });
    else if (name.includes('cannot read') || name.includes('post that throws')) { if (name.includes('post that')) w!.throwOnPost = true; w!.reply({ type: 'need', req: w!.last('legs').req, cell: [1], portal: [] }); }
    else trigger(w, vi);
    await vi.advanceTimersByTimeAsync(0);
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: null }]);
    expect(client.available()).toBe(false);
  });

  it('a tour and legs pending together both fall back at one failure: each settles once', async () => {
    const { client, workers } = make();
    const local = vi.fn(async () => LOCAL_PLAN);
    const a = track(client.tour(TOUR, local));
    const b = track(client.legs({ landblock: TOUR.landblock, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 5 }] }));
    workers[0].onerror?.({});
    await a.settled(); await b.settled();
    expect(a.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(b.results).toEqual([{ ok: true, v: null }]);
    expect(local).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(1);
  });

  it('a throwing main-thread fallback REJECTS (never hangs) and still settles once', async () => {
    const { client, workers } = make();
    const t = track(client.tour(TOUR, async () => { throw new Error('graph build failed'); }));
    workers[0].onerror?.({});
    await t.settled(); await t.settled();
    expect(t.results).toHaveLength(1);
    expect(t.results[0].ok).toBe(false);
  });

  it('the worker starts lazily on the first request, and the init message carries the LandHeightTable as a copy', () => {
    const table = new Float32Array([1, 2, 3]);
    const { client, workers, made } = make({ landHeightTable: () => table });
    expect(made()).toBe(0);
    void client.tour(TOUR, async () => LOCAL_PLAN);
    expect(made()).toBe(1);
    const init = workers[0].posted[0] as Extract<PlannerRequest, { type: 'init' }>;
    expect(init.type).toBe('init');
    expect([...init.landHeightTable!]).toEqual([1, 2, 3]);
    expect(init.landHeightTable!.buffer).not.toBe(table.buffer); // cloned, so the page's table is untouched
    expect(workers[0].transfers[0]).toBeUndefined();
  });
});

describe('request ids and stale replies', () => {
  it('every request carries a distinct id, and a reply is matched to its own', async () => {
    const { client, workers } = make();
    const a = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const b = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const [ra, rb] = workers[0].posted.filter((p) => p.type === 'tour').map((p) => (p as { req: number }).req);
    expect(ra).not.toBe(rb);
    workers[0].reply({ type: 'tour', req: rb, plan: PLAN });
    await a.settled();
    expect(a.results).toEqual([]);
    expect(b.results).toEqual([{ ok: true, v: PLAN }]);
    workers[0].reply({ type: 'tour', req: ra, plan: LOCAL_PLAN });
    await a.settled();
    expect(a.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
  });

  it('a reply for an id nobody waits on is ignored: it does not fail the worker, change an answer or settle anything twice', async () => {
    const { client, workers } = make();
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const req = workers[0].last('tour').req;
    workers[0].reply({ type: 'tour', req: 9999, plan: PLAN }); // never asked
    workers[0].reply({ type: 'tour', req, plan: PLAN });
    workers[0].reply({ type: 'tour', req, plan: LOCAL_PLAN }); // a second answer to the same request
    workers[0].reply({ type: 'failed', req, message: 'late' });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
    expect(client.available()).toBe(true);
    expect(workers[0].terminated).toBe(0);
  });

  it('a request answered by the fallback ignores the worker\'s later reply for it', async () => {
    const { client, workers } = make();
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const req = workers[0].last('tour').req;
    workers[0].onerror?.({});
    await t.settled();
    workers[0].reply({ type: 'tour', req, plan: PLAN });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
  });

  it('a request the caller no longer wants (isStale) is dropped at the next reply and the worker is told to cancel it', async () => {
    const { client, workers } = make();
    let stale = false;
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN, () => stale));
    const req = workers[0].last('tour').req;
    stale = true;
    workers[0].reply({ type: 'need', req, cell: [1], portal: [] });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: { refused: AUTO_COPY.patrolTourIncomplete } }]);
    expect(workers[0].posted.at(-1)).toEqual({ type: 'cancel', req });
    expect(workers[0].posted.some((p) => p.type === 'bytes')).toBe(false); // main did not read the dats for a request nobody wants
    expect(client.available()).toBe(true);
  });

  it('dispose terminates the worker and settles what is pending; a later reply is ignored; the next request starts a new worker', async () => {
    const { client, workers } = make();
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const req = workers[0].last('tour').req;
    client.dispose();
    await t.settled();
    expect(t.results).toHaveLength(1);
    expect(workers[0].terminated).toBe(1);
    workers[0].reply({ type: 'tour', req, plan: PLAN });
    await t.settled();
    expect(t.results).toHaveLength(1);
    expect(client.available()).toBe(true);
    void client.tour(TOUR, async () => LOCAL_PLAN);
    expect(workers).toHaveLength(2);
  });

  it('disabled is login-session scoped: sticky within a session, forgiven by dispose (the logout)', async () => {
    const { client, workers, made } = make();
    const local = vi.fn(async () => LOCAL_PLAN);
    void client.tour(TOUR, local);
    workers[0].onerror?.({ message: 'boom' });
    await Promise.resolve(); await Promise.resolve();
    expect(client.available()).toBe(false);
    expect(await client.tour(TOUR, local)).toEqual(LOCAL_PLAN); // sticky within the session
    expect(made()).toBe(1);
    client.dispose(); // logout
    expect(client.available()).toBe(true);
    void client.tour(TOUR, local);
    expect(made()).toBe(2); // the next login gets one new try
    expect(workers[1].last('tour')).toBeDefined();
  });
});

describe('a tour that is stale when the worker fails is dropped, not rebuilt on the main thread', () => {
  it('onerror with a stale tour pending: local is not called, and it settles once with the dropped answer', async () => {
    const { client, workers } = make();
    let stale = false;
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local, () => stale));
    stale = true;
    workers[0].onerror?.({ message: 'boom' });
    await t.settled();
    expect(local).not.toHaveBeenCalled();
    expect(t.results).toEqual([{ ok: true, v: { refused: AUTO_COPY.patrolTourIncomplete } }]);
  });

  it('control: the same failure with a tour that is still wanted runs local', async () => {
    const { client, workers } = make();
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local, () => false));
    workers[0].onerror?.({ message: 'boom' });
    await t.settled();
    await t.settled();
    expect(local).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
  });
});

describe('a `need` is answered in slices', () => {
  /** A clock the dat reads advance: each read costs `cost` ms. */
  function clocked(cost: number, bytesPer = 4) {
    let t = 0;
    const reads: number[] = [];
    const dats: PlannerDats = { cell: (id) => { t += cost; reads.push(id); return new ArrayBuffer(bytesPer); }, portal: (id) => { t += cost; reads.push(id); return new ArrayBuffer(bytesPer); } };
    return { dats, now: () => t, reads, advance: (ms: number) => { t += ms; } };
  }
  const ids = (n: number, base = 100) => Array.from({ length: n }, (_, i) => base + i);

  it('a large round is split by the time budget, a frame given back between the slices, and the last is marked', async () => {
    const c = clocked(1);
    const yields: number[] = [];
    let yielded = 0;
    const { client, workers } = make({ dats: c.dats, now: c.now, sliceMs: 4, yieldFrame: async () => { yielded++; yields.push(c.reads.length); } });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(10), portal: ids(3, 500) });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const slices = w.posted.filter((p): p is Extract<PlannerRequest, { type: 'bytes' }> => p.type === 'bytes');
    expect(slices.length).toBeGreaterThan(1);
    expect(slices.map((m) => m.last)).toEqual(slices.map((_, i) => i === slices.length - 1)); // only the last
    expect(slices.slice(0, -1).every((m) => m.cell.length + m.portal.length <= 4)).toBe(true); // no slice reads past its 4 ms (a read is 1 ms)
    expect(yielded).toBe(slices.length - 1); // a frame between each pair of slices
    expect(yields[0]).toBeLessThanOrEqual(4); // the first yield came after at most 4 reads, not after all 13
    // Everything asked for arrives exactly once, in order, as copies.
    expect(slices.flatMap((m) => m.cell.map(([id]) => id))).toEqual(ids(10));
    expect(slices.flatMap((m) => m.portal.map(([id]) => id))).toEqual(ids(3, 500));
    expect(w.transfers.every((t) => t === undefined)).toBe(true);
  });

  it('a round that fits one slice is one message, marked last; an empty round is answered too', async () => {
    const c = clocked(0);
    const { client, workers } = make({ dats: c.dats, now: c.now });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(3), portal: [] });
    w.reply({ type: 'need', req: w.last('tour').req, cell: [], portal: [] });
    const slices = w.posted.filter((p) => p.type === 'bytes') as Array<Extract<PlannerRequest, { type: 'bytes' }>>;
    expect(slices.map((m) => [m.cell.length, m.last])).toEqual([[3, true], [0, true]]);
  });

  it('the byte budget also splits a slice (a few large files)', async () => {
    const c = clocked(0, 300 * 1024);
    const { client, workers } = make({ dats: c.dats, now: c.now, sliceMs: 1000, yieldFrame: async () => {} });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(5), portal: [] });
    await new Promise((r) => setTimeout(r, 0));
    const slices = w.posted.filter((p) => p.type === 'bytes') as Array<Extract<PlannerRequest, { type: 'bytes' }>>;
    expect(slices.map((m) => m.cell.length)).toEqual([2, 2, 1]); // 2 x 300 KB passes the 512 KB budget
  });

  it('a superseded request stops being answered: the remaining slices are not read, the worker is told to cancel, and the tour is dropped', async () => {
    const c = clocked(1);
    let stale = false;
    const { client, workers } = make({ dats: c.dats, now: c.now, sliceMs: 4, yieldFrame: async () => { stale = true; } });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local, () => stale));
    const w = workers[0];
    const req = w.last('tour').req;
    w.reply({ type: 'need', req, cell: ids(40), portal: [] });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const slices = w.posted.filter((p) => p.type === 'bytes');
    expect(slices).toHaveLength(1); // only the first slice went out
    expect(c.reads.length).toBeLessThan(10); // and the other ~36 files were never read
    expect(w.posted.at(-1)).toEqual({ type: 'cancel', req });
    expect(local).not.toHaveBeenCalled();
    expect(t.results).toEqual([{ ok: true, v: { refused: AUTO_COPY.patrolTourIncomplete } }]);
  });

  it('a request settled or a worker gone between slices also ends the answer', async () => {
    const c = clocked(1);
    const { client, workers } = make({ dats: c.dats, now: c.now, sliceMs: 4, yieldFrame: async () => { client.dispose(); } });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(40), portal: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(w.posted.filter((p) => p.type === 'bytes')).toHaveLength(1);
    expect(c.reads.length).toBeLessThan(10);
  });
});

describe('the request timeout measures worker silence, and slices yield through a MessageChannel', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 100 + i);

  it('a long sliced answer whose total time passes the timeout many times over does not time out while slices keep flowing', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const dats: PlannerDats = { cell: () => { clock += 1; return new ArrayBuffer(4); }, portal: () => new ArrayBuffer(4) };
    // Each yield lets a second of (fake) time pass: 40 slices = 40 s, against a 5 s timeout.
    const { client, workers } = make({ dats, now: () => clock, sliceMs: 1, timeoutMs: 5000, yieldFrame: async () => { await vi.advanceTimersByTimeAsync(1000); } });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(40), portal: [] });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 60; i++) await vi.advanceTimersByTimeAsync(0);
    const slices = w.posted.filter((p) => p.type === 'bytes') as Array<Extract<PlannerRequest, { type: 'bytes' }>>;
    expect(slices.length).toBe(40);
    expect(slices.at(-1)!.last).toBe(true);
    expect(local).not.toHaveBeenCalled();
    expect(client.available()).toBe(true);
    expect(w.terminated).toBe(0);
    // The tour is still pending for the worker's reply, and it can still be answered.
    w.reply({ type: 'tour', req: w.last('tour').req, plan: PLAN });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
  });

  it('a `need` arriving restarts the timeout too; real silence still times out, once, and the main thread answers', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000 });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    await vi.advanceTimersByTimeAsync(4000);
    w.reply({ type: 'need', req: w.last('tour').req, cell: [], portal: [] }); // the worker speaks at 4 s
    await vi.advanceTimersByTimeAsync(4000); // 8 s since the request, 4 s of silence
    expect(local).not.toHaveBeenCalled();
    expect(client.available()).toBe(true);
    await vi.advanceTimersByTimeAsync(1100); // 5.1 s of silence
    await t.settled();
    expect(local).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(client.available()).toBe(false);
    expect(w.terminated).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(local).toHaveBeenCalledTimes(1); // once
  });

  it('a stalled answer (a slice posted, then nothing) times out from its last slice', async () => {
    vi.useFakeTimers();
    const dats: PlannerDats = { cell: () => new ArrayBuffer(4), portal: () => new ArrayBuffer(4) };
    const { client, workers } = make({ dats, timeoutMs: 5000, sliceMs: 0, now: () => 0, yieldFrame: () => new Promise<void>(() => {}) });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    await vi.advanceTimersByTimeAsync(3000);
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(10), portal: [] }); // one slice goes out, then the yield never returns
    await vi.advanceTimersByTimeAsync(4900);
    expect(local).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await t.settled();
    expect(local).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
  });

  it('the default yield is a MessageChannel hop that no timer is needed for; without MessageChannel it falls back to setTimeout(0)', async () => {
    vi.useFakeTimers(); // every timer frozen: a timer-based yield would never return
    let done = false;
    const p = yieldMacrotask().then(() => { done = true; });
    for (let i = 0; i < 50 && !done; i++) await new Promise<void>((r) => realImmediate(r));
    expect(done).toBe(true);
    await p;
    vi.stubGlobal('MessageChannel', undefined);
    try {
      let timerRan = false;
      const q = yieldMacrotask().then(() => { timerRan = true; });
      await new Promise<void>((r) => realImmediate(r));
      expect(timerRan).toBe(false); // waits for the (fake) timer
      await vi.advanceTimersByTimeAsync(1);
      await q;
      expect(timerRan).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('every yield closes the port it opened, one channel per yield (no port is left active)', async () => {
    const Real = globalThis.MessageChannel;
    const made: MessageChannel[] = [];
    const closed: MessagePort[] = [];
    class SpyChannel extends Real {
      constructor() {
        super();
        const port = this.port1;
        const close = port.close.bind(port);
        port.close = () => { closed.push(port); close(); };
        made.push(this);
      }
    }
    vi.stubGlobal('MessageChannel', SpyChannel);
    try {
      for (let i = 0; i < 20; i++) await yieldMacrotask();
      expect(made).toHaveLength(20);
      expect(new Set(made.map((c) => c.port1)).size).toBe(20);
      expect(closed).toHaveLength(20);
      expect(made.every((c) => closed.includes(c.port1))).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('the client uses it by default: a multi-slice answer completes with no yieldFrame injected, under frozen timers', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const dats: PlannerDats = { cell: () => { clock += 1; return new ArrayBuffer(4); }, portal: () => new ArrayBuffer(4) };
    const { client, workers } = make({ dats, now: () => clock, sliceMs: 2 });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(10), portal: [] });
    for (let i = 0; i < 200 && !(w.posted.filter((p) => p.type === 'bytes').at(-1) as { last?: boolean } | undefined)?.last; i++) await new Promise<void>((r) => realImmediate(r));
    const slices = w.posted.filter((p) => p.type === 'bytes') as Array<Extract<PlannerRequest, { type: 'bytes' }>>;
    expect(slices.length).toBeGreaterThan(1);
    expect(slices.at(-1)!.last).toBe(true);
  });
});

describe('the page bounds a request itself, whatever the worker does', () => {
  const LEGS = { landblock: TOUR.landblock, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }] };
  const POLY = [new Float64Array([0, 0, 0, 10, 0, 0]), new Float64Array([10, 0, 0, 0, 0, 0])];

  it('a worker that keeps sending `need` falls back after the page-side bound, with a bounded number of dat reads', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const dats: PlannerDats = { cell: () => { reads++; return new ArrayBuffer(4); }, portal: () => null };
    const { client, workers } = make({ dats, timeoutMs: 5000, now: () => 0, yieldFrame: async () => {} });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    const req = w.last('tour').req;
    let sent = 0;
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(2000); // under the 5 s silence timeout, so only the count can end it
      if (!client.available()) break;
      sent++;
      w.reply({ type: 'need', req, cell: [100 + i], portal: [] });
    }
    await vi.advanceTimersByTimeAsync(0);
    await t.settled();
    expect(sent).toBe(MAX_NEEDS_PER_REQUEST + 1); // the one past the bound is the one that ended it
    expect(reads).toBe(MAX_NEEDS_PER_REQUEST); // and was not answered
    expect(local).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(client.available()).toBe(false);
    expect(w.terminated).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(local).toHaveBeenCalledTimes(1); // once, and neither timer fires again
  });

  it('the bound leaves room for a whole legitimate build: one `need` per round of the worker\'s own round bound', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, dats: { cell: () => new ArrayBuffer(4), portal: () => null }, now: () => 0, yieldFrame: async () => {} });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    for (let i = 0; i < MAX_FETCH_ROUNDS; i++) { w.reply({ type: 'need', req: w.last('tour').req, cell: [100 + i], portal: [] }); await vi.advanceTimersByTimeAsync(10); }
    w.reply({ type: 'tour', req: w.last('tour').req, plan: PLAN });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
    expect(local).not.toHaveBeenCalled();
    expect(MAX_NEEDS_PER_REQUEST).toBeGreaterThan(MAX_FETCH_ROUNDS);
  });

  it('a worker that trickles `need`s under the silence timeout past the absolute deadline falls back once, at the deadline', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, deadlineMs: 20_000, dats: { cell: () => new ArrayBuffer(4), portal: () => null }, now: () => 0, yieldFrame: async () => {} });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    const w = workers[0];
    const req = w.last('tour').req;
    for (let i = 0; i < 9; i++) { await vi.advanceTimersByTimeAsync(2000); w.reply({ type: 'need', req, cell: [], portal: [] }); } // 9 needs, the last at 18 s: well under the count bound, and each restarts the silence timer
    await vi.advanceTimersByTimeAsync(1900); // 19.9 s: the last `need` was 1.9 s ago, the deadline is 0.1 s away
    expect(local).not.toHaveBeenCalled();
    expect(client.available()).toBe(true);
    await vi.advanceTimersByTimeAsync(200); // 20.1 s
    await t.settled();
    expect(local).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(client.available()).toBe(false);
    expect(w.terminated).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(local).toHaveBeenCalledTimes(1);
  });

  it('a legs request has the same absolute deadline', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, deadlineMs: 20_000, dats: { cell: () => new ArrayBuffer(4), portal: () => null }, now: () => 0, yieldFrame: async () => {} });
    const legs = track(client.legs(LEGS));
    const w = workers[0];
    const req = w.last('legs').req;
    for (let i = 0; i < 9; i++) { await vi.advanceTimersByTimeAsync(2000); w.reply({ type: 'need', req, cell: [], portal: [] }); }
    await vi.advanceTimersByTimeAsync(1900);
    expect(legs.results).toEqual([]);
    expect(client.available()).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await legs.settled();
    expect(legs.results).toEqual([{ ok: true, v: null }]);
    expect(client.available()).toBe(false);
    expect(w.terminated).toBe(1);
  });

  it('the deadline is cleared with the request: an answered request leaves no timer to fail the worker later', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, deadlineMs: 20_000 });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    workers[0].reply({ type: 'tour', req: workers[0].last('tour').req, plan: PLAN });
    await t.settled();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(client.available()).toBe(true);
    expect(workers[0].terminated).toBe(0);
    expect(local).not.toHaveBeenCalled();
  });

  it('the worker\'s traffic for a build keeps a request that joined it alive; real silence still times every request out, once', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, dats: { cell: () => new ArrayBuffer(4), portal: () => null }, now: () => 0, yieldFrame: async () => {} });
    const local = vi.fn(async () => LOCAL_PLAN);
    const tour = track(client.tour(TOUR, local)); // the build's owner: every `need` is posted under its id
    const legs = track(client.legs(LEGS)); // joined the same landblock's build, hears nothing under its own id
    const w = workers[0];
    const owner = w.last('tour').req;
    for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(2000); w.reply({ type: 'need', req: owner, cell: [], portal: [] }); } // 20 s: four times its own timeout
    expect(local).not.toHaveBeenCalled();
    expect(legs.results).toEqual([]);
    expect(client.available()).toBe(true);
    expect(w.terminated).toBe(0);
    // Both are answered.
    w.reply({ type: 'tour', req: owner, plan: PLAN });
    w.reply({ type: 'legs', req: w.last('legs').req, polylines: POLY });
    await tour.settled();
    expect(tour.results).toEqual([{ ok: true, v: PLAN }]);
    expect(legs.results).toEqual([{ ok: true, v: { legs: POLY } }]);

    // Real silence: both time out together, each settles once, the worker goes once.
    const b = make({ timeoutMs: 5000 });
    const localB = vi.fn(async () => LOCAL_PLAN);
    const tourB = track(b.client.tour(TOUR, localB));
    const legsB = track(b.client.legs(LEGS));
    await vi.advanceTimersByTimeAsync(2000);
    b.workers[0].reply({ type: 'need', req: b.workers[0].last('tour').req, cell: [], portal: [] });
    await vi.advanceTimersByTimeAsync(4900);
    expect(localB).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await tourB.settled();
    expect(localB).toHaveBeenCalledTimes(1);
    expect(tourB.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(legsB.results).toEqual([{ ok: true, v: null }]);
    expect(b.workers[0].terminated).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(localB).toHaveBeenCalledTimes(1);
  });

  it('traffic for one landblock does not keep a request on another landblock alive', async () => {
    vi.useFakeTimers();
    const { client, workers } = make({ timeoutMs: 5000, dats: { cell: () => new ArrayBuffer(4), portal: () => null }, now: () => 0, yieldFrame: async () => {} });
    const local = vi.fn(async () => LOCAL_PLAN);
    const busy = track(client.tour(TOUR, local));
    const other = track(client.legs({ ...LEGS, landblock: 0x02d20000 })); // another landblock's build: silent
    const w = workers[0];
    const owner = w.last('tour').req;
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(2000); w.reply({ type: 'need', req: owner, cell: [], portal: [] }); }
    await other.settled();
    expect(other.results).toEqual([{ ok: true, v: null }]); // its own silence ran out at 5 s
    expect(client.available()).toBe(false);
    expect(busy.results).toEqual([{ ok: true, v: LOCAL_PLAN }]); // the failed worker takes the busy build's request down with it: that is fail()'s doing, not a timeout of its own
    expect(local).toHaveBeenCalledTimes(1);
  });
});

describe('the planner worker spans (Phase 0 helper): ap:handoff around a received graph, ap:need around each answer slice', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 100 + i);
  const stepClock = () => { let t = 0; return () => (t += 1); };

  it('each slice of a need answer is one ap:need measure; a received graph is one ap:handoff; nothing else is recorded', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(), measure: (n) => { measures.push(n); } });
    let clock = 0;
    const dats: PlannerDats = { cell: () => { clock += 1; return new ArrayBuffer(4); }, portal: () => new ArrayBuffer(4) };
    const held = new Map<number, unknown>();
    const { client, workers } = make({ dats, now: () => clock, sliceMs: 2, yieldFrame: async () => {}, spans, graphs: { have: (lb) => held.has(lb), seed: (lb, g) => { held.set(lb, g); } } });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: ids(6), portal: [] });
    return new Promise<void>((resolve) => setTimeout(() => {
      const slices = w.posted.filter((p) => p.type === 'bytes').length;
      expect(slices).toBeGreaterThan(1);
      expect(measures.filter((n) => n === 'ap:need')).toHaveLength(slices);
      expect(measures.filter((n) => n === 'ap:handoff')).toHaveLength(0);
      w.reply({ type: 'graph', req: w.last('tour').req, landblock: TOUR.landblock, graph: smallGraph(TOUR.landblock) });
      expect(measures.filter((n) => n === 'ap:handoff')).toHaveLength(1);
      expect(held.size).toBe(1); // and the work inside the span happened (the seed)
      expect(measures.filter((n) => n !== 'ap:need' && n !== 'ap:handoff')).toEqual([]);
      resolve();
    }, 5));
  });

  it('a graph that fails the shape check is still inside the span (it is main\'s handling of the message); a stale one is not handled at all', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(), measure: (n) => { measures.push(n); } });
    const { client, workers } = make({ spans, graphs: { have: () => false, seed: () => {} } });
    let stale = false;
    void client.tour(TOUR, async () => LOCAL_PLAN, () => stale);
    stale = true;
    workers[0].reply({ type: 'graph', req: workers[0].last('tour').req, landblock: TOUR.landblock, graph: smallGraph(TOUR.landblock) });
    expect(measures).toEqual([]); // dropped by the stale check before the handler
    const b = make({ spans, graphs: { have: () => false, seed: () => {} } });
    void b.client.tour(TOUR, async () => LOCAL_PLAN);
    b.workers[0].reply({ type: 'graph', req: b.workers[0].last('tour').req, landblock: 0x02d20000, graph: smallGraph(0x02d20000) });
    expect(measures).toEqual(['ap:handoff']);
    expect(b.client.available()).toBe(false);
  });

  it('spans off (enabled false, or no helper at all): nothing is recorded and the answers are the same', async () => {
    const measures: string[] = [];
    const off = createApSpans({ enabled: false, now: () => { measures.push('clock'); return 0; }, measure: (n) => { measures.push(n); } });
    for (const spans of [off, undefined]) {
      const held = new Map<number, unknown>();
      const { client, workers } = make({ spans, graphs: { have: (lb) => held.has(lb), seed: (lb, g) => { held.set(lb, g); } }, dats: { cell: () => new ArrayBuffer(4), portal: () => new ArrayBuffer(4) } });
      const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
      const w = workers[0];
      w.reply({ type: 'need', req: w.last('tour').req, cell: [1, 2], portal: [3] });
      w.reply({ type: 'graph', req: w.last('tour').req, landblock: TOUR.landblock, graph: smallGraph(TOUR.landblock) });
      w.reply({ type: 'tour', req: w.last('tour').req, plan: PLAN });
      await t.settled();
      expect(held.size).toBe(1);
      expect(t.results).toEqual([{ ok: true, v: PLAN }]);
      expect((w.posted.filter((p) => p.type === 'bytes') as Array<{ last: boolean }>).at(-1)!.last).toBe(true);
    }
    expect(measures).toEqual([]);
  });

  it('the holder passes the span helper to its client', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(), measure: (n) => { measures.push(n); } });
    const workers: FakeWorker[] = [];
    const holder = createPlannerHolder({ dats: { cell: () => new ArrayBuffer(4), portal: () => null }, landHeightTable: () => undefined, spans, makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });
    void holder.get()!.tour(TOUR, async () => LOCAL_PLAN);
    workers[0].reply({ type: 'need', req: workers[0].last('tour').req, cell: [1], portal: [] });
    expect(measures).toEqual(['ap:need']);
  });
});

describe('legs are cancellable like tours', () => {
  const ARGS = { landblock: TOUR.landblock, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 5 }] };

  it('a superseded legs request: its reply is dropped (notReady), the worker is told to cancel it', async () => {
    const { client, workers } = make();
    let stale = false;
    const t = track(client.legs(ARGS, () => stale));
    const req = workers[0].last('legs').req;
    stale = true;
    workers[0].reply({ type: 'legs', req, polylines: [new Float64Array(6), new Float64Array(6)] });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: { notReady: true } }]);
    expect(workers[0].posted.at(-1)).toEqual({ type: 'cancel', req });
  });

  it('a superseded legs request stops being answered between slices', async () => {
    let t0 = 0;
    const dats: PlannerDats = { cell: () => { t0++; return new ArrayBuffer(4); }, portal: () => { t0++; return new ArrayBuffer(4); } };
    let stale = false;
    const { client, workers } = make({ dats, now: () => t0, sliceMs: 4, yieldFrame: async () => { stale = true; } });
    const t = track(client.legs(ARGS, () => stale));
    const w = workers[0];
    const req = w.last('legs').req;
    w.reply({ type: 'need', req, cell: Array.from({ length: 30 }, (_, i) => i), portal: [] });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(w.posted.filter((p) => p.type === 'bytes')).toHaveLength(1);
    expect(w.posted.at(-1)).toEqual({ type: 'cancel', req });
    expect(t.results).toEqual([{ ok: true, v: { notReady: true } }]);
  });

  it('a legs request still wanted is answered as before', async () => {
    const { client, workers } = make();
    const t = track(client.legs(ARGS, () => false));
    const polylines = [new Float64Array(6), new Float64Array(6)];
    workers[0].reply({ type: 'legs', req: workers[0].last('legs').req, polylines });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: { legs: polylines } }]);
  });
});

describe('the graph hand-off (the worker\'s complete graph seeds the page\'s cache)', () => {
  const LB = TOUR.landblock;
  const TABLE = new Float32Array([1, 2, 3]);
  /** A page cache the test can see into, with a log of its calls in order. */
  function cache(over: { have?: (lb: number) => boolean } = {}) {
    const held = new Map<number, unknown>();
    const log: string[] = [];
    const graphs: GraphHandOff = {
      have: (lb) => (over.have ? over.have(lb) : held.has(lb)),
      seed: (lb, g) => { log.push(`seed 0x${lb.toString(16)}`); held.set(lb, g); },
    };
    return { graphs, held, log };
  }
  const tourMsg = (w: FakeWorker) => w.last('tour') as Extract<PlannerRequest, { type: 'tour' }>;
  const graphReply = (w: FakeWorker, over: Record<string, unknown> = {}) => w.reply({ type: 'graph', req: tourMsg(w).req, landblock: LB, graph: smallGraph(LB), ...over } as never);

  it('a tour for a landblock the page holds no graph of is marked handOff; one it holds, or has asked for, is not', () => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    expect(tourMsg(workers[0]).handOff).toBe(true);
    void client.tour(TOUR, async () => LOCAL_PLAN); // the first has not been answered: a second megabyte message is not asked for
    expect(tourMsg(workers[0]).handOff).toBeUndefined();
    void client.tour({ ...TOUR, landblock: 0x02d20000, cell: 0x02d20100 }, async () => LOCAL_PLAN); // another landblock: asked
    expect(tourMsg(workers[0]).handOff).toBe(true);
    c.held.set(0x03d20000, {});
    void client.tour({ ...TOUR, landblock: 0x03d20000, cell: 0x03d20100 }, async () => LOCAL_PLAN); // the page holds it: not asked
    expect(tourMsg(workers[0]).handOff).toBeUndefined();
  });

  it('with no cache wired in, nothing is asked; the legs request never asks', () => {
    const { client, workers } = make();
    void client.tour(TOUR, async () => LOCAL_PLAN);
    expect(tourMsg(workers[0]).handOff).toBeUndefined();
    const c = cache();
    const m2 = make({ graphs: c.graphs });
    void m2.client.legs({ landblock: LB, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 5 }] });
    expect(JSON.stringify(m2.workers[0].last('legs'))).not.toContain('handOff');
  });

  it('a worker started without a LandHeightTable while the page has one now (or the reverse) is not asked: its graph would differ from main\'s', () => {
    let table: Float32Array | null = null;
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs, landHeightTable: () => table });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    expect(tourMsg(workers[0]).handOff).toBe(true); // both without
    table = TABLE; // the page's table arrived since the worker started
    void client.tour({ ...TOUR, landblock: 0x02d20000, cell: 0x02d20100 }, async () => LOCAL_PLAN);
    expect(tourMsg(workers[0]).handOff).toBeUndefined();
    const withTable = make({ graphs: cache().graphs, landHeightTable: () => TABLE });
    void withTable.client.tour(TOUR, async () => LOCAL_PLAN);
    expect(tourMsg(withTable.workers[0]).handOff).toBe(true); // both with
  });

  it('the graph seeds the cache, then the tour reply settles: the cache is seeded BEFORE the tour resolves', async () => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN).then((v) => { c.log.push('tour settled'); return v; }));
    const g = smallGraph(LB);
    graphReply(workers[0], { graph: g });
    expect(c.log).toEqual(['seed 0x1d20000']);
    expect(c.held.get(LB)).toBe(g);
    workers[0].reply({ type: 'tour', req: tourMsg(workers[0]).req, plan: PLAN });
    await t.settled(); await t.settled();
    expect(c.log).toEqual(['seed 0x1d20000', 'tour settled']);
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
    expect(client.available()).toBe(true);
  });

  it('a graph the page built itself since the ask wins: nothing is seeded, and the tour goes on', async () => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    const own = { mine: true };
    c.held.set(LB, own); // main built it meanwhile (the first walk leg)
    graphReply(workers[0]);
    expect(c.log).toEqual([]);
    expect(c.held.get(LB)).toBe(own);
    workers[0].reply({ type: 'tour', req: tourMsg(workers[0]).req, plan: PLAN });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
    expect(client.available()).toBe(true);
  });

  it.each([
    ['a landblock other than the one asked for', { landblock: 0x02d20000 }],
    ['a graph that names another landblock', { graph: smallGraph(0x02d20000) }],
    ['an incomplete graph', { graph: smallGraph(LB, false) }],
    ['a graph with no doors', { graph: { landblock: LB } }],
    ['no graph at all', { graph: undefined }],
  ])('%s: dropped, counts as a worker failure (the tour is the main thread\'s), nothing seeded', async (_n, over) => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local));
    graphReply(workers[0], over);
    await t.settled(); await t.settled();
    expect(c.log).toEqual([]);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
    expect(client.available()).toBe(false);
    expect(workers[0].terminated).toBe(1);
  });

  it('a graph for a tour that did not ask for one is a worker failure', async () => {
    const c = cache();
    c.held.set(LB, {}); // so the tour does not ask
    const { client, workers } = make({ graphs: c.graphs });
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    graphReply(workers[0]);
    await t.settled(); await t.settled();
    expect(client.available()).toBe(false);
    expect(t.results).toEqual([{ ok: true, v: LOCAL_PLAN }]);
  });

  it('a second graph for one request is a failure too (one hand-off per ask)', async () => {
    const c = cache({ have: () => false });
    const { client, workers } = make({ graphs: c.graphs });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    graphReply(workers[0]);
    graphReply(workers[0]);
    expect(c.log).toHaveLength(1);
    expect(client.available()).toBe(false);
  });

  it('after dispose a late graph is dropped; so is one from the old worker after a new session began (tied to its own worker)', async () => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const oldHandler = workers[0].onmessage!;
    const oldOnError = workers[0].onerror!;
    const oldOnMessageError = workers[0].onmessageerror!;
    const oldReq = tourMsg(workers[0]).req;
    client.dispose();
    workers[0].reply({ type: 'graph', req: oldReq, landblock: LB, graph: smallGraph(LB) }); // handlers were removed
    oldHandler({ data: { type: 'graph', req: oldReq, landblock: LB, graph: smallGraph(LB) } }); // one already queued
    expect(c.log).toEqual([]);
    // A new session: its worker, its request. The old worker's handler, even with the NEW request's id, changes nothing.
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    expect(workers).toHaveLength(2);
    const newReq = tourMsg(workers[1]).req;
    oldHandler({ data: { type: 'graph', req: newReq, landblock: LB, graph: smallGraph(LB) } });
    oldHandler({ data: { type: 'failed', req: newReq, message: 'late' } });
    oldOnError({ message: 'the old worker died late' });
    oldOnMessageError({});
    await t.settled();
    expect(c.log).toEqual([]);
    expect(client.available()).toBe(true);
    expect(t.results).toEqual([]); // the new request still waits for ITS worker
    graphReply(workers[1]);
    expect(c.log).toEqual(['seed 0x1d20000']); // the new session's own worker does seed
  });

  it('a hand-off for a tour that is stale (the player left) is dropped and not seeded', async () => {
    const c = cache();
    const { client, workers } = make({ graphs: c.graphs });
    let stale = false;
    const local = vi.fn(async () => LOCAL_PLAN);
    const t = track(client.tour(TOUR, local, () => stale));
    stale = true;
    graphReply(workers[0]);
    await t.settled();
    expect(c.log).toEqual([]);
    expect(local).not.toHaveBeenCalled();
    expect(workers[0].posted.at(-1)).toEqual({ type: 'cancel', req: tourMsg(workers[0]).req });
  });

  it('fallback paths never seed: a worker that fails, times out or cannot be made hands over nothing', async () => {
    vi.useFakeTimers();
    for (const how of ['onerror', 'timeout', 'none', 'throws'] as const) {
      const c = cache();
      const { client, workers } = make({ graphs: c.graphs, none: how === 'none', throwOnMake: how === 'throws' });
      const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
      if (how === 'onerror') workers[0].onerror?.({ message: 'x' });
      if (how === 'timeout') vi.advanceTimersByTime(PLANNER_TIMEOUT_MS + 1);
      await vi.advanceTimersByTimeAsync(0);
      await t.settled();
      expect(t.results, how).toEqual([{ ok: true, v: LOCAL_PLAN }]);
      expect(c.log, how).toEqual([]);
      // and a graph that straggles in from the dead worker is ignored
      if (workers[0]) workers[0].reply({ type: 'graph', req: 1, landblock: LB, graph: smallGraph(LB) });
      expect(c.log, how).toEqual([]);
    }
  });

  it('a seed that throws does not fail the tour', async () => {
    const { client, workers } = make({ graphs: { have: () => false, seed: () => { throw new Error('cache gone'); } } });
    const t = track(client.tour(TOUR, async () => LOCAL_PLAN));
    graphReply(workers[0]);
    workers[0].reply({ type: 'tour', req: tourMsg(workers[0]).req, plan: PLAN });
    await t.settled();
    expect(t.results).toEqual([{ ok: true, v: PLAN }]);
    expect(client.available()).toBe(true);
  });

  it('the holder passes the cache through to its client', () => {
    const c = cache();
    const workers: FakeWorker[] = [];
    const holder = createPlannerHolder({ dats: noDats, landHeightTable: () => undefined, graphs: c.graphs, makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });
    void holder.get()!.tour(TOUR, async () => LOCAL_PLAN);
    expect(tourMsg(workers[0]).handOff).toBe(true);
    graphReply(workers[0]);
    expect(c.log).toEqual(['seed 0x1d20000']);
  });
});

describe('no buffer the page\'s dat source returned is ever transferred', () => {
  it('the bytes answer is posted with no transfer list, and the source\'s shared buffer is still attached afterwards', () => {
    const shared = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
    const dats: PlannerDats = { cell: () => shared, portal: () => shared }; // a resident source: the same ArrayBuffer every call
    const { client, workers } = make({ dats });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    const w = workers[0];
    w.reply({ type: 'need', req: w.last('tour').req, cell: [10, 11], portal: [20] });
    const bytes = w.last('bytes') as Extract<PlannerRequest, { type: 'bytes' }>;
    expect(bytes.cell.map(([id]) => id)).toEqual([10, 11]);
    expect(w.transfers.at(-1)).toBeUndefined(); // no transfer list
    expect(shared.byteLength).toBe(8); // not detached
    expect(bytes.cell[0][1]).not.toBe(shared); // what the worker got is a copy
    expect([...new Uint8Array(bytes.cell[0][1]!)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Control: a transfer WOULD have detached it (so the byteLength check above can fail).
    const probe = new ArrayBuffer(8);
    structuredClone(probe, { transfer: [probe] });
    expect(probe.byteLength).toBe(0);
  });

  it('a null (a file the page does not have) is passed as null', () => {
    const { client, workers } = make({ dats: noDats });
    void client.tour(TOUR, async () => LOCAL_PLAN);
    workers[0].reply({ type: 'need', req: workers[0].last('tour').req, cell: [1], portal: [2] });
    const bytes = workers[0].last('bytes') as Extract<PlannerRequest, { type: 'bytes' }>;
    expect(bytes.cell).toEqual([[1, null]]);
    expect(bytes.portal).toEqual([[2, null]]);
  });
});

const HAVE_DATS = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!HAVE_DATS)('the client against a real core over a real MessageChannel and the real dats', () => {
  it('a whole tour and its legs: the source\'s cached buffers stay attached, and the answers are the main thread\'s', async () => {
    const cellDb = openDat(DAT_PATHS.cell), portalDb = openDat(DAT_PATHS.portal);
    // A resident-style source: the SAME ArrayBuffer for an id on every call.
    const cache = new Map<string, ArrayBuffer | null>();
    const cached = (db: typeof cellDb, tag: string) => (id: number) => {
      const k = `${tag}${id}`;
      if (!cache.has(k)) cache.set(k, db.getFileData(id));
      return cache.get(k)!;
    };
    const lb = 0x039d0000;
    const g = loadCellGraph(cellDb, portalDb, lb);
    const first = [...g.floors!.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
    const start = cellStandPoint(g, first)!;
    const w = channelWorker();
    const { client } = make({ makeWorker: () => w, dats: { cell: cached(cellDb, 'c'), portal: cached(portalDb, 'p') } });
    const plan = await client.tour({ landblock: lb, cell: first, start, portals: [] }, async () => { throw new Error('fell back'); });
    expect(plan).toEqual(dungeonPatrolPlan(g, first, start, []));
    expect(cache.size).toBeGreaterThan(50);
    for (const [k, b] of cache) if (b) expect(b.byteLength, `buffer ${k} detached`).toBeGreaterThan(0);
    expect(w.posted.filter((p) => p.type === 'bytes').length).toBeGreaterThanOrEqual(3);
    const answer = await client.legs({ landblock: lb, lbX: 0x03 * 192, lbY: 0x9d * 192, points: [{ x: 600, y: -30, z: 18000 }, { x: 610, y: -30, z: 18010 }] });
    expect(answer && 'legs' in answer ? answer.legs : null).toHaveLength(2);
    for (const [k, b] of cache) if (b) expect(b.byteLength, `buffer ${k} detached`).toBeGreaterThan(0);
    client.dispose();
    expect(w.terminated).toBe(1);
  }, 60_000);
});

describe('a graph that crossed a real MessageChannel (no dats needed)', () => {
  it('a hand-built graph with exitFloors keyed by its door objects arrives deep-equal, the keys still the very objects in the door lists', async () => {
    const LB = 0x01d20000;
    const built: Array<ReturnType<typeof smallGraph>> = [];
    const loader = scriptedLoader(() => [{ cell: [LB | 0x100] }], (lb, complete) => { const g = smallGraph(lb, complete, true); built.push(g); return g; });
    const w = channelWorker({ loadGraph: loader.load });
    const seeded: CellGraph[] = [];
    const { client } = make({ makeWorker: () => w, dats: { cell: (id) => fakeBytes(id), portal: (id) => fakeBytes(id) }, graphs: { have: () => false, seed: (_lb, g) => { seeded.push(g); } } });
    await client.tour({ landblock: LB, cell: cellOf(LB, 0), start: { x: 10, y: 5, z: 0 }, portals: [] }, async () => { throw new Error('fell back'); });
    expect(seeded).toHaveLength(1);
    const clone = seeded[0];
    const original = built[built.length - 1];
    expect(clone).not.toBe(original); // it crossed a clone, not a reference pass
    expect(isDeepStrictEqual(clone, original)).toBe(true);
    const doorObjs = new Set<CellDoor>();
    for (const ds of clone.doors.values()) for (const d of ds) doorObjs.add(d);
    const keys = [...clone.exitFloors!.keys()];
    expect(keys).toHaveLength(2); // control: there is something to check
    expect(keys.every((k) => doorObjs.has(k))).toBe(true);
    // Control that the check can fail: a key copied on its own is not one of the door objects.
    expect(doorObjs.has({ ...keys[0] })).toBe(false);
    client.dispose();
  });
});

describe.skipIf(!HAVE_DATS)('a graph that crossed a real MessageChannel is the graph the main thread would build', () => {
  // 0x0280: a dungeon; 0xa9b4 and 0x49b6: town landblocks, the two with a non-empty exitFloors (keyed by CellDoor objects).
  it.each([['0280', false], ['a9b4', true], ['49b6', true]])('landblock 0x%s: deep-equal, same routes, floorsAt and routeBarrier, exitFloors keys still the door objects', async (lb16, hasExits) => {
    const cellDb = openDat(DAT_PATHS.cell), portalDb = openDat(DAT_PATHS.portal);
    const table = Float32Array.from(new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!)).landDefs.landHeightTable);
    const lb = (parseInt(lb16 as string, 16) << 16) >>> 0;
    const local = loadCellGraph(cellDb, portalDb, lb, { landHeightTable: table });
    expect(local.complete).not.toBe(false);
    const seeded: CellGraph[] = [];
    const w = channelWorker();
    const { client } = make({ makeWorker: () => w, landHeightTable: () => table, dats: { cell: (id) => cellDb.getFileData(id), portal: (id) => portalDb.getFileData(id) }, graphs: { have: () => false, seed: (_lb, g) => { seeded.push(g); } } });
    const first = [...local.floors!.keys()].sort((a, b) => a - b).find((c) => !local.airCells?.has(c))!;
    await client.tour({ landblock: lb, cell: first, start: cellStandPoint(local, first)!, portals: [] }, async () => { throw new Error('fell back'); });
    expect(seeded).toHaveLength(1);
    const clone = seeded[0];
    expect(clone).not.toBe(local);
    expect(isDeepStrictEqual(clone, local)).toBe(true);
    // exitFloors: keys are the same objects as in the door lists (one structured clone keeps shared references), in the clone as in the local graph
    const doorObjs = new Set<CellDoor>();
    for (const ds of clone.doors.values()) for (const d of ds) doorObjs.add(d);
    const keys = [...(clone.exitFloors?.keys() ?? [])];
    expect(keys.length > 0).toBe(hasExits); // control: the towns do have entries, the dungeon does not
    expect(keys.every((k) => doorObjs.has(k))).toBe(true);
    // Sampled pairs: the cloned graph answers every call as the local one
    let seed = 12345;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pts = [...local.floors!.keys()].filter((c) => !local.airCells?.has(c)).sort((a, b) => a - b).map((c) => ({ c, p: cellStandPoint(local, c)! })).filter((x) => x.p);
    let routed = 0, tries = 0;
    while (routed < 20 && tries++ < 800) {
      const a = pts[Math.floor(rnd() * pts.length)], b = pts[Math.floor(rnd() * pts.length)];
      const to = tries % 4 === 0 ? { c: (lb | 1) >>> 0, p: { x: b.p.x + 5, y: b.p.y + 5, z: b.p.z } } : b; // every 4th: the landscape
      const r1 = findRouteViaOutside(local, a.c, a.p, to.c, to.p, {});
      expect(findRouteViaOutside(clone, a.c, a.p, to.c, to.p, {})).toEqual(r1);
      expect(floorsAt(clone, a.p.x, a.p.y)).toEqual(floorsAt(local, a.p.x, a.p.y));
      expect(routeBarrier(clone, a.c, to.c)).toEqual(routeBarrier(local, a.c, to.c));
      if (r1) routed++;
    }
    expect(routed).toBe(20);
    client.dispose();
  }, 120_000);
});

describe('the guard and the holder', () => {
  it('guardAutoPlayWorker makes nothing and answers null unless auto-play is allowed', () => {
    const make1 = vi.fn(() => ({ worker: true }));
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(guardAutoPlayWorker(make1)()).toBeNull();
    setEdition({ edition: 'webac', features: { automation: false } });
    expect(guardAutoPlayWorker(make1)()).toBeNull();
    expect(make1).not.toHaveBeenCalled();
    setEdition(DW);
    expect(guardAutoPlayWorker(make1)()).toEqual({ worker: true });
    expect(make1).toHaveBeenCalledTimes(1);
  });

  it('the holder: no client (so no worker, ever) when auto-play is not allowed; one client when it is; dispose reaches its worker', () => {
    const workers: FakeWorker[] = [];
    const holder = createPlannerHolder({ dats: datsOf({ getFileData: () => null }, { getFileData: () => null }), landHeightTable: () => undefined, makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(holder.get()).toBeNull();
    expect(workers).toHaveLength(0);
    setEdition(DW);
    const c = holder.get();
    expect(c).not.toBeNull();
    expect(holder.get()).toBe(c);
    void c!.tour(TOUR, async () => LOCAL_PLAN);
    expect(workers).toHaveLength(1);
    holder.dispose();
    expect(workers[0].terminated).toBe(1);
  });

  it('planDungeonPatrol: the main-thread plan with no client; the worker\'s with one', async () => {
    const local = vi.fn(async () => LOCAL_PLAN);
    expect(await planDungeonPatrol(null, { cell: TOUR.cell, start: TOUR.start, portals: [] }, undefined, local)).toEqual(LOCAL_PLAN);
    const { client, workers } = make();
    const p = planDungeonPatrol(client, { cell: 0x01d20105, start: TOUR.start, portals: [] }, undefined, local);
    const sent = workers[0].last('tour') as Extract<PlannerRequest, { type: 'tour' }>;
    expect(sent.landblock).toBe(0x01d20000); // the landblock of the cell id
    expect(sent.cell).toBe(0x01d20105);
    workers[0].reply({ type: 'tour', req: sent.req, plan: PLAN });
    expect(await p).toEqual(PLAN);
    expect(local).toHaveBeenCalledTimes(1);
  });
});

describe('the dungeon plan composition (planDungeonFromSelf): ap:tour only around the main-thread fallback, call-time capture, isStale to both', () => {
  const stepClock = () => { let t = 0; return () => (t += 1); };
  const SELF = { cell: 0x01d20105, x: 1, y: 2, z: 3 };

  function setup(opts: { spans?: Parameters<typeof createApSpans>[0]; noSpans?: boolean; isStale?: () => boolean } = {}) {
    const measures: string[] = [];
    const spans = opts.noSpans ? undefined : createApSpans({ now: stepClock(), measure: (n) => { measures.push(n); }, yieldFrame: async () => {}, ...(opts.spans ?? { enabled: true }) });
    const { client, workers } = make();
    const self = { ...SELF };
    const portalCalls: number[] = [];
    const planLocal = vi.fn(async (_cell: number, _start: Vec3, _portals: Vec3[], _stale: (() => boolean) | undefined, yieldFrame: (() => Promise<void>) | undefined): Promise<TourPlan> => {
      await yieldFrame?.(); await yieldFrame?.(); // three slices when a span helper is on
      return LOCAL_PLAN;
    });
    const run = () => planDungeonFromSelf({
      client, spans, isStale: opts.isStale,
      self: () => ({ ...self }), // a fresh object each call, as agentHost.self() gives
      portals: (cell) => { portalCalls.push(cell); return [{ x: portalCalls.length, y: 0, z: 0 }]; },
      planLocal,
    });
    return { run, measures, workers, self, planLocal, portalCalls, client };
  }

  it('spans on, the worker answers: no ap:tour is recorded and the main-thread plan never runs', async () => {
    const h = setup();
    const p = h.run()!;
    const sent = h.workers[0].last('tour') as Extract<PlannerRequest, { type: 'tour' }>;
    expect(sent).toMatchObject({ landblock: 0x01d20000, cell: SELF.cell, start: { x: 1, y: 2, z: 3 }, portals: [{ x: 1, y: 0, z: 0 }] });
    h.workers[0].reply({ type: 'tour', req: sent.req, plan: PLAN });
    expect(await p).toEqual(PLAN);
    expect(h.measures).toEqual([]);
    expect(h.planLocal).not.toHaveBeenCalled();
  });

  it('spans on, the worker fails: ap:tour is recorded once per slice of the fallback, and nothing else', async () => {
    const h = setup();
    const p = h.run()!;
    h.workers[0].onerror?.(new Error('boom'));
    expect(await p).toEqual(LOCAL_PLAN);
    expect(h.planLocal).toHaveBeenCalledTimes(1);
    expect(h.measures).toEqual(['ap:tour', 'ap:tour', 'ap:tour']);
  });

  it('spans off, or no helper: nothing is recorded, and the fallback gets the same arguments with no slice yield', async () => {
    const stale = () => false;
    for (const variant of [{ spans: { enabled: false } }, { noSpans: true }]) {
      const h = setup({ ...variant, isStale: stale });
      const p = h.run()!;
      h.workers[0].onerror?.(new Error('boom'));
      expect(await p).toEqual(LOCAL_PLAN);
      expect(h.measures).toEqual([]);
      expect(h.planLocal).toHaveBeenCalledTimes(1);
      expect(h.planLocal.mock.calls[0]).toEqual([SELF.cell, { x: 1, y: 2, z: 3 }, [{ x: 1, y: 0, z: 0 }], stale, undefined]);
      expect(h.planLocal.mock.calls[0][3]).toBe(stale);
    }
  });

  it('the start and the portals are captured when the plan is asked for: a fallback a timeout later plans from them, not from where the character is by then', async () => {
    const h = setup({ spans: { enabled: false } });
    const p = h.run()!;
    h.self.x = 99; h.self.cell = 0x02d20105; // the character has moved on (and into another dungeon) by the time the worker fails
    h.workers[0].onerror?.(new Error('boom'));
    await p;
    expect(h.planLocal.mock.calls[0].slice(0, 3)).toEqual([SELF.cell, { x: 1, y: 2, z: 3 }, [{ x: 1, y: 0, z: 0 }]]);
    expect(h.portalCalls).toEqual([SELF.cell]); // read once, at the call
  });

  it('isStale reaches the worker path (a stale plan is cancelled, not used) and the fallback; with no character nothing is asked for', async () => {
    let stale = false;
    const h = setup({ isStale: () => stale });
    const p = track(h.run()!);
    stale = true;
    h.workers[0].reply({ type: 'tour', req: h.workers[0].last('tour').req, plan: PLAN });
    expect(h.workers[0].last('cancel')).toBeDefined(); // the worker path saw the stale flag
    await p.settled();
    expect(p.results).toEqual([{ ok: true, v: { refused: AUTO_COPY.patrolTourIncomplete } }]); // dropped, not the worker's plan
    // No character: null, no request.
    const none = planDungeonFromSelf({ client: h.client, self: () => null, portals: () => [], planLocal: async () => LOCAL_PLAN });
    expect(none).toBeNull();
    expect(h.workers[0].posted.filter((m) => m.type === 'tour')).toHaveLength(1);
  });
});

describe('the controller with a plan that comes from the worker', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  type Zone = 'outside' | 'inside' | 'unknown';
  function setup() {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    const said: string[] = [];
    let zone: Zone = 'outside';
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const w = make();
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone,
      engage: () => true, say: (l) => { said.push(l); }, now: () => 0,
      // main.ts's wiring: the plan through the planner client, the main-thread build as the fallback.
      patrolPlan: async (isStale) => planDungeonPatrol(w.client, { cell: TOUR.cell, start: TOUR.start, portals: [] }, isStale, async () => LOCAL_PLAN),
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    const answer = () => w.workers[0].reply({ type: 'tour', req: w.workers[0].last('tour').req, plan: PLAN_REAL });
    return { api, c, said, calls, w, setZone: (z: Zone) => { zone = z; }, answer };
  }
  // A real tour plan (the route the controller will start), from a hand-built graph.
  const PLAN_REAL: TourPlan = (() => {
    const lb = 0x01d20000;
    const cell = (n: number) => (lb | (0x100 + n)) >>> 0;
    const sq = (x0: number, y0: number, s: number) => ({ pts: [{ x: x0, y: y0, z: 0 }, { x: x0 + s, y: y0, z: 0 }, { x: x0 + s, y: y0 + s, z: 0 }, { x: x0, y: y0 + s, z: 0 }], n: { x: 0, y: 0, z: 1 }, d: 0 });
    const door = (a: number, b: number, x: number) => [{ a, b, at: { x, y: 5, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom: 0 }, { a: b, b: a, at: { x, y: 5, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 }];
    const doors = new Map<number, ReturnType<typeof door>>();
    const floors = new Map<number, ReturnType<typeof sq>[]>();
    const centers = new Map<number, Vec3>();
    const N = 6;
    for (let i = 0; i < N; i++) { doors.set(cell(i), []); floors.set(cell(i), [sq(i * 20, 0, 20)]); centers.set(cell(i), { x: i * 20 + 10, y: 5, z: 1 }); }
    for (let i = 1; i < N; i++) { const [a, b] = door(cell(i - 1), cell(i), i * 20); doors.get(cell(i - 1))!.push(a); doors.get(cell(i))!.push(b); }
    const g = { landblock: lb, doors, floors, centers, complete: true } as never;
    const plan = dungeonPatrolPlan(g, cell(0), { x: 10, y: 5, z: 0 }, []);
    if (!('route' in plan)) throw new Error('fixture tour refused');
    return plan;
  })();

  it('the plan resolves after the Thread zone went inside (a server update the controller was told of): nothing starts', async () => {
    const { api, c, said, calls, answer } = setup();
    const on = c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: true });
    c.onThreadState('inside'); // stops the run: the generation moves on
    expect(c.state).toEqual({ fight: false, patrol: false });
    answer();
    await on;
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('the zone turns inside without the controller being told: the check after the await still refuses to start', async () => {
    const { api, c, said, calls, setZone, answer } = setup();
    const on = c.setPatrol(true);
    setZone('inside');
    answer();
    await on;
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
    expect(said).toEqual([AUTO_COPY.thread]); // the controller's own check after the await said why
  });

  it('a turn-off while the plan is pending: nothing starts when it arrives', async () => {
    const { api, c, calls, answer } = setup();
    const on = c.setPatrol(true);
    c.stop('player');
    answer();
    await on;
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
  });

  it('the session ending (logout) disposes the worker and nothing starts', async () => {
    const { api, c, calls, w } = setup();
    const on = c.setPatrol(true);
    c.sessionEnded();
    w.client.dispose();
    await on;
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
    expect(w.workers[0].terminated).toBe(1);
  });

  it('control: the same plan with the zone outside and no stop starts Patrol (the checks above are what stops it)', async () => {
    const { api, c, calls, answer } = setup();
    const on = c.setPatrol(true);
    answer();
    await on;
    expect(c.state).toEqual({ fight: true, patrol: true });
    expect(api.routine.loadedProfile).not.toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    await c.setFight(false);
  });

  it('a worker that fails while the plan is pending: the main-thread plan starts the run', async () => {
    const { api, c, w, calls } = setup();
    const on = c.setPatrol(true);
    w.workers[0].onerror?.({});
    await on;
    // The fallback here is a refusal (LOCAL_PLAN): it fights without a route - the point is that the request settled.
    expect(c.state).toEqual({ fight: true, patrol: false });
    expect(api.routine.loadedProfile?.navRoute).toBeUndefined();
    expect(calls).toEqual([]);
    await c.setFight(false);
  });
});

describe('the route ribbon with the worker', () => {
  const ctx = { inDungeon: true, lbX: 0, lbY: 0, offX: 0, offY: 0, feetY: 0, groundY: () => 0 };
  const route: RoutePoint[] = [{ x: 10, y: 0, z: 10 }, { x: 40, y: 0, z: 10 }, { x: 40, y: 0, z: 40 }];
  const sink = () => ({ ribbonBuffers: new RibbonBuffers(), showRibbon: vi.fn() });
  const input = (over: Record<string, unknown> = {}) => ({
    route, next: 1, inDungeon: true, dungeonCellId: 0x01d20105, ctx, feetX: 12, feetY: 0, feetZ: 10, graph: () => { throw new Error('the graph must not be built here'); }, now: 0, ...over,
  });
  const polylines = () => route.map((a, i) => { const b = route[(i + 1) % route.length]; return new Float64Array([a.x, 1, a.z, (a.x + b.x) / 2, 1, (a.z + b.z) / 2 + 1, b.x, 1, b.z]); });

  it('straight placeholder legs at once, the worker\'s polylines when they land; the graph is not built on the main thread', async () => {
    const planner = new RoutePathPlanner();
    let resolve!: (a: { legs: Float64Array[] }) => void;
    const legs = vi.fn(() => new Promise<{ legs: Float64Array[] }>((r) => { resolve = r; }));
    const remote = { available: () => true, legs };
    const s = sink();
    const v1 = updatePatrolRibbon(planner, s, input({ remote }));
    expect(legs).toHaveBeenCalledTimes(1);
    const call0 = legs.mock.calls[0] as unknown as unknown[];
    expect(call0[0]).toEqual({ landblock: 0x01d20000, lbX: 0, lbY: 0, points: route });
    expect(typeof call0[1]).toBe('function'); // the superseded check
    expect(planner.legs.every((l) => l && l.length > 0)).toBe(true); // placeholders: straight lines
    expect(planner.legs[0]).toEqual(straightLeg(route[0], route[1]));
    expect(v1).toBeGreaterThan(0); // something is drawn at once
    updatePatrolRibbon(planner, s, input({ remote, now: 250 }));
    expect(legs).toHaveBeenCalledTimes(1); // asked once for the route
    const answer = polylines();
    resolve({ legs: answer });
    await Promise.resolve(); await Promise.resolve();
    expect(planner.legs).toEqual(answer);
    updatePatrolRibbon(planner, s, input({ remote, now: 500 }));
    expect(legs).toHaveBeenCalledTimes(1);
    expect(planner.legs).toEqual(answer); // kept
  });

  it('a new route asks again; an answer for the old route is ignored', async () => {
    const planner = new RoutePathPlanner();
    const resolvers: Array<(a: { legs: Float64Array[] }) => void> = [];
    const remote = { available: () => true, legs: vi.fn(() => new Promise<{ legs: Float64Array[] }>((r) => { resolvers.push(r); })) };
    updatePatrolRibbon(planner, sink(), input({ remote }));
    const route2: RoutePoint[] = [{ x: 10, y: 0, z: 10 }, { x: 60, y: 0, z: 10 }];
    updatePatrolRibbon(planner, sink(), input({ remote, route: route2, now: 250 }));
    expect(remote.legs).toHaveBeenCalledTimes(2);
    resolvers[0]({ legs: polylines() }); // the old route's answer
    await Promise.resolve(); await Promise.resolve();
    expect(planner.legs).toHaveLength(2);
    expect(planner.legs[0]).toEqual(straightLeg(route2[0], route2[1])); // still the new route's placeholders
  });

  it('the legs request is superseded once a new route is set, and once the route is planned here', async () => {
    const planner = new RoutePathPlanner();
    const stales: Array<() => boolean> = [];
    const remote = { available: () => true, legs: vi.fn((_a: unknown, isStale?: () => boolean) => { stales.push(isStale!); return new Promise<null>(() => {}); }) };
    updatePatrolRibbon(planner, sink(), input({ remote }));
    expect(stales[0]()).toBe(false);
    updatePatrolRibbon(planner, sink(), input({ remote, route: [{ x: 10, y: 0, z: 10 }, { x: 60, y: 0, z: 10 }], now: 250 }));
    expect(stales[0]()).toBe(true); // the old route's request
    expect(stales[1]()).toBe(false); // the new one
  });

  it('routePath re-exports legPlan\'s functions and constants (one implementation of the leg planning)', async () => {
    const lp = await import('../packages/renderer/src/dreamweave/autoplay/legPlan.ts');
    const rp = await import('../packages/renderer/src/dreamweave/autoplay/routePath.ts');
    for (const k of ['straightLeg', 'dungeonLeg', 'cellGraphLegDeps', 'LEG_SAMPLE_M', 'LEG_MAX_SAMPLES'] as const) expect(rp[k], k).toBe(lp[k]);
  });

  it('notReady: asks again only after GRAPH_RETRY_MS', async () => {
    const planner = new RoutePathPlanner();
    const legs = vi.fn(async () => ({ notReady: true as const }));
    const remote = { available: () => true, legs };
    updatePatrolRibbon(planner, sink(), input({ remote, now: 0 }));
    await Promise.resolve(); await Promise.resolve();
    updatePatrolRibbon(planner, sink(), input({ remote, now: GRAPH_RETRY_MS - 1 }));
    expect(legs).toHaveBeenCalledTimes(1);
    updatePatrolRibbon(planner, sink(), input({ remote, now: GRAPH_RETRY_MS + 1 }));
    expect(legs).toHaveBeenCalledTimes(2);
  });

  it('a worker that is gone (null answer, then available() false): the route is planned locally, as before', async () => {
    const planner = new RoutePathPlanner();
    let up = true;
    const remote = { available: () => up, legs: vi.fn(async () => { up = false; return null; }) };
    const graph = vi.fn(() => null);
    updatePatrolRibbon(planner, sink(), input({ remote, graph }));
    await Promise.resolve(); await Promise.resolve();
    expect(graph).not.toHaveBeenCalled();
    updatePatrolRibbon(planner, sink(), input({ remote, graph, now: 250 }));
    expect(graph).toHaveBeenCalledTimes(1); // the local path asked main's graph (none yet: it retries later, as it always did)
    expect(remote.legs).toHaveBeenCalledTimes(1);
  });

  it('outdoors, and with no remote, nothing changes: straight legs / the local planner', () => {
    const p1 = new RoutePathPlanner();
    const remote = { available: () => true, legs: vi.fn(async () => null) };
    updatePatrolRibbon(p1, sink(), input({ remote, inDungeon: false, ctx: { ...ctx, inDungeon: false } }));
    expect(remote.legs).not.toHaveBeenCalled();
    expect(p1.legs[0]).toEqual(straightLeg(route[0], route[1]));
    const p2 = new RoutePathPlanner();
    const graph = vi.fn(() => null);
    updatePatrolRibbon(p2, sink(), input({ graph }));
    expect(graph).toHaveBeenCalledTimes(1);
  });
});

