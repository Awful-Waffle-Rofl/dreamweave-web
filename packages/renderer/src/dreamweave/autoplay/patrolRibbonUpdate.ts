/**
 * DreamWeave fork, auto-play: one update of Patrol's route ribbon (main.ts updatePatrolMarkers calls it every 250 ms).
 * Kept out of main.ts so the wiring is testable: the planner's cache key (the dungeon's LANDBLOCK, never the live cell id),
 * the graph retry clock, the frame of the character's feet and the argument order are all pinned by tests.
 */
import type { CellGraph } from '../../agent/cellPath.js';
import type { RoutePoint } from './controller.js';
import type { RemoteLegs } from './planner/plannerClient.js';
import { RoutePathPlanner, buildRibbon, cellGraphLegDeps, dungeonKeyOf, type RibbonBuffers } from './routePath.js';
import type { RouteRenderCtx } from './routeRender.js';

/** The part of PatrolMarkerOverlay an update drives. */
export interface RibbonSink { readonly ribbonBuffers: RibbonBuffers; showRibbon(vertices: number): void }

export interface PatrolRibbonInput {
  route: ReadonlyArray<RoutePoint>;
  /** The engine's next point. */
  next: number;
  inDungeon: boolean;
  /** main.ts `dungeonLandblockId`: despite its name the live CELL id (0xXXYYCCCC) of the dungeon the character is in. */
  dungeonCellId: number;
  /** routeRender's context: the frame conversion, the ground and the feet height. */
  ctx: RouteRenderCtx;
  /** The character's feet in the render frame (main.ts playerWorldX, playerFeetY, playerWorldZ). */
  feetX: number; feetY: number; feetZ: number;
  /** The landblock's cell graph (the agent's own cache), or null. */
  graph(cellId: number): CellGraph | null;
  /** The clock, ms. */
  now: number;
  /**
   * The planner worker (planner/plannerClient.ts), or null/absent: a dungeon route's legs are then planned there, all at once when the
   * route is set (straight placeholders until they land), and the graph is never built here for the ribbon. Once the worker has
   * failed (`available()` false) the legs are planned here as before.
   */
  remote?: RemoteLegs | null;
}

/** Plans (a few ms) and draws the ribbon; returns the vertex count drawn. */
export function updatePatrolRibbon(planner: RoutePathPlanner, sink: RibbonSink, i: PatrolRibbonInput, budgetMs = 4): number {
  const key = dungeonKeyOf(i.inDungeon, i.dungeonCellId);
  const remote = i.remote;
  if (remote && key >= 0 && remote.available()) {
    planner.syncRemote(i.route, key, (isStale) => remote.legs({ landblock: key, lbX: i.ctx.lbX, lbY: i.ctx.lbY, points: i.route }, isStale), i.now);
    const v = buildRibbon(sink.ribbonBuffers, planner, i.next, i.ctx, i.feetX, i.feetY, i.feetZ);
    sink.showRibbon(v);
    return v;
  }
  planner.sync(i.route, dungeonKeyOf(i.inDungeon, i.dungeonCellId), () => {
    const g = i.graph(i.dungeonCellId);
    return g && g.complete !== false ? { lbX: i.ctx.lbX, lbY: i.ctx.lbY, deps: cellGraphLegDeps(g) } : null;
  }, i.now);
  planner.step(i.next, budgetMs);
  const v = buildRibbon(sink.ribbonBuffers, planner, i.next, i.ctx, i.feetX, i.feetY, i.feetZ);
  sink.showRibbon(v);
  return v;
}
