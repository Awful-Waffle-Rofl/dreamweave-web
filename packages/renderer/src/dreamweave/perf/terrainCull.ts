/**
 * DreamWeave perf (visibility sweep, Round 1 item A): frustum culling for the pooled terrain meshes.
 *
 * The base pool and the overlay pool (terrain/BaseTerrainPool.ts, terrain/OverlayMergePool.ts) created their meshes with
 * `frustumCulled = false`. The sweep found about 65 pool draws per town pose whose whole geometry box lies outside the frustum.
 * With this switch on, the pools leave three's frustum test on and keep every mesh's bounding sphere and box recomputed from the
 * geometry they just built (terrain/poolBounds.ts).
 *
 * Off by default in this PR (the flag exists to be measured). Resolution, in order:
 *   - `?terraincull=0` (also false / off / no) turns it off on every build;
 *   - `?terraincull=1` (also true / on / yes) turns it on only where URL overrides are honoured (a dev server or a
 *     VITE_ACJS_URL_OVERRIDES=1 build), the same rule as every perf switch (perfSwitch.ts);
 *   - otherwise config.json `"terrainCull": true` (DreamWeave edition only; RuntimeConfig.ts, handed over by setEdition);
 *   - otherwise off.
 */
import type * as THREE from 'three';
import { isDreamWeave, terrainCullConfigOn } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

/** The switch's default when neither the URL nor config.json says anything. */
export const TERRAIN_CULL_DEFAULT = false;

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
  return perfSwitchOn(TERRAIN_CULL_URL_PARAM, { search, dreamWeave: isDreamWeave(), urlOverrides, dreamWeaveDefault: terrainCullConfigOn() || TERRAIN_CULL_DEFAULT });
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
