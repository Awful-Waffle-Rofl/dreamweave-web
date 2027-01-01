/**
 * DreamWeave: every window fits the browser. Fit changes what is DRAWN, never what is stored: the stored size is the
 * one the player chose, and a bigger browser draws it again. Pure, HUD design px.
 */
import type { HeightAnchor, Screen } from './snapModel.ts';

/** No window is taller than this share of the HUD. */
export const MAX_HEIGHT_SHARE = 0.95;

export type WantedSize = { w?: number; h?: number };
export type PlayerGeometry = { x?: number; y?: number; w?: number; h?: number };

export function maxWindowHeight(screenH: number): number {
  return Math.floor(screenH * MAX_HEIGHT_SHARE);
}

/**
 * `want` limited to the screen: the width to 100%, the height to 95% and to the room at the docked edge (`anchor`,
 * heightAnchor()'s value). A side that is missing stays missing. The window's own minimum wins over both: the caller
 * applies it afterwards.
 */
export function fitSize(want: WantedSize, screen: Screen, anchor?: HeightAnchor | null): WantedSize {
  const out: WantedSize = {};
  if (want.w !== undefined) out.w = Math.min(want.w, Math.floor(screen.w));
  if (want.h !== undefined) {
    let max = maxWindowHeight(screen.h);
    if (anchor) max = Math.min(max, Math.floor('bottom' in anchor ? anchor.bottom : screen.h - anchor.top));
    out.h = Math.min(want.h, max);
  }
  return out;
}

const KEYS = ['x', 'y', 'w', 'h'] as const;

/**
 * What a player's own move or resize writes. A move writes the place alone, so the stored size stays what the player
 * chose, however small the window is drawn here. A resize writes what it changed, and what nothing was stored for.
 */
export function playerGeometry(
  kind: 'move' | 'resize', before: Required<PlayerGeometry>, after: PlayerGeometry, stored: PlayerGeometry,
): PlayerGeometry {
  if (kind === 'move') return { x: after.x, y: after.y };
  const out: PlayerGeometry = {};
  if (KEYS.every((k) => after[k] === undefined || after[k] === before[k])) return out;
  for (const k of KEYS) {
    if (after[k] !== undefined && (after[k] !== before[k] || stored[k] === undefined)) out[k] = after[k];
  }
  return out;
}
