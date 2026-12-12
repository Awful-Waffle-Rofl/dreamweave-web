/**
 * DreamWeave fork, local dat streaming: EnvCell consumers read a cell that is not loaded yet as "not yet", never "absent"
 * (dreamweave/streaming/cellResidency.ts; docs/dat-streaming.md section 6.10).
 *
 * The fake store below behaves like the real streamed stores: `getFileData` answers null for a cell the dat HAS but that is
 * not resident (counted as a miss), `request` resolves true once the landblock's bundle has arrived and false at once for a
 * cell the dat lacks. A test lets the cells arrive later, with `arrive()`.
 *
 * - The planning worker's `need` (plannerClient.answerNeed over plannerWiring.datsOf): the answer waits for the cells and then
 *   carries their bytes; only a cell the dat lacks is answered null. Whole dats (no store): answered at once, as before.
 * - The agent's cell graph (graphFor / graphForReady): an incomplete graph is not kept and starts the cells loading, the
 *   async caller waits and gets the whole graph, a route over it is then found; without a store nothing changes.
 * - The read-once lookups (readRetryingOnArrival): a read that missed is repeated after the arrival, one that did not never is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRouteViaOutside, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { PlannerClient, type PlannerWorkerLike } from '../packages/renderer/src/dreamweave/autoplay/planner/plannerClient.ts';
import { datsOf } from '../packages/renderer/src/dreamweave/autoplay/planner/plannerWiring.ts';
import type { PlannerReply, PlannerRequest } from '../packages/renderer/src/dreamweave/autoplay/planner/protocol.ts';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import {
  ensureEnvCells, ensureLandblockCells, graphFor, graphForReady, isEnvCellId, kickLandblockCells, readRetryingOnArrival,
} from '../packages/renderer/src/dreamweave/streaming/cellResidency.ts';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMiss, noteDatMissResolved } from '../packages/dat-parser/src/streaming/DatMiss.ts';
import { cellOf, fakeBytes, smallGraph } from './_harness/plannerFakeGraph.ts';

const LB = 0x01d20000;
const CELLS = [0, 1, 2, 3, 4, 5].map((n) => cellOf(LB, n));

/** A streamed cell dat: what the dat holds, what is resident, and a bundle that lands when `arrive()` runs. */
class FakeStreamedCells {
  readonly inDat = new Map<number, ArrayBuffer>();
  readonly resident = new Map<number, ArrayBuffer>();
  misses = 0;
  requests: number[] = [];
  failRequests = false;
  private waiting: Array<{ lb: number; done: () => void }> = [];
  constructor(ids: readonly number[]) { for (const id of ids) this.inDat.set(id >>> 0, fakeBytes(id)); }
  getFileData(id: number): ArrayBuffer | null {
    id >>>= 0;
    const r = this.resident.get(id);
    if (r) return r;
    if (this.inDat.has(id)) this.misses++;
    return null;
  }
  request(_dat: string, id: number): Promise<boolean> {
    id >>>= 0;
    this.requests.push(id);
    if (this.failRequests) return Promise.reject(new Error('store failed'));
    if (this.resident.has(id)) return Promise.resolve(true);
    if (!this.inDat.has(id)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => { this.waiting.push({ lb: id >>> 16, done: () => resolve(this.resident.has(id)) }); });
  }
  /** The bundles asked for land: every cell of those landblocks becomes resident, and the waiters run. */
  arrive(): void {
    const w = this.waiting; this.waiting = [];
    for (const { lb } of w) for (const [id, b] of this.inDat) if (id >>> 16 === lb) this.resident.set(id, b);
    for (const x of w) x.done();
  }
  get pending(): number { return this.waiting.length; }
}

const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r)); };

class FakeWorker implements PlannerWorkerLike {
  posted: PlannerRequest[] = [];
  onmessage: PlannerWorkerLike['onmessage'] = null;
  onerror: PlannerWorkerLike['onerror'] = null;
  onmessageerror: PlannerWorkerLike['onmessageerror'] = null;
  terminated = 0;
  postMessage(m: PlannerRequest): void { this.posted.push(structuredClone(m)); }
  terminate(): void { this.terminated++; }
  reply(m: PlannerReply): void { this.onmessage?.({ data: m }); }
  of<T extends PlannerRequest['type']>(type: T): Array<Extract<PlannerRequest, { type: T }>> { return this.posted.filter((p) => p.type === type) as never; }
}

