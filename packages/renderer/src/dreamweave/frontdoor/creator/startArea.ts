/**
 * The creator has no starting-town picker: every new character starts in Holtburg, looked up BY NAME in the
 * catalog's start areas (the index is the dat's StarterAreas order, which the catalog publishes, not a constant here).
 *
 * ACE does not validate the chosen start area against the heritage: PlayerFactory.Create indexes
 * `StarterAreas[(int)startArea]` directly (no bounds or heritage check). The restriction below is the catalog's own
 * rule (heritage `primary_start_areas` / `secondary_start_areas`, which ChargenPresetValidator enforces on presets),
 * kept here so the creator never sends a town the catalog does not offer that heritage (the Olthoi start in their lair).
 */
import type { ChargenCatalog } from '../../onboarding/catalog.js';
import { heritageOf } from '../../onboarding/catalog.js';
import { startAreasFor } from '../../onboarding/creatorState.js';

export const DEFAULT_TOWN = 'Holtburg';

export interface StartAreaChoice {
  index: number;
  /** The town's name from the catalog (what "Starts in ..." shows). */
  name: string;
  /** True when Holtburg was not usable and the heritage's first primary area was used instead. */
  fellBack: boolean;
}

export function townIndex(catalog: ChargenCatalog, town = DEFAULT_TOWN): number | null {
  const want = town.toLowerCase();
  return catalog.rules.start_areas.find((a) => a.name.toLowerCase() === want)?.index ?? null;
}

const nameOf = (catalog: ChargenCatalog, index: number): string => catalog.rules.start_areas.find((a) => a.index === index)?.name ?? DEFAULT_TOWN;

/**
 * The start area to send for `heritageId`: Holtburg when the catalog lists it and the heritage may start there,
 * else the heritage's first primary start area (then its first allowed one, then 0), logging a warning.
 */
export function startAreaFor(catalog: ChargenCatalog, heritageId: number, warn: (msg: string) => void = (m) => console.warn(m)): StartAreaChoice {
  const h = heritageOf(catalog, heritageId);
  const allowed = h ? startAreasFor(h) : [];
  const town = townIndex(catalog);
  if (town !== null && allowed.includes(town)) return { index: town, name: nameOf(catalog, town), fellBack: false };
  const fallback = h?.primary_start_areas[0] ?? allowed[0] ?? 0;
  warn(town === null
    ? `[DreamWeave] the catalog has no "${DEFAULT_TOWN}" start area; using start area ${fallback} for heritage ${heritageId}`
    : `[DreamWeave] heritage ${heritageId} may not start in ${DEFAULT_TOWN}; using start area ${fallback}`);
  return { index: fallback, name: nameOf(catalog, fallback), fellBack: true };
}
