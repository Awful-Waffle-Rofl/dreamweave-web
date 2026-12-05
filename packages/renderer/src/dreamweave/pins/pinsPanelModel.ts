/**
 * DreamWeave world pins: the panel's pure model (rows, row actions) and the Pin selected target action. No DOM.
 * Distances are the TRUE 3D distance, so the beam label, the radar, this panel and the server's /pin list agree.
 */
import { QUEST_TRACKER_DOCK_RIGHT, QUEST_TRACKER_WIDTH } from '../quests/questTrackerPanelModel.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from './pinWire.js';
import { PIN_COLORS, bearing8, formatPinDistance, pinWorld, type Vec3 } from './pinPlacement.js';

export const PINS_OFF_TEXT = 'Pins are turned off.';
export const PINS_SELECT_TARGET_TEXT = 'Select a target first.';
export const PIN_SLOTS = 5;

export interface PinsPanelRow {
  slot: number;
  colour: string;
  label: string;
  /** '1.4 km NE' | '312 m E' | 'inside <place>' | 'another realm' | 'outside' (an outdoor pin seen from indoors) | '' (an empty slot). */
  where: string;
  isQuest: boolean;
  hidden: boolean;
  empty: boolean;
}

export type PinsPanelAction = 'hide' | 'show' | 'clear' | 'rename';

/** Always PIN_SLOTS rows, slot order. A disabled store (the server has the feature off) shows every row empty. */
export function pinsPanelRows(entries: readonly PinEntry[], enabled: boolean, viewer: Vec3, viewerIndoors: boolean): PinsPanelRow[] {
  const rows: PinsPanelRow[] = [];
  for (let slot = 1; slot <= PIN_SLOTS; slot++) {
    const colour = PIN_COLORS[slot - 1];
    const e = enabled ? entries.find((x) => x.slot === slot) : undefined;
    if (!e) { rows.push({ slot, colour, label: '', where: '', isQuest: false, hidden: false, empty: true }); continue; }
    rows.push({
      slot, colour, label: e.label, where: pinWhere(e, viewer, viewerIndoors),
      isQuest: (e.flags & PinFlag.Quest) !== 0, hidden: (e.flags & PinFlag.Hidden) !== 0, empty: false,
    });
  }
  return rows;
}

function pinWhere(e: PinEntry, viewer: Vec3, viewerIndoors: boolean): string {
  if (e.flags & PinFlag.OtherRealm) return 'another realm';
  if (e.flags & PinFlag.Indoor) return `inside ${e.place || 'a dungeon'}`;
  if (viewerIndoors) return 'outside'; // dungeon coordinates do not relate to the outdoor map: no honest distance
  const p = pinWorld(e);
  const dx = p.x - viewer.x;
  const dz = p.z - viewer.z;
  const dist = Math.hypot(dx, p.y - viewer.y, dz);
  return `${formatPinDistance(dist)} ${bearing8(dx, viewer.z - p.z)}`;
}

/** What a row offers: hide or show for any pin; clear and rename only for a player's own (a quest pin is the server's). */
export function pinsPanelActions(row: PinsPanelRow): PinsPanelAction[] {
  if (row.empty) return [];
  const out: PinsPanelAction[] = [row.hidden ? 'show' : 'hide'];
  if (!row.isQuest) out.push('clear', 'rename');
  return out;
}

export interface PinSelectedTargetDeps {
  /** The kill switch: when present and false, nothing is sent and the pins-off line is said instead. */
  enabled?(): boolean;
  /** The selected object's guid, 0 for none. */
  selectedGuid(): number;
  request(req: PinRequestArgs): void;
  /** A local chat line (the client-side system message). */
  say(text: string): void;
}

/** The Pin target button and the Pin selected target keybind. */
export function pinSelectedTarget(d: PinSelectedTargetDeps): void {
  if (d.enabled && !d.enabled()) { d.say(PINS_OFF_TEXT); return; }
  const guid = d.selectedGuid() >>> 0;
  if (!guid) { d.say(PINS_SELECT_TARGET_TEXT); return; }
  d.request({ op: PinOp.SetTarget, targetGuid: guid });
}

/** The Pins panel's width (px) and the gap kept between it and the quest tracker overlay at their default spots. */
export const PINS_PANEL_WIDTH = 290;
export const PINS_PANEL_OVERLAY_GAP = 12;
export const PINS_PANEL_TOP = 140;

/**
 * The default `right` offset (px) of the Pins panel: left of the quest tracker overlay's dock column (its margin, width and a gap), so
 * the two never open on top of each other. On a viewport too narrow to hold both side by side it falls back to the overlay's own margin
 * (the old spot), where the overlay's dock rule moves the overlay below it. Saved or dragged positions never use this.
 */
export function pinsPanelDefaultRight(viewportWidth: number): number {
  const beside = QUEST_TRACKER_DOCK_RIGHT + QUEST_TRACKER_WIDTH + PINS_PANEL_OVERLAY_GAP;
  return viewportWidth >= beside + PINS_PANEL_WIDTH + 8 ? beside : QUEST_TRACKER_DOCK_RIGHT;
}
