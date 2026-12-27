/**
 * DreamWeave world pins on the two MapView hosts (the enhanced map panel and the World Map window), and the map click
 * that opens the add-pin popover. Pure helpers plus one small source: the entry point is
 * `openMapPopover(gid, at)`, called from a host that has already decided the click is not a teleport.
 */
import { getOutsideLcoord, gidToLcoord, mapCoordinateText, mapCoordsOfCell } from '../../ui/MapMarkers.js';
import { houseToMapHouse } from '../map/mapCells.js';
import type { MapPin } from '../map/MapView.js';
import { PIN_COLORS } from './pinPlacement.js';
import { openPinPopover, type PinPlace } from './PinPopover.js';
import type { PinAnchorRect } from './pinPopoverModel.js';
import type { PinStore } from './pinStore.js';
import { PinFlag, type PinEntry } from './pinWire.js';
import { QUEST_PIN_COLOR, questPinDecision, questPinMapVisible } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';

/** The side of the box the popover is anchored to around a map click (px). */
export const MAP_PIN_ANCHOR_PX = 8;

const round1 = (v: number): number => Math.round(v * 10) / 10 + 0;

/**
 * The pins a map draws, in slot order: not Hidden and not in another realm. An indoor pin draws at its landblock's outdoor
 * cell under its position; one with no such cell is skipped. The server marks OtherRealm itself, so no viewer realm is needed here. A pin sits on its landscape
 * cell's centre; the colour is the slot's.
 */
export function pinsToMapPins(entries: readonly PinEntry[]): MapPin[] {
  const out: MapPin[] = [];
  for (const e of entries) {
    if (e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) continue;
    // An indoor cell id is no landscape cell: it sits at its landblock's outdoor cell under (x, y), a building at its spot.
    const l = gidToLcoord(e.cellId) ?? getOutsideLcoord({ cell: e.cellId, x: e.x, y: e.y });
    if (!l) continue;
    out.push({ cell: houseToMapHouse(l.x, l.y), color: PIN_COLORS[e.slot - 1] ?? PIN_COLORS[0]!, label: e.label });
  }
  return out;
}

/**
 * The quest pin as a map pin (the effective pin; null for none): a gold diamond, or an X at an unreachable target. Null when it has no
 * landscape cell. Same cell rule as the player pins: an indoor pin sits at its landblock's outdoor cell, but only while the viewer is in
 * that landblock (`viewerCellId`, the radar's viewer cell): a dungeon's "outside" cell is no place on the world map, so from anywhere
 * else an indoor pin has no dot. An omitted `viewerCellId` is the viewer being elsewhere. A kill task route's pin is the same mark in its own `color`.
 */
export function questMapPin(pin: TrackerPin | null, viewerCellId = 0, color = QUEST_PIN_COLOR): MapPin | null {
  const kind = pin ? questPinDecision(pin, false, 0).map : null;
  if (!pin || !kind) return null;
  if (!questPinMapVisible(pin, viewerCellId)) return null;
  const l = gidToLcoord(pin.cellId) ?? getOutsideLcoord({ cell: pin.cellId, x: pin.x, y: pin.y });
  if (!l) return null;
  return { cell: houseToMapHouse(l.x, l.y), color, label: pin.label, kind: kind === 'x' ? 'quest-x' : 'quest' };
}

/** The pins both maps draw: the Nav-to route marks (drawn under the rest), the player pins, then the quest pin and a kill task route's pin when there is one. */
export function combineMapPins(pins: readonly MapPin[], quest: MapPin | null, nav: readonly MapPin[] = [], killTask: MapPin | null = null): readonly MapPin[] {
  return quest || killTask || nav.length > 0 ? [...nav, ...pins, ...(quest ? [quest] : []), ...(killTask ? [killTask] : [])] : pins;
}

/** An 8 px box centred on a click, in client px. */
export function pinAnchorAt(at: { clientX: number; clientY: number }): PinAnchorRect {
  const half = MAP_PIN_ANCHOR_PX / 2;
  return { left: at.clientX - half, top: at.clientY - half, width: MAP_PIN_ANCHOR_PX, height: MAP_PIN_ANCHOR_PX };
}

/** The place for map coordinates: the label is the coordinate text, e.g. `42.1N, 33.6E`. */
export function pinPlaceOfCoords(northSouth: number, eastWest: number): PinPlace {
  const ns = round1(northSouth);
  const ew = round1(eastWest);
  return { northSouth: ns, eastWest: ew, label: mapCoordinateText({ ns, ew }) };
}

/** The place at the centre of an outdoor landscape cell (a map click's cell id), or null for an id that is not one. */
export function pinPlaceOfGid(gid: number): PinPlace | null {
  const l = gidToLcoord(gid);
  if (!l) return null;
  const c = mapCoordsOfCell(l.x, l.y);
  return pinPlaceOfCoords(c.ns, c.ew);
}

/** Opens the popover for a map click on cell `gid` at client position `at`. Nothing for null or a non-outdoor id. */
export function openMapPopover(gid: number | null, at: { clientX: number; clientY: number }): void {
  if (gid === null) return;
  const place = pinPlaceOfGid(gid);
  if (place) openPinPopover(pinAnchorAt(at), place);
}

/** Opens the popover for map coordinates (the retail map's pixel resolves to these) at client position `at`. */
export function openMapPopoverAtCoords(northSouth: number, eastWest: number, at: { clientX: number; clientY: number }): void {
  openPinPopover(pinAnchorAt(at), pinPlaceOfCoords(northSouth, eastWest));
}

/**
 * The map pins of one PinStore, rebuilt only when `store.version` changed, with listeners told once per change. A map
 * that is created later reads `pins` for the current list.
 */
export class MapPinSource {
  private built = -1;
  private told = -1;
  private cached: readonly MapPin[] = [];
  private listeners: Array<(pins: readonly MapPin[]) => void> = [];
  private readonly unsub: () => void;

  constructor(private readonly store: Pick<PinStore, 'version' | 'enabled' | 'entries' | 'subscribe'>) {
    this.unsub = store.subscribe(() => this.refresh());
  }

  /** The current pins (empty while the server has pins off). */
  get pins(): readonly MapPin[] {
    this.rebuild();
    return this.cached;
  }

  onChange(fn: (pins: readonly MapPin[]) => void): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((l) => l !== fn); };
  }

  /** Tells the listeners, but only when the store's version moved since the last build. */
  refresh(): void {
    const v = this.store.version;
    if (v === this.told) return;
    this.told = v;
    this.rebuild();
    for (const l of this.listeners.slice()) l(this.cached);
  }

  dispose(): void { this.unsub(); this.listeners = []; }

  private rebuild(): void {
    const v = this.store.version;
    if (v === this.built) return;
    this.built = v;
    this.cached = this.store.enabled ? pinsToMapPins(this.store.entries()) : [];
  }
}
