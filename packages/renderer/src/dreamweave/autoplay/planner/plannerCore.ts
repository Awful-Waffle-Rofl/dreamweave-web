/**
 * DreamWeave fork, auto-play planning worker: everything the worker does, behind an injectable scope (planner.worker.ts only
 * calls startPlannerWorker(self)), so a test drives the same code in-process with a fake scope.
 *
 * It computes data and returns it: no socket, no AgentApi, no way to act. Three jobs, each the main thread's own function over
 * the same inputs:
 *  - the cell graph (cellPath.loadCellGraph), kept per landblock in a small LRU;
 *  - Patrol's dungeon tour (dungeonTour.dungeonPatrolPlan);
 *  - the route ribbon's legs (routePath.dungeonLeg over cellPath.findRouteViaOutside).
 *
 * Dat bytes by miss and retry. The worker holds no dat file. loadCellGraph runs over a source that answers from a Map; a file it
 * does not hold is a miss: the read answers null (the graph then comes out `complete: false`, which cellPath already treats as
 * "try again") and the id is recorded. The worker asks the page for the recorded ids (`need`), the page answers with copies
 * (`bytes`), and the graph is built again, until it is complete. A file the page does not have is answered null and is not asked
 * for twice, so a graph with a genuinely absent file ends incomplete, as it does on the main thread. Each round reaches one
 * dependency level deeper (info, cells, environments and setups, gfxobjs), so a graph takes a handful of rounds;
 * MAX_FETCH_ROUNDS bounds it, and past it the request FAILS (the page plans it on the main thread).
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { loadCellGraph, type CellGraph } from '../../../agent/cellPath.js';
import { dungeonPatrolPlan } from '../dungeonTour.js';
import { cellGraphLegDeps, dungeonLeg } from '../routePath.js';
import type { PlannerPoint, PlannerReply, PlannerRequest } from './protocol.js';

/** The most rounds of `need` and `bytes` one graph build may take before the request fails. */
export const MAX_FETCH_ROUNDS = 12;
/** Landblocks whose graph the worker keeps (least recently used out first). */
export const GRAPH_LRU = 3;

/** The slice of a worker's global scope the core uses. */
export interface PlannerScope {
  postMessage(msg: PlannerReply, transfer?: Transferable[]): void;
  onmessage: ((e: { data: PlannerRequest }) => void) | null;
}

/** The bytes the page answered with, by dat. */
type Answered = Map<number, ArrayBuffer | null>;

/** A request the page stopped waiting for. */
class Cancelled extends Error {}

export class PlannerCore {
  private landHeightTable: Float32Array | undefined;
  private readonly graphs = new Map<number, CellGraph>();
  /** `bytes` answers (or a cancel) the miss loops wait for, by request id. */
  private readonly waiting = new Map<number, (m: Extract<PlannerRequest, { type: 'bytes' }> | Cancelled) => void>();
  /** Requests being answered now, and those of them the page has since cancelled. */
  private readonly active = new Set<number>();
  private readonly cancelled = new Set<number>();

  constructor(private readonly scope: PlannerScope, private readonly maxRounds: number = MAX_FETCH_ROUNDS) {}

  /** The landblocks whose graph is kept now (oldest first); for tests. */
  keptLandblocks(): number[] { return [...this.graphs.keys()]; }

  handle(msg: PlannerRequest): void {
    switch (msg.type) {
      case 'init': this.landHeightTable = msg.landHeightTable ?? undefined; return;
      case 'drop': this.graphs.delete((msg.landblock & 0xffff0000) >>> 0); return;
      case 'bytes': this.waiting.get(msg.req)?.(msg); return;
      case 'cancel': {
        if (!this.active.has(msg.req)) return;
        this.cancelled.add(msg.req);
        this.waiting.get(msg.req)?.(new Cancelled());
        return;
      }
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
      this.waiting.delete(req);
    }
  }

  private async tour(m: Extract<PlannerRequest, { type: 'tour' }>): Promise<{ reply: PlannerReply }> {
    const g = await this.graphFor(m.req, m.landblock);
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

  /**
   * `landblock`'s cell graph: the kept one, or a build by miss and retry. An incomplete graph (a file the page does not have) is
   * returned but not kept, as the main thread's cache does not keep one. A build that needs more than MAX_FETCH_ROUNDS rounds throws.
   */
  private async graphFor(req: number, landblock: number): Promise<CellGraph> {
    const lb = (landblock & 0xffff0000) >>> 0;
    const kept = this.graphs.get(lb);
    if (kept) { this.graphs.delete(lb); this.graphs.set(lb, kept); return kept; }
    const cell: Answered = new Map(), portal: Answered = new Map();
    for (let round = 0; ; round++) {
      if (this.cancelled.has(req)) throw new Cancelled();
      const missCell = new Set<number>(), missPortal = new Set<number>();
      const g = loadCellGraph(sourceOver(cell, missCell), sourceOver(portal, missPortal), lb, this.landHeightTable ? { landHeightTable: this.landHeightTable } : {});
      if (g.complete !== false) {
        this.graphs.set(lb, g);
        while (this.graphs.size > GRAPH_LRU) this.graphs.delete(this.graphs.keys().next().value as number);
        return g;
      }
      // Incomplete and nothing new to ask for: the page has no such file. The answer is the incomplete graph, as on the main thread.
      if (!missCell.size && !missPortal.size) return g;
      if (round >= this.maxRounds) throw new Error(`planner: graph 0x${lb.toString(16)} still incomplete after ${this.maxRounds} rounds`);
      const answer = await this.fetch(req, [...missCell], [...missPortal]);
      for (const [id, b] of answer.cell) cell.set(id >>> 0, b);
      for (const [id, b] of answer.portal) portal.set(id >>> 0, b);
      // An id the page left out of its answer counts as absent, so a short answer cannot make the loop ask forever.
      for (const id of missCell) if (!cell.has(id)) cell.set(id, null);
      for (const id of missPortal) if (!portal.has(id)) portal.set(id, null);
    }
  }

  /** Asks the page for these files and waits for its `bytes` (or a cancel). */
  private fetch(req: number, cell: number[], portal: number[]): Promise<Extract<PlannerRequest, { type: 'bytes' }>> {
    return new Promise((resolve, reject) => {
      this.waiting.set(req, (m) => { this.waiting.delete(req); if (m instanceof Cancelled) reject(m); else resolve(m); });
      this.scope.postMessage({ type: 'need', req, cell, portal });
    });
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
