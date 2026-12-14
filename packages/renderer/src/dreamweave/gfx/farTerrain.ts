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
import type { GfxController } from './contract.js';

/** The row's label. Not a CONFIG_STRINGS entry: the retail string table has no such preference. */
export const FAR_TERRAIN_DETAIL_LABEL = 'Distant Terrain Detail';

/** The first choice's text; Medium and High reuse the retail table's own words (ConfigStringKey 'medium' / 'high'). */
export const FAR_TERRAIN_RETAIL_LABEL = 'Retail';

/** The option key in the saved Config blob and in the tier rows. */
export const FAR_TERRAIN_DETAIL_KEY = 'farTerrainDetail';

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
