/**
 * DreamWeave fork, auto-play planning worker: everything the worker does, behind an injectable scope (planner.worker.ts only
 * calls startPlannerWorker(self)), so a test drives the same code in-process with a fake scope.
 *
 * It computes data and returns it: no socket, no AgentApi, no way to act. Three jobs, each the main thread's own function over
 * the same inputs:
 *  - the cell graph (cellPath.loadCellGraph, injectable for tests), kept per landblock in a small LRU;
 *  - Patrol's dungeon tour (dungeonTour.dungeonPatrolPlan);
 *  - the route ribbon's legs (legPlan.dungeonLeg over cellPath.findRouteViaOutside).
 *
 * Dat bytes by miss and retry. The worker holds no dat file. The graph loader runs over a source that answers from a Map; a file it
 * does not hold is a miss: the read answers null (the graph then comes out `complete: false`, which cellPath already treats as
 * "try again") and the id is recorded. The worker asks the page for the recorded ids (`need`), the page answers with copies
 * (`bytes`, in one or more slices, the last marked `last`), and the graph is built again, until it is complete. A file the page does
 * not have is answered null and is not asked for twice, so a graph with a genuinely absent file ends incomplete, as it does on the
 * main thread. Each round reaches one dependency level deeper (info, cells, environments and setups, gfxobjs), so a graph takes a
 * handful of rounds; MAX_FETCH_ROUNDS bounds it, and past it the requests waiting on the build FAIL (the page plans them on the
 * main thread).
 *
 * A `tour` marked `handOff` also posts the complete graph itself (protocol.ts), once per such request, ahead of the tour reply.
 *
 * One build per landblock at a time: requests for a landblock whose graph is being built join that build, so one set of rounds
 * serves them all. The `need` of a build goes out under the id of one waiting request (its owner); if the owner is cancelled while
 * others still wait, the build moves to another waiter and asks again for what is still missing. A build nobody waits for any more stops.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { loadCellGraph, type CellGraph, type CellGraphOptions } from '../../../agent/cellPath.js';
import { dungeonPatrolPlan } from '../dungeonTour.js';
import { cellGraphLegDeps, dungeonLeg } from '../legPlan.js';
import { MAX_FETCH_ROUNDS, type PlannerPoint, type PlannerReply, type PlannerRequest } from './protocol.js';

export { MAX_FETCH_ROUNDS };
/** Landblocks whose graph the worker keeps (least recently used out first). */
export const GRAPH_LRU = 3;

/** The slice of a worker's global scope the core uses. */
export interface PlannerScope {
  postMessage(msg: PlannerReply, transfer?: Transferable[]): void;
  onmessage: ((e: { data: PlannerRequest }) => void) | null;
}

/** The graph loader: cellPath.loadCellGraph's signature (tests inject one that reports scripted misses). */
export type GraphLoader = (cellDat: DatDatabase, portalDat: DatDatabase, landblock: number, opts?: CellGraphOptions) => CellGraph;

export interface PlannerCoreOptions {
  /** Default MAX_FETCH_ROUNDS. */
  maxRounds?: number;
  /** Default cellPath.loadCellGraph. */
  loadGraph?: GraphLoader;
}

/** The bytes the page answered with, by dat. */
type Answered = Map<number, ArrayBuffer | null>;

/** A request the page stopped waiting for. */
class Cancelled extends Error {}

/** One graph build in progress, shared by every request waiting on its landblock. */
interface Build {
  lb: number;
  /** The requests waiting on this build, in arrival order; the first is the owner (its id carries the `need`). */
  waiters: Set<number>;
  owner: number;
  cell: Answered;
  portal: Answered;
  /** The round waiting for bytes: the ids it asked for, and how to end it. */
  round: { cell: Set<number>; portal: Set<number>; resolve(): void; reject(e: Error): void } | null;
  promise: Promise<CellGraph>;
}

export class PlannerCore {
  private landHeightTable: Float32Array | undefined;
  private readonly graphs = new Map<number, CellGraph>();
  private readonly builds = new Map<number, Build>();
  /** Owner request id to its build (a `bytes` message names the owner). */
  private readonly byOwner = new Map<number, Build>();
  /** Requests being answered now, and those of them the page has since cancelled. */
  private readonly active = new Set<number>();
  private readonly cancelled = new Set<number>();
  /** Ends a request's wait on a build when it is cancelled. */
  private readonly onCancel = new Map<number, () => void>();
  private readonly maxRounds: number;
  private readonly loadGraph: GraphLoader;

