/**
 * DreamWeave perf (draw-merge, candidate 2): the terrain overlay texture-array merge.
 *
 * The overlay pool (terrain/OverlayMergePool.ts) drew one mesh per (layer, overlay terrain type, alpha map) key, about 70 transparent
 * draws per frame in a town with a material and two texture binds each. With this switch on, the buckets that sample a plain map and
 * alpha map fold into one draw per rank and texture class, the base textures and alpha maps living in two texture arrays
 * (terrain/OverlayArrayMerge.ts). The picture is the same to the eye but NOT pixel for pixel (live A/B, 2026-12-09, 16 valid poses of about 975,000 pixels: 3460 differing pixels in all, at most 41/255, at far silhouettes and over water). The owner saw the look page and accepted that residual (2026-12-10: "If not for those highlights I would never tell the difference. Turn it on."), so the switch is ON by default in the DreamWeave edition. The water-type overlays and the opaque full road keep their own meshes.
 *
 * On by default in the DreamWeave edition, off in the upstream one. Resolution, in order (the other perf switches' shape, perfSwitch.ts):
 *   - `?overlayarray=0` (also false / off / no) turns it off on every build;
 *   - `?overlayarray=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), which is how the upstream edition gets it;
 *   - otherwise the edition's default: on for DreamWeave, off for upstream.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The DreamWeave edition's default when the URL says nothing: on (the owner accepted the residual pixel differences, see above). */
export const OVERLAY_ARRAY_DREAMWEAVE_DEFAULT = true;

/** The URL switch, lowercase like its siblings (`?terraincull`, `?doorwaycull`). */
export const OVERLAY_ARRAY_URL_PARAM = 'overlayarray';

/** Whether the overlay pool merges its buckets into texture arrays. `search` and `urlOverrides` default to the page's; tests pass them. */
export function overlayArrayOn(
  search: string = typeof location !== 'undefined' ? location.search : '',
  urlOverrides: boolean = urlOverridesEnabled(),
): boolean {
  return perfSwitchOn(OVERLAY_ARRAY_URL_PARAM, { search, dreamWeave: isDreamWeave(), urlOverrides, dreamWeaveDefault: OVERLAY_ARRAY_DREAMWEAVE_DEFAULT });
}

/**
 * Landblocks per side of the cluster cells the merged groups are cut into (0: one group per rank and texture class over the whole
 * loaded world). A whole-world group is almost never outside the frustum, so terrainCull cannot prune it; a cluster mesh has its own
 * landblocks' bounds. Measured live (2026-12-09, pool draws and triangles per frame, 16 valid poses, 4 scenes): per-bucket meshes
 * 121 draws / 6510 triangles, one group 40 draws / 6730 triangles (+3 percent triangles), clusters of 3 landblocks 94 draws / 5235
 * triangles. Pruning saves about 1,300 triangles and costs 54 draws, so the default is 0; the cluster size stays as a switch.
 */
export const OVERLAY_ARRAY_CLUSTER_DEFAULT = 0;

/** `?overlayarraycluster=N`, honoured only where URL overrides are (the A/B tools use it). */
export const OVERLAY_ARRAY_CLUSTER_PARAM = 'overlayarraycluster';

export function overlayArrayCluster(
  search: string = typeof location !== 'undefined' ? location.search : '',
  urlOverrides: boolean = urlOverridesEnabled(),
): number {
  if (!urlOverrides) return OVERLAY_ARRAY_CLUSTER_DEFAULT;
  const raw = new URLSearchParams(search).get(OVERLAY_ARRAY_CLUSTER_PARAM);
  const n = raw === null ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : OVERLAY_ARRAY_CLUSTER_DEFAULT;
}

/** The renderer seam applyOverlayArray drives (TerrainRenderer). */
export interface OverlayArrayTarget {
  setOverlayArrayCluster(size: number): void;
  setOverlayArrayMerge(on: boolean): void;
}

/** main.ts's whole step: resolve the switch and hand it to the renderer. Returns whether the merge is on. */
export function applyOverlayArray(terrain: OverlayArrayTarget, search?: string, urlOverrides?: boolean): boolean {
  const on = overlayArrayOn(search, urlOverrides);
  terrain.setOverlayArrayCluster(overlayArrayCluster(search, urlOverrides));
  terrain.setOverlayArrayMerge(on);
  return on;
}
