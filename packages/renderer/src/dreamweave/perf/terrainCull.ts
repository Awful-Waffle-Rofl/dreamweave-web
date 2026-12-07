/**
 * DreamWeave perf (visibility sweep, Round 1 item A): frustum culling for the pooled terrain meshes.
 *
 * The base pool and the overlay pool (terrain/BaseTerrainPool.ts, terrain/OverlayMergePool.ts) created their meshes with
 * `frustumCulled = false`. The sweep found about 65 pool draws per town pose whose whole geometry box lies outside the frustum.
 * With this switch on, the pools leave three's frustum test on and keep every mesh's bounding sphere and box recomputed from the
 * geometry they just built (terrain/poolBounds.ts).
 *
 * Off by default in this PR (the flag exists to be measured). Resolution, in order:
 *   - `?terrainCull=0` (also false / off / no) turns it off on every build;
 *   - `?terrainCull=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), the same rule as every perf switch (perfSwitch.ts);
 *   - otherwise config.json `"terrainCull": true` (DreamWeave edition only; RuntimeConfig.ts, handed over by setEdition);
 *   - otherwise off.
 */
import { isDreamWeave, terrainCullConfigOn } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The switch's default when neither the URL nor config.json says anything. */
export const TERRAIN_CULL_DEFAULT = false;

/**
 * Whether the terrain pools cull against the frustum. `search` and `urlOverrides` default to the page's; tests pass them.
 * Not cached: main.ts reads it once, after setEdition, when it builds the TerrainRenderer.
 */
export function terrainCullOn(
  search: string = typeof location !== 'undefined' ? location.search : '',
  urlOverrides: boolean = urlOverridesEnabled(),
): boolean {
  return perfSwitchOn('terrainCull', { search, dreamWeave: isDreamWeave(), urlOverrides, dreamWeaveDefault: terrainCullConfigOn() || TERRAIN_CULL_DEFAULT });
}