  constructor(private readonly scope: PlannerScope, opts: PlannerCoreOptions = {}) {
    this.maxRounds = opts.maxRounds ?? MAX_FETCH_ROUNDS;
    this.loadGraph = opts.loadGraph ?? loadCellGraph;
  }

  /** The landblocks whose graph is kept now (oldest first); for tests. */
  keptLandblocks(): number[] { return [...this.graphs.keys()]; }

  /** The request ids a `bytes` message would be credited to now (one per build in progress); for tests: empty when no build is. */
  ownedRequests(): number[] { return [...this.byOwner.keys()]; }

  /** The landblocks being built now; for tests. */
  buildingLandblocks(): number[] { return [...this.builds.keys()]; }

  handle(msg: PlannerRequest): void {
    switch (msg.type) {
      case 'init': this.landHeightTable = msg.landHeightTable ?? undefined; return;
      case 'bytes': this.onBytes(msg); return;
      case 'cancel': this.cancel(msg.req); return;
      case 'tour': void this.answer(msg.req, () => this.tour(msg)); return;
      case 'legs': void this.answer(msg.req, () => this.legs(msg)); return;
    }
  }

  /** Runs one request; its reply goes out only if the page still waits, and an exception becomes `failed`. */
  private async answer(req: number, run: () => Promise<{ reply: PlannerReply; transfer?: Transferable[] }>): Promise<void> {
    this.active.add(req);
    try {
      const out = await run();
      if (!this.cancelled.has(req)) this.scope.postMessage(out.reply, out.transfer);
    } catch (err) {
      if (err instanceof Cancelled) return;
      this.scope.postMessage({ type: 'failed', req, message: err instanceof Error ? err.message : String(err) });
    } finally {
      this.active.delete(req);
      this.cancelled.delete(req);
      this.onCancel.delete(req);
    }
  }

  private async tour(m: Extract<PlannerRequest, { type: 'tour' }>): Promise<{ reply: PlannerReply }> {
    const g = await this.graphFor(m.req, m.landblock);
    // The hand-off goes out BEFORE the tour reply (one port: the page sees them in this order), and never for an incomplete graph.
    // (A request cancelled while its graph was being built never gets here: the wait for the graph ends with Cancelled.) The page asks
    // only for a landblock it holds no graph of, and not twice at once.
    if (m.handOff && g.complete !== false) this.scope.postMessage({ type: 'graph', req: m.req, landblock: g.landblock, graph: g });
    return { reply: { type: 'tour', req: m.req, plan: dungeonPatrolPlan(g, m.cell, m.start, m.portals) } };
  }

  private async legs(m: Extract<PlannerRequest, { type: 'legs' }>): Promise<{ reply: PlannerReply; transfer?: Transferable[] }> {
    const g = await this.graphFor(m.req, m.landblock);
    if (g.complete === false) return { reply: { type: 'legs', req: m.req, polylines: null } };
    const deps = cellGraphLegDeps(g);
    const n = m.points.length;
    const polylines: Float64Array[] = [];
    for (let i = 0; i < n; i++) polylines.push(dungeonLeg(m.points[i] as PlannerPoint, m.points[(i + 1) % n] as PlannerPoint, { lbX: m.lbX, lbY: m.lbY, deps }));
    // The polylines are the worker's own arrays (never a buffer the page sent), so handing them over is safe.
    return { reply: { type: 'legs', req: m.req, polylines }, transfer: polylines.map((p) => p.buffer) };
  }

  // ------------------------------------------------------------------------------------------------ cancel