beforeEach(() => setEdition({ edition: 'dreamweave', features: { automation: false } }));
afterEach(() => { resetEdition(); vi.useRealTimers(); });

describe('the planning worker\'s need is answered with the cells, not with "not loaded yet" as absent', () => {
  const TOUR = { landblock: LB, cell: CELLS[0], start: { x: 1, y: 2, z: 3 }, portals: [] };
  const ABSENT = cellOf(LB, 40); // a cell number the dat does not have

  function startTour(dats: ReturnType<typeof datsOf>) {
    const w = new FakeWorker();
    const client = new PlannerClient({ makeWorker: () => w, dats, landHeightTable: () => null, yieldFrame: async () => {}, timeoutMs: 600_000 });
    const answer = client.tour(TOUR, async () => ({ refused: 'LOCAL' }));
    const req = w.of('tour')[0].req;
    return { w, client, answer, req };
  }
  const portalNone = { getFileData: () => null };

  it('a streamed store: no bytes go out while the cells are in flight; after the arrival they carry the cells, and only the cell the dat lacks is null', async () => {
    const store = new FakeStreamedCells([CELLS[0], CELLS[1], CELLS[2]]);
    const { w, client, req } = startTour(datsOf(store, portalNone, store));
    w.reply({ type: 'need', req, cell: [CELLS[0], CELLS[1], ABSENT], portal: [] });
    await flush();
    expect(w.of('bytes')).toHaveLength(0); // not answered "absent": the answer waits
    expect(store.pending).toBeGreaterThan(0);
    store.arrive();
    await flush();
    const bytes = w.of('bytes');
    expect(bytes).toHaveLength(1);
    expect(bytes[0].last).toBe(true);
    const got = new Map(bytes[0].cell.map(([id, b]) => [id, b]));
    expect(got.get(CELLS[0])?.byteLength).toBe(4);
    expect(got.get(CELLS[1])?.byteLength).toBe(4);
    expect(got.has(ABSENT) && got.get(ABSENT) === null).toBe(true); // absent in the dat: reported absent
    client.dispose();
  });

  it('a request settled while its cells were loading gets no bytes posted', async () => {
    const store = new FakeStreamedCells([CELLS[0]]);
    const { w, client, req } = startTour(datsOf(store, portalNone, store));
    w.reply({ type: 'need', req, cell: [CELLS[0]], portal: [] });
    await flush();
    client.dispose();
    store.arrive();
    await flush();
    expect(w.of('bytes')).toHaveLength(0);
  });

  it('a store that fails does not reject the need: the answer is the read as it stood', async () => {
    const store = new FakeStreamedCells([CELLS[0]]);
    store.failRequests = true;
    const { w, client, req } = startTour(datsOf(store, portalNone, store));
    w.reply({ type: 'need', req, cell: [CELLS[0]], portal: [] });
    await flush();
    expect(w.of('bytes')).toHaveLength(1);
    expect(w.terminated).toBe(0); // no failure path taken for a store error
    client.dispose();
  });

  it('whole dats (no store): the need is answered at once from the reads, requesting nothing', async () => {
    const store = new FakeStreamedCells([CELLS[0]]);
    store.resident.set(CELLS[0], fakeBytes(CELLS[0])); // a whole dat: every file is readable
    const dats = datsOf(store, portalNone);
    expect(dats.ready).toBeUndefined();
    const { w, client, req } = startTour(dats);
    w.reply({ type: 'need', req, cell: [CELLS[0], ABSENT], portal: [] });
    await flush();
    expect(w.of('bytes')).toHaveLength(1);
    expect(store.requests).toHaveLength(0);
    const got = new Map(w.of('bytes')[0].cell);
    expect(got.get(CELLS[0])?.byteLength).toBe(4);
    expect(got.get(ABSENT)).toBeNull();
    client.dispose();
  });
});

