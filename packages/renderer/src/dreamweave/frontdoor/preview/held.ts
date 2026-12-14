/**
 * DreamWeave front door preview: the items a character holds (look.held, additive to summaries contract v1), hung on
 * the select doll's figure the way the world hangs the local player's wielded items: the figure Setup's HoldingLocations
 * entry for the item's ParentLocation names the part and the holding frame (acgl2's `ServerObjects.attach` reads it), and
 * the item is its OWN object from its own setup, Placement, scale and ObjDesc.
 *
 * Held pieces come only from the player's own portal.dat (figure.ts prepareLook reads them through the local
 * overlay; the hosted set never carries them and is never asked). Every held item is best effort: one that is not
 * fully resolved, whose figure has no holding location for it, or whose build throws or reads a file that is not
 * there is skipped on its own. The body never depends on it, and it never counts toward the look's status.
 */
import { buildAppearanceOverrides } from '@ac/world-geom/appearance.js';
import type { CreatureFigure } from '../../acgl2/creatureViews.js';

/** One held item, as the summary carries it (select/summaries.ts HeldItem; sub-palette offset / length in WIRE bytes). */
export interface HeldItemLook {
  loc: number;
  placement: number;
  setup: number;
  scale: number;
  palette: number;
  sub_palettes: ReadonlyArray<{ id: number; offset: number; length: number }>;
  texture_changes: ReadonlyArray<{ part: number; old: number; new: number }>;
  anim_parts: ReadonlyArray<{ part: number; model: number }>;
}

/** Wire sub-palette bytes -> webAC's parsed colour units (figure.ts SUBPALETTE_WIRE_SCALE). */
const WIRE_SCALE = 8;

/** The root ids a build of one held item reads (its setup's closure carries its parts). Zero ids are left out. */
export function heldRoots(item: HeldItemLook): number[] {
  const out = new Set<number>();
  const add = (id: number): void => { if (id) out.add(id >>> 0); };
  add(item.setup);
  add(item.palette);
  for (const s of item.sub_palettes) add(s.id);
  for (const t of item.texture_changes) add(t.new);
  for (const a of item.anim_parts) add(a.model);
  return [...out];
}

/** One held item as the view hangs it: its own figure, the figure Setup's holding location and the item's own placement. */
export interface HeldFigure {
  figure: CreatureFigure;
  location: number;
  placement: number;
}

/**
 * A held item as the figure an acgl2 view takes: its own setup at its scale, its ObjDesc's part changes and its texture and palette changes (the wielded
 * item's CreateObject slice). Null for an item with no setup.
 */
export function heldFigureOf(item: HeldItemLook, loadPaletteColors: (id: number) => number[] | null): CreatureFigure | null {
  if (!item.setup) return null;
  const o = buildAppearanceOverrides({
    basePalette: item.palette,
    subPalettes: item.sub_palettes.map((s) => ({ paletteId: s.id, offset: s.offset * WIRE_SCALE, length: s.length * WIRE_SCALE })),
    textureChanges: item.texture_changes.map((t) => ({ partIndex: t.part, oldTexture: t.old, newTexture: t.new })),
    animPartChanges: item.anim_parts.map((a) => ({ partIndex: a.part, partId: a.model })),
  }, loadPaletteColors);
  const animPartChanges: Array<{ partIndex: number; partId: number }> = [];
  (o.partChanges ?? new Map<number, number>()).forEach((partId, partIndex) => { animPartChanges.push({ partIndex, partId }); });
  return {
    setupId: item.setup >>> 0,
    objScale: Number.isFinite(item.scale) && item.scale > 0 ? item.scale : 1,
    desc: { animPartChanges },
    appearance: { perPartTextureOverrides: o.perPartTextureOverrides ?? new Map(), paletteColors: o.paletteColors ?? undefined },
  };
}
