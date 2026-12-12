/**
 * DreamWeave fork, auto-play planning worker: what main.ts holds of it. Kept out of main.ts (one 22k-line closure no test can
 * import) so the wiring is testable: the guard, the lazy client, the dat reads, and the one decision of where Patrol's
 * dungeon plan is made.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Vec3 } from '../../../agent/cellPath.js';
import { guardAutoPlayWorker } from '../../automationEntry.js';
import { PlannerClient, defaultMakeWorker, type GraphHandOff, type PlannerClientDeps, type PlannerDats, type PlannerWorkerLike } from './plannerClient.js';
import type { ApSpans } from '../apSpans.js';
import { ensureEnvCells, type CellRequester } from '../../streaming/cellResidency.js';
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

/**
 * The two files of a DatDatabase-shaped source as the planner's reads. `store` is the streamed set's store (main.ts:
 * `worldStreamingDats?.store`): with one, a cell the store has not loaded yet is awaited before the
 * `need` is answered, so the worker never records it as absent. Without one (whole dats) the reads are as they always were.
 */
export function datsOf(cellDb: Pick<DatDatabase, 'getFileData'>, portalDb: Pick<DatDatabase, 'getFileData'>, store?: CellRequester | null): PlannerDats {
  const dats: PlannerDats = { cell: (id) => cellDb.getFileData(id), portal: (id) => portalDb.getFileData(id) };
  if (store) dats.ready = (ids) => ensureEnvCells(store, ids);
  return dats;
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

/** What main.ts hands the dungeon plan composition: its closures over the agent host and the main-thread planner. */
export interface DungeonPlanDeps {
  /** The planning client, or null (auto-play not allowed): the plan is then the main thread's. */
  client: PlannerClient | null;
  /** The ap:* span helper (main.ts: apSpans); off or absent, the main-thread plan runs as it is. */
  spans?: Pick<ApSpans, 'sliced'>;
  isStale?: () => boolean;
  /** The character now (agentHost.self()), or null. */
  self(): { cell: number; x: number; y: number; z: number } | null;
  /** The portals standing in `cell`'s landblock (main.ts: portalSpots over the agent host's objects). */
  portals(cell: number): Vec3[];
  /** The tour on THIS thread over main's cell graph (dungeonPatrolPlanAsync), with the slice yield when spans are on. */
  planLocal(cell: number, start: Vec3, portals: Vec3[], isStale: (() => boolean) | undefined, yieldFrame: (() => Promise<void>) | undefined): Promise<TourPlan>;
}

/**
 * Patrol's dungeon plan from where the character stands now: null with no character. The start point and portals are captured
 * HERE, at call time, and are what the worker plans from and what the main-thread fallback (which may run up to a request timeout
 * later) plans from. `isStale` goes to both. `ap:tour` wraps only the main-thread fallback, one span per slice: the worker's tour
 * is not main-thread work, and a span around its promise would time the wait.
 */
export function planDungeonFromSelf(d: DungeonPlanDeps): Promise<TourPlan> | null {
  const s = d.self();
  if (!s) return null;
  const cell = s.cell, start = { x: s.x, y: s.y, z: s.z }, portals = d.portals(cell);
  const run = (stale?: () => boolean, yieldFrame?: () => Promise<void>): Promise<TourPlan> => d.planLocal(cell, start, portals, stale, yieldFrame);
  const local = (): Promise<TourPlan> => (d.spans ? d.spans.sliced('ap:tour', run)(d.isStale)! : run(d.isStale));
  return planDungeonPatrol(d.client, { cell, start, portals }, d.isStale, local);
}
