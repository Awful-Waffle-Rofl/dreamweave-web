/**
 * DreamWeave world pins: radar dots. Pure appends onto the radar feed's dot array; the square radar draws any dot
 * flagged `edge` as an arrow on the border when it falls outside the square.
 */
import { landblockX, landblockY } from '@ac/shared';
import { RadarBlipShape, type RadarDot } from '../../ui/RadarBlips.js';
import { formatPinDistance, PIN_COLORS } from './pinPlacement.js';
import { PinFlag, type PinEntry } from './pinWire.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, questPinDecision } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';
import type { NavState } from '../nav/navStore.js';
import { formatDistance } from '../nav/navStepText.js';
import { NAV_COLOR, grayWaypoint, waypointInRealm } from '../nav/navWaypoint.js';

/**
 * Whether a pin shows on the radar for this viewer cell: not hidden or other-realm, and the pins' indoor rule (server rule Player_Pins; the
 * Indoor flag is a dungeon's, a pin inside a building shows like an outdoor one).
 * Shared by the radar dots and the dungeon 3D view so both make the same decision.
 */
export function pinShowsOnRadar(e: PinEntry, viewerCellId: number): boolean {
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  if (e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) return false;
  // Server rule (Player_Pins): no distance when either side is indoors and the landblocks differ.
  const pinIndoor = (e.flags & PinFlag.Indoor) !== 0;
  if ((pinIndoor || viewerIndoors) && (e.cellId >>> 16) !== (viewerCellId >>> 16)) return false;
  if (pinIndoor && !viewerIndoors) return false;
  return true;
}

/** Whether the Nav-to gray waypoint shows on the radar: the inputs and rules appendNavRadarDot uses. */
export function navShowsOnRadar(state: NavState, viewerCellId: number, playerRealm: number | null): boolean {
  const w = grayWaypoint(state); // a quest route's ring is the gold quest dot, not a gray one
  if (!w || !waypointInRealm(w, playerRealm)) return false;
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  if ((w.dungeon || viewerIndoors) && (w.cell >>> 16) !== (viewerCellId >>> 16)) return false;
  if (w.dungeon && !viewerIndoors) return false;
  return true;
}

const pool: RadarDot[] = [];
/** Rounded metres the pooled record's label was last built for (-1: none yet). */
const labelMetres: number[] = [];

/**
 * Appends one dot per visible pin. Outdoor pins show unless the viewer is indoors in another landblock; indoor pins only while the viewer
 * is indoors in the same landblock. Hidden and other-realm pins never. Records are reused frame to frame (guid 0: not selectable).
 * `viewerCellId` is the viewer's cell id (a dungeon's landblock id form 0xXXYYFFFF counts as indoors).
 * The label is the true 3D distance, the same as the beam label. World axes as pinWorld: x east, z north, y height.
 */
export function appendPinRadarDots(
  out: RadarDot[], entries: readonly PinEntry[], viewer: { x: number; y: number; z: number }, viewerCellId: number,
): void {
  let n = 0;
  for (const e of entries) {
    if (!pinShowsOnRadar(e, viewerCellId)) continue;
    // pinWorld / radarOffsetFromWorld, inline: dz is metres SOUTH.
    const dx = landblockX(e.cellId) * 192 + e.x - viewer.x;
    const dz = viewer.z - (landblockY(e.cellId) * 192 + e.y);
    let d = pool[n];
    if (d === undefined) {
      d = { dx: 0, dz: 0, dy: 0, color: '', guid: 0, shape: RadarBlipShape.Pin, name: '' };
      pool[n] = d;
      labelMetres[n] = -1;
    }
    const metres = Math.round(Math.hypot(dx, e.z - viewer.y, dz));
    if (labelMetres[n] !== metres) { labelMetres[n] = metres; d.label = formatPinDistance(metres); }
    n++;
    d.dx = dx; d.dz = dz; d.dy = 0;
    d.color = PIN_COLORS[(e.slot - 1) % PIN_COLORS.length] ?? PIN_COLORS[0]!;
    d.guid = 0;
    d.shape = RadarBlipShape.Pin;
    d.name = e.label;
    d.edge = true;
    out.push(d);
  }
}

