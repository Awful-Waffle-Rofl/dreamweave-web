/**
 * DreamWeave world pins: drawing pins on the map panel.
 *
 * GameUI keeps one hook (the icon sync in updateMapMarkers); everything else lives here so it can be tested without the
 * panel. The host (main.ts) answers `active()` (DreamWeave and the feature on) and lends the store's entries. The map's left-click (the popover, or the PSR
 * teleport) is in GameUI and pinMapView.ts.
 */
import {
  gidToLcoord, getOutsideLcoord, mapClickTeleportCell, mapCoordsOfCell, placeMarkerAtCell,
  type MapMarkerArea, type MapPlacement,
} from '../../ui/MapMarkers.js';
import { PIN_COLORS } from './pinPlacement.js';
import { PinFlag, type PinEntry } from './pinWire.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, questPinDecision, questPinMapVisible } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';

export interface PinsMapHost {
  /** DreamWeave edition with the pins feature on for this character. */
  active(): boolean;
  entries(): readonly PinEntry[];
  /** Changes whenever the entries (or the feature flag) change; lets the per-frame refresh skip an unchanged store. */
  version(): number;
  /** DreamWeave quest pin (questPin.ts effectiveQuestPin): null when none, hidden, disabled or untracked. Optional: absent means none. */
  questPin?(): TrackerPin | null;
  /** A kill task route's pin (killTaskDirections.ts pin): null when none. Optional: absent means none. */
  killTaskPin?(): TrackerPin | null;
  /** Changes whenever the quest pin (or the player's hide choice) or the kill task pin changes. */
  questPinVersion?(): number;
  /** The viewer's cell id (the radar's: a dungeon's landblock id form when inside one). Absent: elsewhere, so an indoor quest pin has no dot. */
  viewerCell?(): number;
}

/** A pin's icon on the map panel, drawn as a square of this many pixels. */
export const PIN_MAP_ICON_SIZE = 9;

const round1 = (v: number): number => Math.round(v * 10) / 10 + 0;

/**
 * The map coordinates under a pixel of the map picture (the inverse of gmMapUI::PlaceMarkerOnMap, taking the pointer
 * as the icon's centre), or null outside the marker box. Rounded to a tenth, the precision players type.
 */
export function mapPixelToPinCoords(area: MapMarkerArea, px: number, py: number, placement: MapPlacement): { ns: number; ew: number } | null {
  if (!mapClickTeleportCell(area, px, py, placement)) return null;
  const width = area.x1 - area.x0 + 1;
  const height = area.y1 - area.y0 + 1;
  if (placement === 'ac1999') {
    const lx = Math.floor(((px - area.x0) * 2048) / width);
    const ly = 2047 - Math.floor(((py - area.y0) * 2048) / height);
    const c = mapCoordsOfCell(lx, ly);
    return { ns: round1(c.ns), ew: round1(c.ew) };
  }
  const ew = (((px - area.x0) * 2048) / width - 1024) / 10;
  const ns = ((2047 - ((py - area.y0) * 2048) / height) - 1024) / 10;
  return { ns: round1(ns), ew: round1(ew) };
}

/** `pin`: a player pin (slot 1 to 5). `quest`: the diamond of the quest pin (gold) or a kill task route's pin (cyan), slot 0. `quest-x`: an unreachable quest target's X (slot 0). */
export type PinMapMarkerKind = 'pin' | 'quest' | 'quest-x';
export interface PinMapMarker { slot: number; colour: string; label: string; x: number; y: number; kind?: PinMapMarkerKind }

/** The pins the map panel draws: those not hidden or in another realm, at their landscape cell (an indoor pin at its landblock's outdoor cell). */
export function pinMapMarkers(
  entries: readonly PinEntry[], area: MapMarkerArea, placement: MapPlacement, questPin: TrackerPin | null = null, viewerCellId = 0,
  killTaskPin: TrackerPin | null = null,
): PinMapMarker[] {
  const out: PinMapMarker[] = [];
  for (const e of entries) {
    if (e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) continue;
    // The same rule as the enhanced map and the World Map window (pinsToMapPins): an indoor pin sits at its landblock's outdoor cell.
    const l = gidToLcoord(e.cellId) ?? getOutsideLcoord({ cell: e.cellId, x: e.x, y: e.y });
    if (!l) continue;
    const at = placeMarkerAtCell(area, { width: PIN_MAP_ICON_SIZE, height: PIN_MAP_ICON_SIZE }, l.x, l.y, placement);
    out.push({ slot: e.slot, colour: PIN_COLORS[e.slot - 1] ?? PIN_COLORS[0]!, label: e.label, x: at.x, y: at.y });
  }
  // The quest pin (the effective pin): a gold diamond, or an X at an unreachable target. A pin with no landscape cell draws nothing.
  const target = (pin: TrackerPin | null, colour: string): void => {
    const kind = pin ? questPinDecision(pin, false, 0).map : null;
    // An indoor pin has a dot only while the viewer is in its landblock (questPinMapVisible).
    if (!pin || !kind || !questPinMapVisible(pin, viewerCellId)) return;
    const l = gidToLcoord(pin.cellId) ?? getOutsideLcoord({ cell: pin.cellId, x: pin.x, y: pin.y });
    if (!l) return;
    const at = placeMarkerAtCell(area, { width: PIN_MAP_ICON_SIZE, height: PIN_MAP_ICON_SIZE }, l.x, l.y, placement);
    out.push({ slot: 0, colour, label: pin.label, x: at.x, y: at.y, kind: kind === 'x' ? 'quest-x' : 'quest' });
  };
  target(questPin, QUEST_PIN_COLOR);
  target(killTaskPin, KILL_TASK_PIN_COLOR);
  return out;
}

/** Replaces the pin icons inside `container` (offset by the map's origin in it). Icons take no pointer events, so a PSR left-click reaches the canvas. */
export function renderPinMapIcons(container: HTMLElement, origin: { left: number; top: number }, markers: readonly PinMapMarker[]): void {
  container.querySelectorAll('[data-pin-map]').forEach((n) => n.remove());
  const doc = container.ownerDocument;
  for (const m of markers) {
    const el = doc.createElement('div');
    el.dataset.pinMap = m.kind && m.kind !== 'pin' ? m.kind : String(m.slot);
    Object.assign(el.style, {
      position: 'absolute', left: `${origin.left + m.x}px`, top: `${origin.top + m.y}px`,
      width: `${PIN_MAP_ICON_SIZE}px`, height: `${PIN_MAP_ICON_SIZE}px`, boxSizing: 'border-box',
      background: m.colour, border: '1px solid #000', borderRadius: '50%', pointerEvents: 'none',
    });
    if (m.kind === 'quest') {
      // A diamond, not a round player-pin dot.
      Object.assign(el.style, { borderRadius: '1px', transform: 'rotate(45deg)' });
    } else if (m.kind === 'quest-x') {
      // An X: no fill, two crossed bars.
      Object.assign(el.style, { background: 'transparent', border: '0', borderRadius: '0' });
      el.textContent = 'X';
      Object.assign(el.style, { color: m.colour, font: 'bold 12px/9px sans-serif', textAlign: 'center', textShadow: '0 0 2px #000, 0 0 2px #000' });
    }
    if (m.kind && m.kind !== 'pin' && m.label) el.title = m.label;
    container.appendChild(el);
  }
}

/** Removes every pin icon from `container` (the feature went off). */
export function clearPinMapIcons(container: HTMLElement): void {
  container.querySelectorAll('[data-pin-map]').forEach((n) => n.remove());
}
