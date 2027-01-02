/**
 * Nav-to on the two maps: the whole REMAINING route as a flat list of MapPin primitives, which ride the existing pin list
 * (MapView draws them under the pins). Pure: no DOM.
 *
 * The server's step shape (see navWaypoint.ts): a step's cell/xyz is the place to reach, and its `to` is where it lands. So, per step from
 * the current one on:
 *  - `nav-walk`: a dashed leg from the previous landing (the prior step's `to`; for the first step, `start`, the player's cell) to the
 *    step's own place, for every step that is not NoWaypoint (a Recall's place is where it was cast);
 *  - `nav`: a small hollow gray circle at the step's own place (not for a NoWaypoint step);
 *  - `nav-jump`: a dotted arc from the step's place to where a portal, NPC teleport, recall or gem lands.
 *
 * A walk with bends (the step's `vias`) is drawn through them. On the current step it starts at the player (`start`) and goes to
 * the next bend still ahead (navBends.ts) and on, never back to a bend already passed; with the player's cell unknown it starts
 * at the last passed bend, else at the previous landing.
 *
 * Nothing is drawn at or to a dungeon end (the server's Indoor and ToIndoor flags): the map has no place for it. An end inside a building
 * is drawn at the building's spot.
 * `dots` false (a route with a pin of its own at its waypoint) leaves out the hollow gray circles; the legs and jumps stay.
 * Steps before the current one are done and not drawn. A step in another realm than `playerRealm` (null: unknown) is skipped.
 */
import { gidToLcoord, getOutsideLcoord } from '../../ui/MapMarkers.js';
import { houseToMapHouse } from '../map/mapCells.js';
import type { MapPin } from '../map/MapView.js';
import type { Cell } from '../map/mapViewModel.js';
import type { NavState } from './navStore.js';
import { NAV_COLOR, hasOwnPin } from './navWaypoint.js';
import { passedBends } from './navBends.js';
import { NavStepFlag, NavStepKind, type NavVia } from './navWire.js';

/** The view cell under landblock-local (x, y) of a cell that is not in a dungeon (the caller checks the step's flag), or null for an id no landblock owns. */
function outdoorCell(cellId: number, x: number, y: number): Cell | null {
  const l = getOutsideLcoord({ cell: cellId, x, y });
  return l ? houseToMapHouse(l.x, l.y) : null;
}

/** The map cell of the player's outdoor cell (the route's start for the first leg), or null while indoors or on an invalid id. */
export function navStartCell(surfaceCellId: number, indoors: boolean): Cell | null {
  if (indoors) return null;
  const l = gidToLcoord(surfaceCellId >>> 0);
  return l ? houseToMapHouse(l.x, l.y) : null;
}

const viaCell = (v: NavVia): Cell | null => outdoorCell(v.cell, v.x, v.y);

const walkLeg = (from: Cell, to: Cell): MapPin => ({ cell: from, color: NAV_COLOR, label: '', kind: 'nav-walk', to });

export function navMapPins(state: NavState, start: Cell | null, playerRealm: number | null, dots = true): MapPin[] {
  const out: MapPin[] = [];
  if (state.kind !== 'route') return out;
  const steps = state.steps;
  // Where the player lands after the steps before the current one: unknown (null) when that step lands indoors or does not jump.
  let from: Cell | null = start;
  if (state.current > 0) {
    const prev = steps[state.current - 1]!;
    from = prev.toCell !== 0 && (prev.flags & NavStepFlag.ToIndoor) === 0 ? outdoorCell(prev.toCell, prev.toX, prev.toY) : null;
  }
  for (let i = state.current; i < steps.length; i++) {
    const s = steps[i]!;
    const inRealm = playerRealm === null || s.realm === playerRealm;
    const at = inRealm && (s.flags & NavStepFlag.Indoor) === 0 ? outdoorCell(s.cell, s.x, s.y) : null;
    const noWaypoint = (s.flags & NavStepFlag.NoWaypoint) !== 0;
    if (at && !noWaypoint) {
      const vias = s.vias;
      let leg = from;
      if (vias && vias.length > 0) {
        const passed = i === state.current ? passedBends(state) : 0;
        if (i === state.current) leg = start ?? (passed > 0 ? viaCell(vias[passed - 1]!) : from);
        for (let k = passed; k < vias.length; k++) {
          const bend = viaCell(vias[k]!);
          if (!bend) continue;
          if (leg) out.push(walkLeg(leg, bend));
          leg = bend;
        }
      }
      if (leg) out.push(walkLeg(leg, at));
      if (dots) out.push({ cell: at, color: NAV_COLOR, label: '', kind: 'nav' });
    }
    let landed: Cell | null = null;
    if (s.kind !== NavStepKind.Walk && s.toCell !== 0 && (s.flags & NavStepFlag.ToIndoor) === 0) {
      landed = outdoorCell(s.toCell, s.toX, s.toY);
      if (at && landed) out.push({ cell: at, color: NAV_COLOR, label: '', kind: 'nav-jump', to: landed });
    }
    from = landed;
  }
  return out;
}

/** navMapPins as the client draws it: a quest or kill task route (navWaypoint.ts hasOwnPin) has no gray circles, its own pin marks the leg. */
export function navRouteMapPins(state: NavState, start: Cell | null, playerRealm: number | null = null): MapPin[] {
  return navMapPins(state, start, playerRealm, !(state.kind === 'route' && hasOwnPin(state.indicator)));
}