describe('ensureEnvCells / ensureLandblockCells', () => {
  it('waits for the arrival, requests only EnvCell ids, and treats a cell the dat lacks as done', async () => {
    const store = new FakeStreamedCells([CELLS[0], CELLS[1]]);
    let done = false;
    const p = ensureEnvCells(store, [CELLS[0], (LB | 0xffff) >>> 0, (LB | 0xfffe) >>> 0, cellOf(LB, 30)]).then(() => { done = true; });
    await flush();
    expect(done).toBe(false);
    expect(store.requests.sort()).toEqual([CELLS[0], cellOf(LB, 30)].sort()); // terrain and LandblockInfo are never requested
    store.arrive();
    await p;
    expect(done).toBe(true);
    expect(store.resident.has(CELLS[1])).toBe(true); // the bundle brought its siblings
  });

  it('isEnvCellId: cells from 0x0100 up to 0xFFFD only', () => {
    expect([0x00ff, 0x0100, 0xfffd, 0xfffe, 0xffff].map((low) => isEnvCellId((LB | low) >>> 0))).toEqual([false, true, true, false, false]);
  });

  it('never rejects, and ensureLandblockCells asks for the landblock\'s first cell', async () => {
    const store = new FakeStreamedCells([CELLS[0]]);
    store.failRequests = true;
    await expect(ensureLandblockCells(store, (LB | 0x0123) >>> 0)).resolves.toBeUndefined();
    expect(store.requests).toEqual([CELLS[0]]);
  });
});

/** A graph builder over the fake dat: only the corridor cells that are resident are in it, and it is complete when all six are. */
function builder(store: FakeStreamedCells) {
  const calls: number[] = [];
  const build = (lb: number): CellGraph => {
    calls.push(lb);
    const g = smallGraph(lb);
    let complete = true;
    for (const c of CELLS) {
      if (store.getFileData(c)) continue;
      complete = false;
      g.doors.delete(c); g.floors?.delete(c); g.centers?.delete(c);
    }
    for (const [c, ds] of g.doors) g.doors.set(c, ds.filter((d) => g.doors.has(d.b)));
    g.complete = complete;
    return g;
  };
  return { build, calls };
}
const routeAcross = (g: CellGraph) => findRouteViaOutside(g, CELLS[0], { x: 5, y: 5, z: 1 }, CELLS[5], { x: 105, y: 5, z: 1 });

describe('the agent\'s cell graph', () => {
  it('graphFor: an incomplete graph is not kept and starts the cells loading; after the arrival the next call is whole, routes, and is kept', async () => {
    const store = new FakeStreamedCells(CELLS); // the dat has all six cells, none resident yet
    const cache = new Map<number, CellGraph>();
    const { build, calls } = builder(store);
    const first = graphFor(cache, CELLS[0], build, (lb) => kickLandblockCells(store, lb));
    expect(first.complete).toBe(false);
    expect(routeAcross(first)).toBeNull(); // the half graph has no route: that answer is "not yet"
    expect(cache.size).toBe(0);
    expect(store.requests).toEqual([CELLS[0]]); // the landblock's cells were asked for
    const second = graphFor(cache, CELLS[0], build, (lb) => kickLandblockCells(store, lb));
    expect(second.complete).toBe(false); // still in flight: still not kept
    expect(cache.size).toBe(0);
    store.arrive();
    await flush();
    const third = graphFor(cache, CELLS[0], build, (lb) => kickLandblockCells(store, lb));
    expect(third.complete).toBe(true);
    expect(routeAcross(third)).not.toBeNull();
    expect(cache.get(LB)).toBe(third);
    const n = calls.length;
    expect(graphFor(cache, CELLS[3], build)).toBe(third); // kept: not built again
    expect(calls).toHaveLength(n);
  });

  it('graphForReady: waits for the cells when the first build is incomplete, then answers the whole graph', async () => {
    const store = new FakeStreamedCells(CELLS);
    const cache = new Map<number, CellGraph>();
    const { build } = builder(store);
    let got: CellGraph | null = null;
    const p = graphForReady(cache, CELLS[0], build, store).then((g) => { got = g; });
    await flush();
    expect(got).toBeNull(); // waiting, not answering a half graph
    store.arrive();
    await p;
    expect(got!.complete).toBe(true);
    expect(routeAcross(got!)).not.toBeNull();
    expect(cache.get(LB)).toBe(got);
  });

  it('graphForReady without a store (whole dats): the first build is the answer, nothing is requested', async () => {
    const store = new FakeStreamedCells(CELLS.slice(0, 3)); // a graph that is incomplete for good: the dat lacks cells 3..5
    for (const c of CELLS.slice(0, 3)) store.resident.set(c, fakeBytes(c));
    const cache = new Map<number, CellGraph>();
    const { build, calls } = builder(store);
    const g = await graphForReady(cache, CELLS[0], build, null);
    expect(g.complete).toBe(false);
    expect(calls).toHaveLength(1);
    expect(store.requests).toHaveLength(0);
  });

  it('graphFor without a hook behaves as the host wrapper did: complete graphs kept, incomplete ones rebuilt every call', () => {
    const store = new FakeStreamedCells(CELLS);
    const cache = new Map<number, CellGraph>();
    const { build, calls } = builder(store);
    graphFor(cache, CELLS[0], build);
    graphFor(cache, CELLS[0], build);
    expect(calls).toHaveLength(2);
    expect(cache.size).toBe(0);
    for (const c of CELLS) store.resident.set(c, fakeBytes(c));
    graphFor(cache, CELLS[0], build);
    graphFor(cache, CELLS[0], build);
    expect(calls).toHaveLength(3);
    expect(cache.size).toBe(1);
  });
});

