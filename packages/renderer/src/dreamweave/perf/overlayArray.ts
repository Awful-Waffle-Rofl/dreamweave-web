/**
 * DreamWeave perf (draw-merge, candidate 2): the terrain overlay texture-array merge.
 *
 * The overlay pool (terrain/OverlayMergePool.ts) drew one mesh per (layer, overlay terrain type, alpha map) key, about 70 transparent
 * draws per frame in a town with a material and two texture binds each. With this switch on, the buckets that sample a plain map and
 * alpha map fold into one draw per rank and texture class, the base textures and alpha maps living in two texture arrays
 * (terrain/OverlayArrayMerge.ts). The picture is the same to the eye but NOT pixel for pixel (live A/B, 2026-12-09: 5 to 680 differing pixels of about 975,000 on valid poses, at most 41/255, at far edges and over water), which is why the switch is OFF by default until the owner accepts that; the water-type overlays and the opaque full road keep their own meshes.
 *
 * Off by default on every edition (pixel A/B above). Resolution, in order (the other perf switches' shape, perfSwitch.ts):
 *   - `?overlayarray=0` (also false / off / no) turns it off on every build;
 *   - `?overlayarray=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), which is how the upstream edition gets it;
 *   - otherwise the default, off.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The DreamWeave edition's default when the URL says nothing: off, until the owner accepts the residual pixel differences (see above). */
export const OVERLAY_ARRAY_DREAMWEAVE_DEFAULT = false;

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
 * Landblocks per side of the cluster cells the merged groups are cut into (0: one group over the whole loaded world). One group per
 * rank and texture class spanning every loaded landblock is almost never outside the frustum, so terrainCull could not prune it; a
 * cluster mesh has its own landblocks' bounds. Measured trade: tools/probe-overlay-array-streaming.ts and the PR description.
 */
export const OVERLAY_ARRAY_CLUSTER_DEFAULT = 3;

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
