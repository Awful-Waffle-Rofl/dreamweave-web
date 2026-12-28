/**
 * DreamWeave world pins: the add-pin popover's pure model (slot states, tips, placement). No DOM.
 */
import { PinFlag, type PinEntry } from './pinWire.js';
import { PIN_COLORS, type Vec3 } from './pinPlacement.js';
import { PIN_SLOTS, pinsPanelRows } from './pinsPanelModel.js';

export interface PinSlotView {
  slot: number;
  color: string;
  /** empty: dashed ring; used: filled; quest: faded and disabled; armed: a used slot waiting for its second click. */
  state: 'empty' | 'used' | 'quest' | 'armed';
  tip: string;
}

/** The five circles in slot order. `armed` only takes effect on a used (non-quest) slot. */
export function pinPopoverSlots(entries: readonly PinEntry[], armed: number | null, viewer: Vec3, viewerInDungeon: boolean): PinSlotView[] {
  const rows = pinsPanelRows(entries, true, viewer, viewerInDungeon);
  const out: PinSlotView[] = [];
  for (let i = 0; i < PIN_SLOTS; i++) {
    const r = rows[i];
    const e = entries.find((x) => x.slot === r.slot);
    const color = PIN_COLORS[i];
    if (!e) { out.push({ slot: r.slot, color, state: 'empty', tip: `${r.slot} - pin here` }); continue; }
    if ((e.flags & PinFlag.Quest) !== 0) { out.push({ slot: r.slot, color, state: 'quest', tip: `${r.label} - quest pin` }); continue; }
    if (armed === r.slot) { out.push({ slot: r.slot, color, state: 'armed', tip: `Move ${r.label} here?` }); continue; }
    out.push({ slot: r.slot, color, state: 'used', tip: `${r.slot} ${r.label} - ${r.where}` });
  }
  return out;
}

export interface PinAnchorRect { left: number; top: number; width: number; height: number }

/** Pointer height plus the gap kept between the pointer tip and the anchor. */
export const PIN_POPOVER_POINTER_PX = 7;
export const PIN_POPOVER_GAP_PX = 4;
const EDGE_PX = 4;
/** Keeps the pointer clear of the bar's rounded ends. */
const POINTER_INSET_PX = 14;

/**
 * Where the bar goes. Above the anchor when the space above holds the bar plus its pointer, else below. It never
 * overlaps the anchor rect and is clamped horizontally on screen; `pointerX` (bar-relative) aims at the anchor's centre.
 */
export function pinPopoverPlacement(
  anchor: PinAnchorRect, bar: { w: number; h: number }, screen: { w: number; h: number },
): { x: number; y: number; below: boolean; pointerX: number } {
  const need = bar.h + PIN_POPOVER_POINTER_PX + PIN_POPOVER_GAP_PX;
  const below = anchor.top < need;
  let y = below ? anchor.top + anchor.height + PIN_POPOVER_POINTER_PX + PIN_POPOVER_GAP_PX : anchor.top - need;
  if (below) y = Math.min(y, Math.max(0, screen.h - bar.h)); // the anchor already sits near the top, so this only trims overflow
  const centre = anchor.left + anchor.width / 2;
  const x = Math.max(EDGE_PX, Math.min(centre - bar.w / 2, screen.w - bar.w - EDGE_PX));
  const pointerX = Math.max(POINTER_INSET_PX, Math.min(centre - x, bar.w - POINTER_INSET_PX));
  return { x, y, below, pointerX };
}
