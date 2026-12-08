/**
 * DreamWeave fork, auto-play planning worker: what main.ts holds of it. Kept out of main.ts (one 22k-line closure no test can
 * import) so the wiring is testable: the guard, the lazy client, the dat reads, and the one decision of where Patrol's
 * dungeon plan is made.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Vec3 } from '../../../agent/cellPath.js';
import { guardAutoPlayWorker } from '../../automationEntry.js';
import { PlannerClient, defaultMakeWorker, type GraphHandOff, type PlannerClientDeps, type PlannerDats, type PlannerWorkerLike } from './plannerClient.js';
import type { TourPlan } from './protocol.js';

/** What the holder reads of the page. */
export interface PlannerHolderDeps {
  /** The dat files the page holds (main.ts: cellDb, worldPortalDb). */
  dats: PlannerDats;
  /** The region's LandHeightTable (main.ts: `landHeightTable`), or undefined. */
  landHeightTable(): ArrayLike<number> | undefined;
  /** The ap:* span helper (main.ts: apSpans), for the client's ap:handoff and ap:need spans. */
  spans?: PlannerClientDeps['spans'];
  /** The page's cell graph cache (main.ts: agentCellGraphs): the worker's graph is handed over to it when it holds none. */
  graphs?: GraphHandOff;
  /** Tests replace the worker (default: the real one). */
  makeWorker?: () => PlannerWorkerLike | null;
  timeoutMs?: number;
}

/** The two files of a DatDatabase-shaped source as the planner's reads. */
export function datsOf(cellDb: Pick<DatDatabase, 'getFileData'>, portalDb: Pick<DatDatabase, 'getFileData'>): PlannerDats {
  return { cell: (id) => cellDb.getFileData(id), portal: (id) => portalDb.getFileData(id) };
}

export interface PlannerHolder {
  /** The planning client, made on first use; null unless auto-play is allowed (guardAutoPlayWorker). */
  get(): PlannerClient | null;
  /** The session ended (logout): the worker is terminated; the next Patrol starts another. */
  dispose(): void;
}

export function createPlannerHolder(deps: PlannerHolderDeps): PlannerHolder {
  let client: PlannerClient | null = null;
  const make = guardAutoPlayWorker(() => (client ??= new PlannerClient({
    makeWorker: deps.makeWorker ?? defaultMakeWorker,
    dats: deps.dats,
    landHeightTable: () => {
      const t = deps.landHeightTable();
      return t ? Float32Array.from(t) : null;
    },
    timeoutMs: deps.timeoutMs,
    graphs: deps.graphs,
    spans: deps.spans,
  })));
  return { get: make, dispose: () => { client?.dispose(); } };
}

/**
 * Patrol's plan in a dungeon: the planner worker's, or `local()` (main.ts's cell graph and dungeonPatrolPlanAsync, as before the
 * worker) when there is no client (auto-play not allowed) or the worker fails.
 */
export function planDungeonPatrol(client: PlannerClient | null, args: { cell: number; start: Vec3; portals: Vec3[] }, isStale: (() => boolean) | undefined, local: () => Promise<TourPlan>): Promise<TourPlan> {
  return client ? client.tour({ ...args, landblock: (args.cell & 0xffff0000) >>> 0 }, local, isStale) : local();
}
