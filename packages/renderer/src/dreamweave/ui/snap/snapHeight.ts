/**
 * DreamWeave UI window snapping: how tall a panel that grows with its content may get. It stops above the windows it has to
 * keep clear and scrolls instead (Kill Tasks, Pins). Everything is in the px of the panel's own layer.
 */
export interface HeightRect { x: number; y: number; w: number; h: number }

export interface HeightCapOpts {
  root: HTMLElement;
  /** The panel's width. */
  w: number;
  /** The smallest height the cap goes to. */
  minH: number;
  /** The height of the screen. Read only when the panel is not held by its bottom edge. */
  screenH(): number;
  placeFor?(w: number, h: number): { x: number; y: number } | null;
  keepClear?(): ReadonlyArray<HeightRect>;
}

/**
 * Where the snap layout holds a panel of this width: its top left at the smallest height and, when it is held by its bottom
 * edge (a screen or window snap that puts a taller window higher), that edge.
 */
export function heldSpot(o: Pick<HeightCapOpts, 'root' | 'w' | 'minH' | 'placeFor'>): { x: number; y: number; bottom: number | null } {
  const a = o.placeFor?.(o.w, o.minH);
  const b = o.placeFor?.(o.w, o.minH + 1);
  if (!a || !b) return { x: parseInt(o.root.style.left, 10) || 0, y: parseInt(o.root.style.top, 10) || 0, bottom: null };
  return { x: a.x, y: a.y, bottom: a.y - b.y === 1 ? a.y + o.minH : null };
}

/** The height between a panel's top and the screen's bottom, or the top of a window it has to keep clear. */
function roomBelow(o: HeightCapOpts, x: number, y: number): number {
  let floor = o.screenH();
  for (const r of o.keepClear?.() ?? []) if (r.x < x + o.w && x < r.x + r.w && r.y > y) floor = Math.min(floor, r.y);
  return floor - y;
}

/** Sets the panel's max-height. Never from its current height: a panel held by its bottom edge could not grow again. */
export function capHeight(o: HeightCapOpts): void {
  const held = heldSpot(o);
  o.root.style.maxHeight = `${Math.max(o.minH, held.bottom ?? roomBelow(o, held.x, held.y))}px`;
}
