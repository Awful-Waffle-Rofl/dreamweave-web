/**
 * Marks an item cell for the hover popover. The six HUD surfaces that show appraisable items call
 * `markItemPopoverCell` on the element that carries the cell's tooltip; nothing else about the cell changes.
 * The controller's one delegated listener finds marked cells with `closest('[data-ac-item-guid]')`.
 *
 * Also owns the single switch that hides the name-only tooltip on marked cells while the popover is on.
 */

/** The only surfaces that mark cells (closed set: the wiring test pins one cell per name). */
export type ItemPopoverSurface = 'pack' | 'paperdoll' | 'sidepack' | 'loot' | 'trade' | 'vendor';

export const ITEM_POPOVER_SURFACES: readonly ItemPopoverSurface[] = ['pack', 'paperdoll', 'sidepack', 'loot', 'trade', 'vendor'];

export const ITEM_GUID_ATTR = 'data-ac-item-guid';
export const ITEM_SURFACE_ATTR = 'data-ac-item-surface';

/** Stamps the cell with its object's guid (decimal, unsigned) and surface. */
export function markItemPopoverCell(cell: HTMLElement, guid: number, surface: ItemPopoverSurface): void {
  cell.dataset.acItemGuid = String(guid >>> 0);
  cell.dataset.acItemSurface = surface;
}

/** The marked cell's guid and surface, or null when the element is not marked (or carries a bad value). */
export function readItemPopoverCell(cell: HTMLElement): { guid: number; surface: ItemPopoverSurface } | null {
  const raw = cell.dataset.acItemGuid;
  const surface = cell.dataset.acItemSurface as ItemPopoverSurface | undefined;
  if (raw === undefined || !surface || !ITEM_POPOVER_SURFACES.includes(surface)) return null;
  if (!/^\d+$/.test(raw)) return null;
  const guid = Number(raw);
  return guid > 0 && guid <= 0xffffffff ? { guid, surface } : null;
}

let popoverOwnsTooltips = false;

/** The controller turns this on while the popover is enabled and wired, and off when it is disabled or disposed. */
export function setItemPopoverOwnsTooltips(on: boolean): void {
  popoverOwnsTooltips = on;
}

/** True when `el` is a marked item cell whose name tooltip the popover replaces. Unmarked elements are never affected. */
export function itemPopoverReplacesTooltip(el: HTMLElement): boolean {
  return popoverOwnsTooltips && el.dataset.acItemGuid !== undefined;
}
