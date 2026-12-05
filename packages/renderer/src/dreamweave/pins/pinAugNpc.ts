/**
 * DreamWeave world pins: the augmentation-row entry point. A row in Character Information's augmentation list names the
 * NPCs who grant it; a click pins the nearest one that has map coordinates. The coordinates are the table's text
 * ('88.0S, 67.2W'), read with parseMapCoordsText (north and east positive). The pin's label is the NPC's name. An `approx`
 * NPC is not marked as approximate in the popover (its tips carry no place name of their own); the augmentation tooltip already says "about".
 */
import { parseMapCoordsText } from '@ac/shared';
import type { AugNpc } from '../ui/charInfoAugs/augTable.js';
import { openPinPopover } from './PinPopover.js';

export interface NsEw { ns: number; ew: number }

/**
 * The NPC nearest `viewer` among those whose coordinates parse, or null when none do. With no viewer position the first
 * NPC with coordinates is used.
 */
export function nearestAugNpc(npcs: readonly AugNpc[], viewer: NsEw | null): AugNpc | null {
  let best: AugNpc | null = null;
  let bestD = Infinity;
  for (const n of npcs) {
    const c = n.coords === null ? null : parseMapCoordsText(n.coords);
    if (!c) continue;
    if (!viewer) return n;
    const d = (c.ns - viewer.ns) ** 2 + (c.ew - viewer.ew) ** 2;
    if (d < bestD) { best = n; bestD = d; }
  }
  return best;
}

/** Opens the add-pin popover for `npc`, anchored to the clicked row's box. Nothing for an NPC without coordinates. */
export function openAugNpcPopover(npc: AugNpc, rowRect: { left: number; top: number; width: number; height: number }): void {
  const c = npc.coords === null ? null : parseMapCoordsText(npc.coords);
  if (!c) return;
  openPinPopover(
    { left: rowRect.left, top: rowRect.top, width: rowRect.width, height: rowRect.height },
    { northSouth: c.ns, eastWest: c.ew, label: npc.name },
  );
}
