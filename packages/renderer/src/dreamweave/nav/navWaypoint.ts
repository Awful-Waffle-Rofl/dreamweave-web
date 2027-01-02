/**
 * Nav-to waypoint: where the NEXT waypoint of the held route is, for the world beam, the radar and the map. Pure: no DOM, no three.
 *
 * The server's step shape is the authority (NavPlanner.Reconstruct): a step's cell/xyz is the place the player must reach for that step -
 * the portal to walk into, the NPC, or (the final Walk) the target. A Recall's is where the player stood and the step is flagged
 * NoWaypoint. `distance` is the walk from the previous landing to that place. So the marker sits at the current step's own cell/xyz for
 * every kind, with no target lookup (hiding the quest pin cannot hide it). Realm: a step in another realm than the player's draws nothing;
 * `playerRealm` null means the client does not know it, so no step is filtered. A route can cross realms (a Portal into another realm, then a Walk there), so a later step can be in another realm than the player until the portal is taken; the quest route's gold pin (questDirections.ts) is not realm-filtered. The gray marker is filtered only when the caller supplies a realm; main.ts currently passes null.
 */
import { KILL_TASK_NAV_INDICATOR, NavStepFlag, type NavStep } from './navWire.js';
import type { NavState } from './navStore.js';
import { bendHeight, bendRevision, metresBeyond, passedBends } from './navBends.js';

export interface NavWaypoint {
  /** The step the marker belongs to. */
  readonly step: NavStep;
  /** 0-based index of that step and the step count, for the "x/n" label head. */
  readonly index: number;
  readonly total: number;
  readonly cell: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** In a dungeon or a building: from inside the same landblock the world draws a column and no beam. */
  readonly indoor: boolean;
  /**
   * In a dungeon (the server's Indoor flag), whose coordinates mean nothing from outside. A building interior is NOT one: it stands on the
   * map, so its waypoint shows from outside like an outdoor one. Decide "does it show from out here" by this, never by `indoor`.
   */
  readonly dungeon: boolean;
  /** Metres still to walk from the marker to the step's own place, along the walk's bends; 0 with the marker at the place. */
  readonly beyond: number;
}

/** The marker colour on the beam, ring, radar and map (a light gray, never one of the pin colours). */
export const NAV_COLOR = '#d4d4d4';

export const isIndoorCell = (cell: number): boolean => (cell & 0xffff) >= 0x100;

/** The nav indicator of the quest pin (player pins are 1 to 5). A route for it is carried by the gold quest pin, never by the gray marker. */
export const QUEST_NAV_INDICATOR = 0;

/** A route whose current leg has a pin of its own: the tracked quest's Directions (gold) or a kill task's route (cyan). Every other route is gray. */
export const hasOwnPin = (indicator: number): boolean => indicator === QUEST_NAV_INDICATOR || indicator === KILL_TASK_NAV_INDICATOR;

/**
 * The waypoint the GRAY marker (world beam, radar ring) draws: nextWaypoint for a player-pin route, null for a route with a pin of its own.
 * That one's current leg is the quest pin's target (quests/questPin.ts QuestPinWatch) or the kill task pin's
 * (quests/killTaskDirections.ts pin), so the gray one would only duplicate it.
 */
export function grayWaypoint(state: NavState): NavWaypoint | null {
  return state.kind === 'route' && hasOwnPin(state.indicator) ? null : nextWaypoint(state);
}

/** The held route's current step, or null with no route. */
export function currentStep(state: NavState): NavStep | null {
  return state.kind === 'route' ? state.steps[state.current] ?? null : null;
}

let memoState: NavState | null = null;
let memoRevision = 0;
let memoOut: NavWaypoint | null = null;

/**
 * The next waypoint, or null (no route, a NoWaypoint step): the next bend of the walk while one is still ahead (navBends.ts), else
 * the step's own place. Cached on the identity of `state` and on how far the walk's bends have moved on, so a per-frame caller
 * allocates nothing while neither changes. Realm filtering is separate (waypointInRealm), so the cache holds across it.
 */
export function nextWaypoint(state: NavState): NavWaypoint | null {
  const revision = bendRevision(state);
  if (state === memoState && revision === memoRevision) return memoOut;
  memoState = state;
  memoRevision = revision;
  memoOut = build(state);
  return memoOut;
}

function build(state: NavState): NavWaypoint | null {
  if (state.kind !== 'route') return null;
  const place = waypointAt(state.steps, state.current);
  if (!place) return null;
  const vias = place.step.vias;
  const passed = passedBends(state);
  const via = vias?.[passed];
  if (!via) return place;
  // A bend is outdoors by the contract, wherever the step's place is. It has no height: bendHeight finds one.
  return {
    step: place.step, index: place.index, total: place.total, cell: via.cell, x: via.x, y: via.y, z: bendHeight(state) ?? place.step.z,
    indoor: false, dungeon: false, beyond: metresBeyond(place.step, passed),
  };
}

function waypointAt(steps: readonly NavStep[], index: number): NavWaypoint | null {
  const step = steps[index];
  if (!step || (step.flags & NavStepFlag.NoWaypoint) !== 0) return null;
  return {
    step, index, total: steps.length, cell: step.cell, x: step.x, y: step.y, z: step.z,
    indoor: isIndoorCell(step.cell) || (step.flags & NavStepFlag.Indoor) !== 0,
    dungeon: (step.flags & NavStepFlag.Indoor) !== 0,
    beyond: 0,
  };
}

/** Where the held route ends (its place, never a bend), or null: no route, or an end in another realm than the current step's (its place means nothing from here). Not cached. */
export function routeEnd(state: NavState): NavWaypoint | null {
  const here = currentStep(state);
  if (state.kind !== 'route' || !here) return null;
  const end = waypointAt(state.steps, state.steps.length - 1);
  return end && end.step.realm === here.realm ? end : null;
}

/** False when the player's realm is known and the waypoint's step is in another. */
export const waypointInRealm = (w: NavWaypoint, playerRealm: number | null): boolean => playerRealm === null || w.step.realm === playerRealm;

/** Heads the label: "x/n " then the server label. Pure text; the overlay adds the distance. */
export function waypointLabelText(w: NavWaypoint, distanceText: string): string {
  const head = `${w.index + 1}/${w.total}`;
  return w.step.label ? `${head} ${w.step.label} ${distanceText}` : `${head} ${distanceText}`;
}
