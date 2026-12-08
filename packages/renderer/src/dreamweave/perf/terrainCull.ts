/**
 * DreamWeave perf (visibility sweep, Round 1 item A): frustum culling for the pooled terrain meshes.
 *
 * The base pool and the overlay pool (terrain/BaseTerrainPool.ts, terrain/OverlayMergePool.ts) created their meshes with
 * `frustumCulled = false`. The sweep found about 65 pool draws per town pose whose whole geometry box lies outside the frustum.
 * With this switch on, the pools leave three's frustum test on and keep every mesh's bounding sphere and box recomputed from the
 * geometry they just built (terrain/poolBounds.ts).
 *
 * On by default in the DreamWeave edition, off in the upstream edition. Resolution, in order (the doorway cull's shape):
 *   - config.json `"terrainCull": false` (DreamWeave edition only; RuntimeConfig.ts, handed over by setEdition) is the deployment kill switch: off for everyone, whatever the URL says;
 *   - `?terraincull=0` (also false / off / no) turns it off on every build;
 *   - `?terraincull=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), the same rule as every perf switch (perfSwitch.ts); it is how the upstream edition gets it;
 *   - otherwise the DreamWeave edition's default, on; the upstream edition's, off.
 */
import type * as THREE from 'three';
import { isDreamWeave, terrainCullConfigOff } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The DreamWeave edition's default when neither the URL nor config.json says anything: on (the upstream edition's is off). */
export const TERRAIN_CULL_DREAMWEAVE_DEFAULT = true;

/**
 * What the URL switch is called: all lowercase like its siblings (`?doorwaycull`, `?drainslice`, `?warmslice`). The config.json key stays `terrainCull`.
 *
 * Culling also reaches the water mirror: its reflected pass draws proxies that share the pool geometries and copy `frustumCulled` from the pool
 * meshes (dreamweave/gfx/water/mirror.ts), so with the flag on the mirror pass culls terrain against the reflected camera too.
 */
export const TERRAIN_CULL_URL_PARAM = 'terraincull';

/**
 * Whether the terrain pools cull against the frustum. `search` and `urlOverrides` default to the page's; tests pass them.
 * Not cached: main.ts reads it once, after setEdition, when it builds the TerrainRenderer.
 */
export function terrainCullOn(
  search: string = typeof location !== 'undefined' ? location.search : '',
  urlOverrides: boolean = urlOverridesEnabled(),
): boolean {
  return !terrainCullConfigOff() && perfSwitchOn(TERRAIN_CULL_URL_PARAM, { search, dreamWeave: isDreamWeave(), urlOverrides, dreamWeaveDefault: TERRAIN_CULL_DREAMWEAVE_DEFAULT });
}

/** The renderer seam applyTerrainCull drives (TerrainRenderer). */
export interface TerrainCullTarget {
  setTerrainFrustumCull(on: boolean, onRebuilt?: ((mesh: THREE.Mesh) => void) | null): void;
}

/**
 * main.ts's whole terrain-cull step: resolve the switch and hand it to the renderer. With culling on, every pool mesh whose geometry is built or
 * swapped afterwards is reported to the renderer warm-up (`noteAdded`), which uploads its geometry at arrival: three uploads a geometry on the
 * first frame it is drawn, and a culled mesh is not drawn, so without this the upload would land on the frame the camera turns to it.
 * `warm` is read per call, because main.ts builds the warm-up after the terrain renderer. Returns whether culling is on.
 */
export function applyTerrainCull(
  terrain: TerrainCullTarget,
  warm: () => { noteAdded(object: THREE.Object3D): void } | null | undefined,
  search?: string,
  urlOverrides?: boolean,
): boolean {
  const on = terrainCullOn(search, urlOverrides);
  // The hook is installed whatever the flag says; the pools call it only while culling is on, and later toggles (setTerrainFrustumCull(x) alone) keep it.
  terrain.setTerrainFrustumCull(on, (mesh) => warm()?.noteAdded(mesh));
  return on;
}