  private cancel(req: number): void {
    if (!this.active.has(req)) return;
    this.cancelled.add(req);
    this.onCancel.get(req)?.();
    for (const b of [...this.builds.values()]) {
      if (!b.waiters.delete(req)) continue;
      if (!b.waiters.size) {
        // Nobody waits for this build any more: it stops (its loop sees no waiters, or its round ends now).
        this.byOwner.delete(b.owner);
        b.round?.reject(new Cancelled());
      } else if (b.owner === req) {
        this.byOwner.delete(req);
        b.owner = b.waiters.values().next().value as number;
        this.byOwner.set(b.owner, b);
        if (b.round) this.postNeed(b); // the page stops answering a cancelled request: ask again under the new owner
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ the graph

  /**
   * `landblock`'s cell graph for request `req`: the kept one, or the build in progress for it (joined), or a new build by miss and
   * retry. An incomplete graph (a file the page does not have) is returned but not kept, as the main thread's cache does not keep one.
   */
  private graphFor(req: number, landblock: number): Promise<CellGraph> {
    const lb = (landblock & 0xffff0000) >>> 0;
    const kept = this.graphs.get(lb);
    if (kept) { this.graphs.delete(lb); this.graphs.set(lb, kept); return Promise.resolve(kept); }
    let b = this.builds.get(lb);
    if (!b) {
      const nb: Build = { lb, waiters: new Set(), owner: req, cell: new Map(), portal: new Map(), round: null, promise: null as unknown as Promise<CellGraph> };
      nb.promise = this.build(nb);
      // A build that fails or stops with nobody listening must not be an unhandled rejection.
      nb.promise.catch(() => {});
      this.builds.set(lb, nb);
      this.byOwner.set(req, nb);
      b = nb;
    }
    b.waiters.add(req);
    const build = b;
    return new Promise<CellGraph>((resolve, reject) => {
      this.onCancel.set(req, () => reject(new Cancelled()));
      build.promise.then(resolve, reject);
    });
  }

  private async build(b: Build): Promise<CellGraph> {
    try {
      // Let the creator finish registering the build before the first read.
      await Promise.resolve();
      for (let round = 0; ; round++) {
        if (!b.waiters.size) throw new Cancelled();
        const missCell = new Set<number>(), missPortal = new Set<number>();
        const g = this.loadGraph(sourceOver(b.cell, missCell), sourceOver(b.portal, missPortal), b.lb, this.landHeightTable ? { landHeightTable: this.landHeightTable } : {});
        if (g.complete !== false) {
          this.graphs.set(b.lb, g);
          while (this.graphs.size > GRAPH_LRU) this.graphs.delete(this.graphs.keys().next().value as number);
          return g;
        }
        // Incomplete and nothing new to ask for: the page has no such file. The answer is the incomplete graph, as on the main thread.
        if (!missCell.size && !missPortal.size) return g;
        if (round >= this.maxRounds) throw new Error(`planner: graph 0x${b.lb.toString(16)} still incomplete after ${this.maxRounds} rounds`);
        await new Promise<void>((resolve, reject) => {
          b.round = { cell: missCell, portal: missPortal, resolve, reject };
          this.postNeed(b);
        });
        const r = b.round!;
        b.round = null;
        // An id the page left out of its answer counts as absent, so a short answer cannot make the loop ask forever.
        for (const id of r.cell) if (!b.cell.has(id)) b.cell.set(id, null);
        for (const id of r.portal) if (!b.portal.has(id)) b.portal.set(id, null);
      }
    } finally {
      this.builds.delete(b.lb);
      this.byOwner.delete(b.owner);
    }
  }

  /** Asks the page (under the build's owner) for the round's ids not answered yet. */
  private postNeed(b: Build): void {
    const r = b.round;
    if (!r) return;
    this.scope.postMessage({
      type: 'need', req: b.owner,
      cell: [...r.cell].filter((id) => !b.cell.has(id)), portal: [...r.portal].filter((id) => !b.portal.has(id)),
    });
  }

  /** A slice of the page's answer: kept as answered; the round ends at `last`. */
  private onBytes(m: Extract<PlannerRequest, { type: 'bytes' }>): void {
    const b = this.byOwner.get(m.req);
    if (!b || !b.round) return; // stale: nobody waits for it (a cancelled owner's late slice, or a repeat)
    for (const [id, bytes] of m.cell) b.cell.set(id >>> 0, bytes);
    for (const [id, bytes] of m.portal) b.portal.set(id >>> 0, bytes);
    if (m.last) b.round.resolve();
  }
}

/** A DatDatabase-shaped read over answered bytes: the id's bytes, or null with the id recorded when it was never asked for. */
function sourceOver(answered: Answered, misses: Set<number>): DatDatabase {
  return {
    getFileData(id: number): ArrayBuffer | null {
      const key = id >>> 0;
      const v = answered.get(key);
      if (v !== undefined) return v;
      misses.add(key);
      return null;
    },
  } as unknown as DatDatabase;
}

/** Starts the planning worker on `scope`: the core and its message handler. */
export function startPlannerWorker(scope: PlannerScope): PlannerCore {
  const core = new PlannerCore(scope);
  scope.onmessage = (e) => core.handle(e.data);
  return core;
}