/** A target pin's one pooled dot, and the rounded metres its label was built for. */
interface TargetDot { readonly dot: RadarDot; metres: number }
const targetDot = (color: string): TargetDot => ({ dot: { dx: 0, dz: 0, dy: 0, color, guid: 0, shape: RadarBlipShape.Pin, name: '', edge: true }, metres: -1 });
const questDot = targetDot(QUEST_PIN_COLOR);
const killTaskDot = targetDot(KILL_TASK_PIN_COLOR);

/**
 * Appends the quest pin's gold dot when it shows on the radar (questPin.ts questPinDecision: the pins' same-landblock indoor rule;
 * none for an Unreachable pin). `pin` is the effective pin (null: nothing). Edge arrow on the square radar like a player pin. Returns whether it appended.
 */
export function appendQuestPinRadarDot(
  out: RadarDot[], pin: TrackerPin | null, viewer: { x: number; y: number; z: number }, viewerCellId: number,
): boolean {
  return appendTargetDot(out, questDot, pin, viewer, viewerCellId);
}

function appendTargetDot(
  out: RadarDot[], t: TargetDot, pin: TrackerPin | null, viewer: { x: number; y: number; z: number }, viewerCellId: number,
): boolean {
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  if (!pin || !questPinDecision(pin, viewerIndoors, viewerCellId).radar) return false;
  const dx = landblockX(pin.cellId) * 192 + pin.x - viewer.x;
  const dz = viewer.z - (landblockY(pin.cellId) * 192 + pin.y);
  const d = t.dot;
  const metres = Math.round(Math.hypot(dx, pin.z - viewer.y, dz) + (pin.beyondM ?? 0));
  if (t.metres !== metres) { t.metres = metres; d.label = formatPinDistance(metres); }
  d.dx = dx; d.dz = dz;
  d.name = pin.label;
  out.push(d);
  return true;
}

/** The nav waypoint's one pooled dot (a hollow gray ring), and the rounded metres its label was built for. */
let navDot: RadarDot | null = null;
let navLabelMetres = -1;

/**
 * Appends the Nav-to next waypoint as a hollow gray ring (edge arrow on the square radar), when it shows: none without a route, for a
 * NoWaypoint step, in another realm than `playerRealm` (null: unknown, not filtered), or under the pins' indoor rule (a dungeon's waypoint only
 * while the viewer is indoors in the same landblock; no dot when either side is indoors and the landblocks differ). Returns whether it appended.
 */
export function appendNavRadarDot(
  out: RadarDot[], state: NavState, viewer: { x: number; y: number; z: number },
  viewerCellId: number, playerRealm: number | null,
): boolean {
  if (!navShowsOnRadar(state, viewerCellId, playerRealm)) return false;
  const w = grayWaypoint(state)!;
  const dx = landblockX(w.cell) * 192 + w.x - viewer.x;
  const dz = viewer.z - (landblockY(w.cell) * 192 + w.y);
  const d = navDot ??= { dx: 0, dz: 0, dy: 0, color: NAV_COLOR, guid: 0, shape: RadarBlipShape.AllegianceMember, name: '' };
  const metres = Math.round(Math.hypot(dx, w.z - viewer.y, dz) + w.beyond);
  if (navLabelMetres !== metres) { navLabelMetres = metres; d.label = formatDistance(metres); }
  d.dx = dx; d.dz = dz; d.dy = 0;
  d.color = NAV_COLOR;
  d.guid = 0;
  d.shape = RadarBlipShape.AllegianceMember;
  d.name = w.step.label;
  d.edge = true;
  out.push(d);
  return true;
}

export interface PinRadarFeed {
  isDreamWeave: boolean;
  store: { enabled: boolean; entries(): readonly PinEntry[] } | null | undefined;
  viewer: { x: number; y: number; z: number };
  playerInDungeon: boolean;
  dungeonLandblockId: number;
  currentSurfaceCellId: number;
  /** The quest pin (questPin.ts QuestPinWatch; an other-realm target is only its current route leg), or null/absent. */
  questPin?: TrackerPin | null;
  /** A kill task route's pin (killTaskDirections.ts pin), or null/absent. */
  killTaskPin?: TrackerPin | null;
  /** The Nav-to route state and the player's realm (null: unknown), or absent. */
  nav?: { state: NavState; playerRealm: number | null } | null;
}

/** The cell id the radar's pin rules judge the viewer by (a dungeon's landblock id form while indoors in one). */
function feedCell(f: PinRadarFeed): number {
  return (f.playerInDungeon ? f.dungeonLandblockId : f.currentSurfaceCellId) >>> 0;
}

