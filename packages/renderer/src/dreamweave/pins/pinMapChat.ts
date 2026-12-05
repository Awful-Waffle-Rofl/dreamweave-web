/**
 * DreamWeave world pins: placing from the map panel and from chat, and drawing pins on the map panel.
 *
 * GameUI keeps three one-line hooks (a right-click listener on the map canvas, the icon sync in updateMapMarkers,
 * the chat row decoration); everything else lives here so it can be tested without the panel. The host (main.ts)
 * answers `active()` (DreamWeave and the feature on), turns `place` into a SetMap request and lends the store's entries.
 * The retail left-click (PSR teleport) path is not touched.
 */
import { parseMapCoordsText } from '@ac/shared';
import {
  gidToLcoord, getOutsideLcoord, mapClickTeleportCell, mapCoordsOfCell, placeMarkerAtCell,
  type MapMarkerArea, type MapPlacement,
} from '../../ui/MapMarkers.js';
import { PIN_COLORS } from './pinPlacement.js';
import { PinFlag, type PinEntry } from './pinWire.js';

export interface PinsMapHost {
  /** DreamWeave edition with the pins feature on for this character. */
  active(): boolean;
  /** Sends a SetMap request for these map coordinates (north and east positive). */
  place(ns: number, ew: number): void;
  entries(): readonly PinEntry[];
  /** Changes whenever the entries (or the feature flag) change; lets the per-frame refresh skip an unchanged store. */
  version(): number;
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

/** The first coordinate pair in a line of chat text, or null. */
export function chatTextPinCoords(text: string): { ns: number; ew: number } | null {
  return parseMapCoordsText(text);
}

export interface PinMapMarker { slot: number; colour: string; label: string; x: number; y: number }

/** The pins the map panel draws: outdoor ones in the viewer's realm that are not hidden, at their landscape cell. */
export function pinMapMarkers(entries: readonly PinEntry[], area: MapMarkerArea, placement: MapPlacement): PinMapMarker[] {
  const out: PinMapMarker[] = [];
  for (const e of entries) {
    if (e.flags & (PinFlag.Hidden | PinFlag.Indoor | PinFlag.OtherRealm)) continue;
    const l = getOutsideLcoord({ cell: e.cellId, x: e.x, y: e.y }) ?? gidToLcoord(e.cellId);
    if (!l) continue;
    const at = placeMarkerAtCell(area, { width: PIN_MAP_ICON_SIZE, height: PIN_MAP_ICON_SIZE }, l.x, l.y, placement);
    out.push({ slot: e.slot, colour: PIN_COLORS[e.slot - 1] ?? PIN_COLORS[0]!, label: e.label, x: at.x, y: at.y });
  }
  return out;
}

/** Replaces the pin icons inside `container` (offset by the map's origin in it). Icons take no pointer events, so a PSR left-click reaches the canvas. */
export function renderPinMapIcons(container: HTMLElement, origin: { left: number; top: number }, markers: readonly PinMapMarker[]): void {
  container.querySelectorAll('[data-pin-map]').forEach((n) => n.remove());
  const doc = container.ownerDocument;
  for (const m of markers) {
    const el = doc.createElement('div');
    el.dataset.pinMap = String(m.slot);
    Object.assign(el.style, {
      position: 'absolute', left: `${origin.left + m.x}px`, top: `${origin.top + m.y}px`,
      width: `${PIN_MAP_ICON_SIZE}px`, height: `${PIN_MAP_ICON_SIZE}px`, boxSizing: 'border-box',
      background: m.colour, border: '1px solid #000', borderRadius: '50%', pointerEvents: 'none',
    });
    container.appendChild(el);
  }
}

export interface MapPinPlacementConfig {
  /** The canvas's own pixel size (the map art), for scaling the pointer. */
  width: number;
  height: number;
  map: () => { area: MapMarkerArea; placement: MapPlacement };
}

/** DreamWeave right-click (pointerdown, button 2) on the map canvas: SetMap at the clicked coordinates. */
export function attachMapPinPlacement(canvas: HTMLElement, cfg: MapPinPlacementConfig, host: PinsMapHost): void {
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 2 || !host.active()) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const { area, placement } = cfg.map();
    const c = mapPixelToPinCoords(area, (e.clientX - rect.left) * (cfg.width / rect.width), (e.clientY - rect.top) * (cfg.height / rect.height), placement);
    if (!c) return;
    e.preventDefault();
    host.place(c.ns, c.ew);
  });
}

/** A hover pin button on a chat row whose text holds coordinates; clicking it pins the first pair. */
export function decorateChatRowWithPin(row: HTMLElement, text: string, host: PinsMapHost): void {
  if (!host.active() || !chatTextPinCoords(text)) return;
  const doc = row.ownerDocument;
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.dataset.pinChat = '';
  btn.textContent = 'Pin';
  btn.title = 'Place a pin at these coordinates';
  Object.assign(btn.style, {
    position: 'absolute', right: '2px', top: '0', display: 'none', padding: '0 4px', fontSize: '10px',
    lineHeight: '14px', cursor: 'pointer',
  });
  if (!row.style.position) row.style.position = 'relative';
  const show = (on: boolean) => { btn.style.display = on ? 'block' : 'none'; };
  row.addEventListener('mouseenter', () => show(true));
  row.addEventListener('mouseleave', () => show(false));
  // Never steal focus from the chat entry.
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!host.active()) return;
    const c = chatTextPinCoords(text);
    if (c) host.place(c.ns, c.ew);
  });
  row.appendChild(btn);
}

/** Removes every pin icon from `container` (the feature went off). */
export function clearPinMapIcons(container: HTMLElement): void {
  container.querySelectorAll('[data-pin-map]').forEach((n) => n.remove());
}
