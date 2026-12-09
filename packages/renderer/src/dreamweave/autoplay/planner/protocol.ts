/**
 * DreamWeave fork, auto-play planning worker: the messages between the page (plannerClient.ts) and the worker
 * (plannerCore.ts). Plain data only, so every message survives a structured clone.
 *
 * The page keeps the dat files; the worker asks for the ones it misses (`need`) and the page answers with COPIES
 * (`bytes`, posted with no transfer list: a resident dat source may hand back its cached ArrayBuffer, and a transfer
 * would detach the page's own copy). One `need` is answered by one or more `bytes` messages (the page reads and clones in
 * short slices so no frame is held), the last marked `last`. The worker's answers carry only what it computed.
 *
 * Graph hand-off. A `tour` the page marks `handOff` (it holds no graph for that landblock) is answered by the worker's COMPLETE
 * graph first (`graph`, a structured clone, no transfer list) and the tour after it, so the page's own cell graph cache is
 * seeded before Patrol's first walk leg. Never an incomplete graph.
 */
import type { Route } from '@ac/shared';
import type { CellGraph, Vec3 } from '../../../agent/cellPath.js';

/** A route point as the ribbon holds it: agent global metres, x east, y height, z north. */
export interface PlannerPoint { x: number; y: number; z: number }

/** Patrol's plan in a dungeon: dungeonTour.ts dungeonPatrolPlan's answer. */
export type TourPlan = { route: Route; hold: null; noDrops: true } | { refused: string };

/** The most rounds of `need` and `bytes` one graph build may take before the requests waiting on it fail (the worker's bound; the page bounds the `need`s it will answer by it too). */
export const MAX_FETCH_ROUNDS = 12;

/** Page to worker. */
export type PlannerRequest =
  /** Once, when the worker starts: the region's LandHeightTable (cellPath.CellGraphOptions), or null when the page has none. */
  | { type: 'init'; landHeightTable: Float32Array | null }
  /** The tour from `start` in `cell` (landblock frame), kept clear of `portals`. `handOff`: the page wants the landblock's cell graph posted (as `graph`) before the tour reply. */
  | { type: 'tour'; req: number; landblock: number; cell: number; start: Vec3; portals: Vec3[]; handOff?: boolean }
  /** Every leg of a route (point i to point i + 1, the last back to the first); `lbX`, `lbY` are the ribbon frame's landblock origin. */
  | { type: 'legs'; req: number; landblock: number; lbX: number; lbY: number; points: PlannerPoint[] }
  /** Part of the answer to a `need`: each id with a copy of its bytes, or null for a file the page does not have. `last`: nothing more follows for this `need`. */
  | { type: 'bytes'; req: number; cell: Array<[number, ArrayBuffer | null]>; portal: Array<[number, ArrayBuffer | null]>; last: boolean }
  /** The page no longer waits for `req`: the worker drops it. */
  | { type: 'cancel'; req: number };

/** Worker to page. */
export type PlannerReply =
  /** The files `req` still misses (ids of the cell dat and of the portal dat are separate). */
  | { type: 'need'; req: number; cell: number[]; portal: number[] }
  | { type: 'tour'; req: number; plan: TourPlan }
  /** `landblock`'s COMPLETE cell graph (as the page's loadCellGraph would build it), for a `tour` marked `handOff`; posted before that tour's reply. */
  | { type: 'graph'; req: number; landblock: number; graph: CellGraph }
  /** `polylines` is one flat x, y, z polyline per leg; null when the landblock's graph is not complete (a file it needs is not in the dats yet). */
  | { type: 'legs'; req: number; polylines: Float64Array[] | null }
  /** The worker could not answer `req` (an exception): the page plans it on the main thread instead. */
  | { type: 'failed'; req: number; message: string };
