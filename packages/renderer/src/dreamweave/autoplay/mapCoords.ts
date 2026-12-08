/**
 * DreamWeave fork, auto-play: the map-coordinate text writer Patrol's routes use, without the modules that own it.
 *
 * `mapCoordsText` lives in agent/RoutineEngine.ts and `MAP_COORD_ORIGIN` in agent/AgentApi.ts. Importing either pulls the whole
 * agent stack (AgentApi, RoutineEngine, VtMacro, the network and three.js: about 1 MB) into any bundle that reaches it, which is
 * what the planning worker (planner/) must not carry: it computes data and has no AgentApi. dungeonTour.ts and patrolRing.ts
 * take it from here instead. The two copies are pinned equal by tests/verify-dreamweave-autoplay-planner-core.ts
 * ("mapCoordsText"), which compares them over a spread of inputs.
 */

/** Global metres to map coordinates: the origin of the map's zero (AgentApi.ts MAP_COORD_ORIGIN). */
export const MAP_COORD_ORIGIN = 101.95;

/** Global metres as map coordinates precise to a few centimetres ("42.1234N, 33.5678E"; parseMapCoords reads them back). */
export function mapCoordsText(p: { x: number; y: number }): string {
  const ns = p.y / 240 - MAP_COORD_ORIGIN;
  const ew = p.x / 240 - MAP_COORD_ORIGIN;
  return `${Math.abs(ns).toFixed(4)}${ns < 0 ? 'S' : 'N'}, ${Math.abs(ew).toFixed(4)}${ew < 0 ? 'W' : 'E'}`;
}