describe('readRetryingOnArrival: a lookup kept until its key changes is repeated after what it missed arrives', () => {
  it('a read that missed retries once after the arrival; a read that did not miss never retries', () => {
    vi.useFakeTimers();
    const retry = vi.fn();
    expect(readRetryingOnArrival(() => { noteDatMiss(); return null; }, retry)).toBeNull();
    expect(retry).not.toHaveBeenCalled(); // not before the file lands
    noteDatMissResolved();
    vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
    expect(retry).toHaveBeenCalledTimes(1);
    noteDatMissResolved();
    vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
    expect(retry).toHaveBeenCalledTimes(1); // one retry per miss

    const quiet = vi.fn();
    expect(readRetryingOnArrival(() => 7, quiet)).toBe(7);
    noteDatMissResolved();
    vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
    expect(quiet).not.toHaveBeenCalled();
  });

  it('the per-cell-change lookup shape of main.ts: a PVS read that missed is recomputed after the arrival and is then whole; one that still misses retries again', () => {
    vi.useFakeTimers();
    const store = new FakeStreamedCells([CELLS[0]]);
    const visibleOf = (id: number): number[] | null => (store.getFileData(id) ? [CELLS[1], CELLS[2]] : null);
    // The memo main.ts keeps: the cell the PVS was applied for (-1: none), recomputed when the cell changes or a retry clears it.
    let applied = -1;
    let pvs: number[] = [];
    const frame = (cell: number): void => {
      if (cell === applied) return;
      applied = cell;
      pvs = [cell];
      const visible = readRetryingOnArrival(() => visibleOf(cell), () => { applied = -1; });
      if (visible) pvs.push(...visible);
    };
    // The store notes the miss the way the real one does (noteMiss), and announces the arrival.
    const realGet = store.getFileData.bind(store);
    store.getFileData = (id: number) => { const r = realGet(id); if (!r && store.inDat.has(id >>> 0)) noteDatMiss(); return r; };
    frame(CELLS[0]);
    expect(pvs).toEqual([CELLS[0]]); // missed: own cell only, for now
    frame(CELLS[0]);
    expect(pvs).toEqual([CELLS[0]]); // nothing arrived: not recomputed every frame
    store.resident.set(CELLS[0], fakeBytes(CELLS[0]));
    noteDatMissResolved();
    vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
    frame(CELLS[0]);
    expect(pvs).toEqual([CELLS[0], CELLS[1], CELLS[2]]); // recomputed after the arrival, whole now
    // A cell that arrives and still misses another file asks again after the next arrival.
    store.resident.delete(CELLS[0]);
    applied = -1;
    frame(CELLS[0]);
    expect(pvs).toEqual([CELLS[0]]);
    store.resident.set(CELLS[0], fakeBytes(CELLS[0]));
    noteDatMissResolved();
    vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
    frame(CELLS[0]);
    expect(pvs).toEqual([CELLS[0], CELLS[1], CELLS[2]]);
  });
});
