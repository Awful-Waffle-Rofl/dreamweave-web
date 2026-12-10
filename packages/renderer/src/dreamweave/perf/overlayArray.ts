/**
 * DreamWeave perf (draw-merge, candidate 2): the terrain overlay texture-array merge.
 *
 * The overlay pool (terrain/OverlayMergePool.ts) drew one mesh per (layer, overlay terrain type, alpha map) key, about 70 transparent
 * draws per frame in a town with a material and two texture binds each. With this switch on, the buckets that sample a plain map and
 * alpha map fold into one draw per rank and texture class, the base textures and alpha maps living in two texture arrays
 * (terrain/OverlayArrayMerge.ts). The picture is the same pixel for pixel; the water-type overlays and the opaque full road keep their own meshes.
 *
 * On by default in the DreamWeave edition, off in the upstream edition. Resolution, in order (the other perf switches' shape, perfSwitch.ts):
 *   - `?overlayarray=0` (also false / off / no) turns it off on every build;
 *   - `?overlayarray=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), which is how the upstream edition gets it;
 *   - otherwise the DreamWeave edition's default, on; the upstream edition's, off.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The DreamWeave edition's default when the URL says nothing: on. */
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

/** The renderer seam applyOverlayArray drives (TerrainRenderer). */
export interface OverlayArrayTarget {
  setOverlayArrayMerge(on: boolean): void;
}

/** main.ts's whole step: resolve the switch and hand it to the renderer. Returns whether the merge is on. */
export function applyOverlayArray(terrain: OverlayArrayTarget, search?: string, urlOverrides?: boolean): boolean {
  const on = overlayArrayOn(search, urlOverrides);
  terrain.setOverlayArrayMerge(on);
  return on;
}
