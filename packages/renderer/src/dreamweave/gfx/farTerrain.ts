/**
 * Far-terrain detail: the Config page row (a quality-tier row, qualityTiers.ts `farTerrainDetail`) and the one place that
 * decides which LOD scheme is actually drawn. The bands themselves live in terrain/farLod.ts.
 *
 * Classic never runs Enhanced code: with the Classic preset active (or no Enhanced Graphics at all, as in the retail
 * edition) the terrain is built with retail's bands whatever the row holds (effectiveFarLodScheme), for example a preset
 * switched outside the tier buttons. The tier buttons themselves rewrite the row from TIER_ROWS (Classic writes Retail), so
 * the row never "keeps" a value across a tier change; choosing a tier again writes that tier's value.
 */
import { effectiveFarLodScheme, type FarLodScheme } from '../../terrain/farLod.js';
import type { GfxController, GfxPreset } from './contract.js';

/** The row's label. Not a CONFIG_STRINGS entry: the retail string table has no such preference. */
export const FAR_TERRAIN_DETAIL_LABEL = 'Distant Terrain Detail';

/** The first choice's text; Medium and High reuse the retail table's own words (ConfigStringKey 'medium' / 'high'). */
export const FAR_TERRAIN_RETAIL_LABEL = 'Retail';

/** The option key in the saved Config blob and in the tier rows. */
export const FAR_TERRAIN_DETAIL_KEY = 'farTerrainDetail';

/**
 * The Distant Trees box (tier row `farScenery`): trees, large bushes and rocks past the object ring, out to the edge of the drawn landscape
 * (acgl2 far/FarScenery.ts). Its label is not a CONFIG_STRINGS entry either: retail draws none.
 */
export const FAR_SCENERY_LABEL = 'Distant Trees';
export const FAR_SCENERY_KEY = 'farScenery';

/** Whether far scenery is drawn: the box is ticked, and never under the Classic preset, whatever the box holds (the rule above). */
export function farSceneryRowOn(active: GfxPreset, setting: unknown): boolean {
  return active !== 'classic' && setting === true;
}

/** The box's answer for each frame. The active preset is kept from the controller's notices, because `get()` builds a new state on every call. */
export function createFarSceneryRow(gfx: Pick<GfxController, 'get' | 'subscribe'>, setting: () => unknown): () => boolean {
  let active: GfxPreset = gfx.get().active;
  gfx.subscribe((s) => { active = s.active; });
  return () => farSceneryRowOn(active, setting());
}

/** The terrain host's side of the contract: the landblock events record (world-geom records/landblockEvents.ts), which the frame input reads. */
export interface FarTerrainHost { setFarLodScheme(scheme: FarLodScheme): void }

/**
 * Keep the terrain host on the scheme the setting and the active preset call for. `setting` reads the stored row value
 * on every call; the returned function re-applies after the setting changes, and a preset change re-applies by itself.
 * The host is read on each application, so a terrain renderer created later is still reached.
 */
export function createFarTerrainDriver(
  gfx: Pick<GfxController, 'get' | 'subscribe'> | null,
  setting: () => unknown,
  host: () => FarTerrainHost | null,
): { apply(): FarLodScheme; dispose(): void } {
  const apply = (): FarLodScheme => {
    const scheme = effectiveFarLodScheme(gfx !== null && gfx.get().active !== 'classic', setting());
    host()?.setFarLodScheme(scheme);
    return scheme;
  };
  const off = gfx ? gfx.subscribe(() => { apply(); }) : () => {};
  return { apply, dispose: off };
}
