/**
 * DreamWeave world pins: radar dots. Pure appends onto the radar feed's dot array; the square radar draws any dot
 * flagged `edge` as an arrow on the border when it falls outside the square.
 */
import { landblockX, landblockY } from '@ac/shared';
import { RadarBlipShape, type RadarDot } from '../../ui/RadarBlips.js';
import { formatPinDistance, PIN_COLORS } from './pinPlacement.js';
import { PinFlag, type PinEntry } from './pinWire.js';
import { QUEST_PIN_COLOR, questPinDecision } from '../quests/questPin.js';
import type { TrackerPin } from '../quests/questTracker.js';
import type { NavState } from '../nav/navStore.js';
import { formatDistance } from '../nav/navStepText.js';
import { NAV_COLOR, nextWaypoint, waypointInRealm, type NavTarget } from '../nav/navWaypoint.js';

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
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  let n = 0;
  for (const e of entries) {
    if (e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) continue;
    // Server rule (Player_Pins): no distance when either side is indoors and the landblocks differ.
    const pinIndoor = (e.flags & PinFlag.Indoor) !== 0;
    if ((pinIndoor || viewerIndoors) && (e.cellId >>> 16) !== (viewerCellId >>> 16)) continue;
    if (pinIndoor && !viewerIndoors) continue;
    // pinWorld / radarOffsetFromWorld, inline: dz is metres SOUTH.
    const dx = landblockX(e.cellId) * 192 + e.x - viewer.x;
    const dz = viewer.z - (landblockY(e.cellId) * 192 + e.y);
    let d = pool[n];
    if (d === undefined) {
      d = { dx: 0, dz: 0, dy: 0, color: '', guid: 0, shape: RadarBlipShape.Default, name: '' };
      pool[n] = d;
      labelMetres[n] = -1;
    }
    const metres = Math.round(Math.hypot(dx, e.z - viewer.y, dz));
    if (labelMetres[n] !== metres) { labelMetres[n] = metres; d.label = formatPinDistance(metres); }
    n++;
    d.dx = dx; d.dz = dz; d.dy = 0;
    d.color = PIN_COLORS[(e.slot - 1) % PIN_COLORS.length] ?? PIN_COLORS[0]!;
    d.guid = 0;
    d.shape = RadarBlipShape.Default;
    d.name = e.label;
    d.edge = true;
    out.push(d);
  }
}

/** The quest pin's one pooled dot, and the rounded metres its label was built for. */
let questDot: RadarDot | null = null;
let questLabelMetres = -1;

/**
 * Appends the quest pin's gold dot when it shows on the radar (questPin.ts questPinDecision: the pins' same-landblock indoor rule;
 * none for an Unreachable pin). `pin` is the effective pin (null: nothing). Edge arrow on the square radar like a player pin. Returns whether it appended.
 */
export function appendQuestPinRadarDot(
  out: RadarDot[], pin: TrackerPin | null, viewer: { x: number; y: number; z: number }, viewerCellId: number,
): boolean {
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  if (!pin || !questPinDecision(pin, viewerIndoors, viewerCellId).radar) return false;
  const dx = landblockX(pin.cellId) * 192 + pin.x - viewer.x;
  const dz = viewer.z - (landblockY(pin.cellId) * 192 + pin.y);
  const d = questDot ??= { dx: 0, dz: 0, dy: 0, color: QUEST_PIN_COLOR, guid: 0, shape: RadarBlipShape.Default, name: '' };
  const metres = Math.round(Math.hypot(dx, pin.z - viewer.y, dz));
  if (questLabelMetres !== metres) { questLabelMetres = metres; d.label = formatPinDistance(metres); }
  d.dx = dx; d.dz = dz; d.dy = 0;
  d.color = QUEST_PIN_COLOR;
  d.guid = 0;
  d.shape = RadarBlipShape.Default;
  d.name = pin.label;
  d.edge = true;
  out.push(d);
  return true;
}

/** The nav waypoint's one pooled dot (a hollow gray ring), and the rounded metres its label was built for. */
let navDot: RadarDot | null = null;
let navLabelMetres = -1;

/**
 * Appends the Nav-to next waypoint as a hollow gray ring (edge arrow on the square radar), when it shows: none without a route, for a
 * NoWaypoint step, in another realm than `playerRealm` (null: unknown, not filtered), or under the pins' indoor rule (an indoor waypoint only
 * while the viewer is indoors in the same landblock; no dot when either side is indoors and the landblocks differ). Returns whether it appended.
 */
export function appendNavRadarDot(
  out: RadarDot[], state: NavState, target: NavTarget | null, viewer: { x: number; y: number; z: number },
  viewerCellId: number, playerRealm: number | null,
): boolean {
  const w = nextWaypoint(state, target);
  if (!w || !waypointInRealm(w, playerRealm)) return false;
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  if ((w.indoor || viewerIndoors) && (w.cell >>> 16) !== (viewerCellId >>> 16)) return false;
  if (w.indoor && !viewerIndoors) return false;
  const dx = landblockX(w.cell) * 192 + w.x - viewer.x;
  const dz = viewer.z - (landblockY(w.cell) * 192 + w.y);
  const d = navDot ??= { dx: 0, dz: 0, dy: 0, color: NAV_COLOR, guid: 0, shape: RadarBlipShape.AllegianceMember, name: '' };
  const metres = Math.round(Math.hypot(dx, w.z - viewer.y, dz));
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
  /** The quest pin (questPin.ts effectiveQuestPin), or null/absent. */
  questPin?: TrackerPin | null;
  /** The Nav-to route state, its target and the player's realm (null: unknown), or absent. */
  nav?: { state: NavState; target: NavTarget | null; playerRealm: number | null } | null;
}

/** main.ts's per-frame hook: appends pin dots when DreamWeave's pins are on. Returns whether it appended. */
export function feedPinRadar(out: RadarDot[], f: PinRadarFeed): boolean {
  if (!f.isDreamWeave) return false;
  const cell = (f.playerInDungeon ? f.dungeonLandblockId : f.currentSurfaceCellId) >>> 0;
  let did = false;
  if (f.store && f.store.enabled) { appendPinRadarDots(out, f.store.entries(), f.viewer, cell); did = true; }
  if (f.questPin && appendQuestPinRadarDot(out, f.questPin, f.viewer, cell)) did = true;
  if (f.nav && appendNavRadarDot(out, f.nav.state, f.nav.target, f.viewer, cell, f.nav.playerRealm)) did = true;
  return did;
}
