/**
 * Nav-to on the two maps: the whole REMAINING route as a flat list of MapPin primitives, which ride the existing pin list
 * (MapView draws them under the pins). Pure: no DOM.
 *
 *  - `nav`: a small hollow gray circle at each waypoint (a step's start, except a NoWaypoint step's);
 *  - `nav-walk`: a dashed line for each walking leg, from the leg's start to the next step's start, or from the last step to the target;
 *  - `nav-jump`: a dotted arc for each portal, NPC teleport, recall or gem jump, from where it starts to where it lands.
 *
 * Nothing is drawn at or to a dungeon or building end (an indoor cell, or a jump that lands indoors): the map has no place for it.
 * Steps before the current one are done and not drawn. A step in another realm than `playerRealm` (null: unknown) is skipped.
 */
import { getOutsideLcoord } from '../../ui/MapMarkers.js';
import { houseToMapHouse } from '../map/mapCells.js';
import type { MapPin } from '../map/MapView.js';
import type { Cell } from '../map/mapViewModel.js';
import type { NavState } from './navStore.js';
import { NAV_COLOR, isIndoorCell, type NavTarget } from './navWaypoint.js';
import { NavStepFlag, NavStepKind } from './navWire.js';

/** The view cell of an OUTDOOR cell id at landblock-local (x, y), or null for an indoor cell or an id no landblock owns. */
function outdoorCell(cellId: number, x: number, y: number): Cell | null {
  if (isIndoorCell(cellId)) return null;
  const l = getOutsideLcoord({ cell: cellId, x, y });
  return l ? houseToMapHouse(l.x, l.y) : null;
}

export function navMapPins(state: NavState, target: NavTarget | null, playerRealm: number | null): MapPin[] {
  const out: MapPin[] = [];
  if (state.kind !== 'route') return out;
  const steps = state.steps;
  for (let i = state.current; i < steps.length; i++) {
    const s = steps[i]!;
    if (playerRealm !== null && s.realm !== playerRealm) continue;
    const start = outdoorCell(s.cell, s.x, s.y);
    if (start && (s.flags & NavStepFlag.NoWaypoint) === 0) out.push({ cell: start, color: NAV_COLOR, label: '', kind: 'nav' });
    if (!start) continue;
    if (s.kind === NavStepKind.Walk) {
      const next = steps[i + 1];
      const end = next ? outdoorCell(next.cell, next.x, next.y) : target ? outdoorCell(target.cellId, target.x, target.y) : null;
      if (end) out.push({ cell: start, color: NAV_COLOR, label: '', kind: 'nav-walk', to: end });
    } else if ((s.flags & NavStepFlag.ToIndoor) === 0 && s.toCell !== 0) {
      const end = outdoorCell(s.toCell, s.toX, s.toY);
      if (end) out.push({ cell: start, color: NAV_COLOR, label: '', kind: 'nav-jump', to: end });
    }
  }
  return out;
}
