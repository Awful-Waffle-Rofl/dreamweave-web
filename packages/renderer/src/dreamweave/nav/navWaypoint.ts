/**
 * Nav-to waypoint: where the NEXT waypoint of the held route is, for the world beam, the radar and the map. Pure: no DOM, no three.
 *
 * A step's cell/xyz is where it STARTS (a Walk starts where the walk begins; a Portal or Talk at the portal or NPC; a Recall
 * wherever the player stood). The marker therefore sits at the END of a Walk (the next step's start, or the route's target
 * after the last step) and at the start of every other step. NoWaypoint steps (a recall cast from anywhere) have no marker.
 * Realm: a step in another realm than the player's draws nothing; `playerRealm` null means the client does not know it
 * (the server only sends routes for the player's own realm), so no step is filtered.
 */
import { NavStepFlag, NavStepKind, type NavStep } from './navWire.js';
import type { NavState } from './navStore.js';

/** What the route leads to: a pin entry or the quest pin (anything with a cell and a landblock-local position). */
export interface NavTarget { readonly cellId: number; readonly x: number; readonly y: number; readonly z: number }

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
  /** In a dungeon or building: the world draws a column and no beam. */
  readonly indoor: boolean;
}

/** The marker colour on the beam, ring, radar and map (a light gray, never one of the pin colours). */
export const NAV_COLOR = '#d4d4d4';

export const isIndoorCell = (cell: number): boolean => (cell & 0xffff) >= 0x100;

/** The held route's current step, or null with no route. */
export function currentStep(state: NavState): NavStep | null {
  return state.kind === 'route' ? state.steps[state.current] ?? null : null;
}

let memoState: NavState | null = null;
let memoTarget: NavTarget | null = null;
let memoOut: NavWaypoint | null = null;

/**
 * The next waypoint, or null (no route, a NoWaypoint step, a last Walk with no target to walk to). Cached on the identity
 * of `state` and `target`, so a per-frame caller allocates nothing while neither changes. Realm filtering is separate
 * (waypointInRealm), so the cache holds across it.
 */
export function nextWaypoint(state: NavState, target: NavTarget | null): NavWaypoint | null {
  if (state === memoState && target === memoTarget) return memoOut;
  memoState = state; memoTarget = target;
  memoOut = build(state, target);
  return memoOut;
}

function build(state: NavState, target: NavTarget | null): NavWaypoint | null {
  if (state.kind !== 'route') return null;
  const step = state.steps[state.current];
  if (!step || (step.flags & NavStepFlag.NoWaypoint) !== 0) return null;
  const total = state.steps.length;
  if (step.kind !== NavStepKind.Walk) {
    return { step, index: state.current, total, cell: step.cell, x: step.x, y: step.y, z: step.z, indoor: isIndoorCell(step.cell) || (step.flags & NavStepFlag.Indoor) !== 0 };
  }
  const next = state.steps[state.current + 1];
  if (next) return { step, index: state.current, total, cell: next.cell, x: next.x, y: next.y, z: next.z, indoor: isIndoorCell(next.cell) || (next.flags & NavStepFlag.Indoor) !== 0 };
  if (!target) return null;
  return { step, index: state.current, total, cell: target.cellId, x: target.x, y: target.y, z: target.z, indoor: isIndoorCell(target.cellId) || (step.flags & NavStepFlag.Indoor) !== 0 };
}

/** False when the player's realm is known and the waypoint's step is in another. */
export const waypointInRealm = (w: NavWaypoint, playerRealm: number | null): boolean => playerRealm === null || w.step.realm === playerRealm;

/** The target of indicator `indicator` (0 the quest pin, 1-5 the pin slot), or null. A loop, so no closure per frame. */
export function navTargetOf(indicator: number | null, entries: readonly { slot: number; cellId: number; x: number; y: number; z: number }[], questPin: NavTarget | null): NavTarget | null {
  if (indicator === null) return null;
  if (indicator === 0) return questPin;
  for (let i = 0; i < entries.length; i++) if (entries[i]!.slot === indicator) return entries[i]!;
  return null;
}

/** Heads the label: "x/n " then the server label. Pure text; the overlay adds the distance. */
export function waypointLabelText(w: NavWaypoint, distanceText: string): string {
  const head = `${w.index + 1}/${w.total}`;
  return w.step.label ? `${head} ${w.step.label} ${distanceText}` : `${head} ${distanceText}`;
}
