/**
 * Item hover popover placement: pure geometry. The popover goes right of the anchor with a gap, flips to the left when
 * it would overflow the right edge, is clamped vertically into the viewport, and is capped at 70% of the viewport height
 * (the view clips what the cap cuts off and fades it).
 *
 * Coordinates: `anchor` and `viewport` are in screen px. `popover` is the popover's unscaled size (HUD px); the HUD
 * scale turns it, and the gap, into screen px. Every output is in screen px. Pass the UNSCALED size (layout
 * offsetWidth/offsetHeight), never a getBoundingClientRect() size taken after the scale applied, or the scale is applied twice.
 */
export const POPOVER_GAP_PX = 6;
export const POPOVER_MAX_HEIGHT_FRACTION = 0.7;

export interface Rect { left: number; top: number; right: number; bottom: number }
export interface Size { width: number; height: number }

export interface PlacementInput {
  anchor: Rect;
  popover: Size;
  viewport: Size;
  hudScale: number;
}

export interface Placement {
  left: number;
  top: number;
  /** Rendered size after the cap: the popover's scaled width and min(scaled height, maxHeight). */
  width: number;
  height: number;
  /** The height cap (70% of the viewport) for the view to apply as max-height. */
  maxHeight: number;
  flipped: boolean;
  /** True when the content is taller than the cap, so the view clips it with a fade. */
  clipped: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export function placePopover(input: PlacementInput): Placement {
  const { anchor, popover, viewport } = input;
  const scale = input.hudScale > 0 && Number.isFinite(input.hudScale) ? input.hudScale : 1;
  const gap = POPOVER_GAP_PX * scale;
  const w = popover.width * scale;
  const maxHeight = viewport.height * POPOVER_MAX_HEIGHT_FRACTION;
  const fullH = popover.height * scale;
  const clipped = fullH > maxHeight;
  const h = clipped ? maxHeight : fullH;

  let left = anchor.right + gap;
  let flipped = false;
  if (left + w > viewport.width) {
    left = anchor.left - gap - w;
    flipped = true;
  }
  // Wider than the room on both sides: keep it on screen rather than off an edge.
  left = clamp(left, 0, Math.max(0, viewport.width - w));
  const top = clamp(anchor.top, 0, Math.max(0, viewport.height - h));

  return { left, top, width: w, height: h, maxHeight, flipped, clipped };
}