/**
 * What the pin rows (the Pins window and the add-pin popover) take as "the viewer is in a dungeon", where an outdoor pin has no honest
 * distance. Not the radar's indoors test: a viewer inside a building is on the map, so the rows keep their distances.
 */
export function pinRowsViewerInDungeon(f: PinRadarFeed): boolean {
  return f.playerInDungeon;
}

/** One marker for the dungeon 3D view: landblock-local x east, y north, z up (metres). */
export interface DungeonPin { x: number; y: number; z: number; color: string; name: string; kind: 'pin' | 'quest' | 'killTask' | 'nav' }

/** Result of collectDungeonPins; one module-level object, valid until the next call. */
const dungeonResult = { count: 0, questOutside: false };

const isIndoorCell = (cell: number): boolean => (cell & 0xffff) >= 0x100;

/** Writes one marker into `out[n]` (creating the record only while the array is still cold). */
function putDungeonPin(
  out: DungeonPin[], n: number, x: number, y: number, z: number, color: string, name: string, kind: DungeonPin['kind'],
): void {
  let d = out[n];
  if (d === undefined) { d = { x: 0, y: 0, z: 0, color: '', name: '', kind }; out[n] = d; }
  d.x = x; d.y = y; d.z = z; d.color = color; d.name = name; d.kind = kind;
}

/**
 * Dungeon-only (viewer indoors): the pins, quest pin, kill task pin and nav waypoint feedPinRadar shows (same decisions, order, colours and names)
 * that sit in an indoor cell of the viewer's landblock, with z kept and positions landblock-local. Outdoor pins pass the radar rule
 * but live in a different frame from the dungeon, so they are left out. Writes into `out[0..count)`, reusing its records (entries
 * past `count` are stale). `questOutside`: a quest pin exists but is not in this dungeon (not for an unreachable one). The returned
 * object is reused: valid until the next call. Allocation-free once `out` is warm.
 */
export function collectDungeonPins(out: DungeonPin[], f: PinRadarFeed): { count: number; questOutside: boolean } {
  const r = dungeonResult;
  r.count = 0; r.questOutside = false;
  if (!f.isDreamWeave) return r;
  const cell = feedCell(f);
  let n = 0;
  if (f.store && f.store.enabled) {
    const entries = f.store.entries();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (!isIndoorCell(e.cellId) || !pinShowsOnRadar(e, cell)) continue;
      putDungeonPin(out, n++, e.x, e.y, e.z, PIN_COLORS[(e.slot - 1) % PIN_COLORS.length] ?? PIN_COLORS[0]!, e.label, 'pin');
    }
  }
  const q = f.questPin;
  if (q) {
    if (isIndoorCell(q.cellId) && questPinDecision(q, isIndoorCell(cell), cell).radar) {
      putDungeonPin(out, n++, q.x, q.y, q.z, QUEST_PIN_COLOR, q.label, 'quest');
    } else if (q.mode !== 'unreachable') r.questOutside = true;
  }
  const k = f.killTaskPin;
  if (k && isIndoorCell(k.cellId) && questPinDecision(k, isIndoorCell(cell), cell).radar) {
    putDungeonPin(out, n++, k.x, k.y, k.z, KILL_TASK_PIN_COLOR, k.label, 'killTask');
  }
  if (f.nav && navShowsOnRadar(f.nav.state, cell, f.nav.playerRealm)) {
    const w = grayWaypoint(f.nav.state)!;
    if (isIndoorCell(w.cell)) putDungeonPin(out, n++, w.x, w.y, w.z, NAV_COLOR, w.step.label, 'nav');
  }
  r.count = n;
  return r;
}

/** main.ts's per-frame hook: appends pin dots when DreamWeave's pins are on. Returns whether it appended. */
export function feedPinRadar(out: RadarDot[], f: PinRadarFeed): boolean {
  if (!f.isDreamWeave) return false;
  const cell = feedCell(f);
  let did = false;
  if (f.store && f.store.enabled) { appendPinRadarDots(out, f.store.entries(), f.viewer, cell); did = true; }
  if (f.questPin && appendQuestPinRadarDot(out, f.questPin, f.viewer, cell)) did = true;
  if (f.killTaskPin && appendTargetDot(out, killTaskDot, f.killTaskPin, f.viewer, cell)) did = true;
  if (f.nav && appendNavRadarDot(out, f.nav.state, f.viewer, cell, f.nav.playerRealm)) did = true;
  return did;
}
