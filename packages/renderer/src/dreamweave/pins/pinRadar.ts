/**
 * DreamWeave world pins: radar dots. Pure appends onto the radar feed's dot array; the square radar draws any dot
 * flagged `edge` as an arrow on the border when it falls outside the square.
 */
import { radarOffsetFromWorld, RadarBlipShape, type RadarDot } from '../../ui/RadarBlips.js';
import { formatPinDistance, PIN_COLORS, pinWorld } from './pinPlacement.js';
import { PinFlag, type PinEntry } from './pinWire.js';

const pool: RadarDot[] = [];

/**
 * Appends one dot per visible pin. Outdoor pins always show; indoor pins only while the viewer is indoors in the
 * same landblock. Hidden and other-realm pins never. Records are reused frame to frame (guid 0: not selectable).
 * `viewerCellId` is the viewer's cell id (a dungeon's landblock id form 0xXXYYFFFF counts as indoors).
 */
export function appendPinRadarDots(
  out: RadarDot[], entries: readonly PinEntry[], viewer: { x: number; z: number }, viewerCellId: number,
): void {
  const viewerIndoors = (viewerCellId & 0xffff) >= 0x100;
  let n = 0;
  for (const e of entries) {
    if (e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) continue;
    if (e.flags & PinFlag.Indoor) {
      if (!viewerIndoors || (e.cellId >>> 16) !== (viewerCellId >>> 16)) continue;
    }
    const w = pinWorld(e);
    const o = radarOffsetFromWorld(w.x, w.z, viewer.x, viewer.z);
    let d = pool[n];
    if (d === undefined) {
      d = { dx: 0, dz: 0, dy: 0, color: '', guid: 0, shape: RadarBlipShape.Default, name: '' };
      pool[n] = d;
    }
    n++;
    d.dx = o.dx; d.dz = o.dz; d.dy = 0;
    d.color = PIN_COLORS[(e.slot - 1) % PIN_COLORS.length] ?? PIN_COLORS[0]!;
    d.guid = 0;
    d.shape = RadarBlipShape.Default;
    d.name = e.label;
    d.edge = true;
    d.label = formatPinDistance(Math.hypot(o.dx, o.dz));
    out.push(d);
  }
}
