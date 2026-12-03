/**
 * Enhanced Graphics far shading (effect `farShading`, on from Low): the reduced-LOD terrain blocks (side 4 / 2 / 1) are lit
 * from the full-resolution vertex normals instead of the coarse grid's, so distant hills keep their slopes (buildLandblockLod's
 * `fullResNormals`, Task 8). The installer only follows the effect: it tells the terrain host through the env
 * (`terrainHost().setFullResFarNormals`), which rebuilds the reduced blocks already loaded. No frame hook, no shader step.
 *
 * Classic and uninstall (NO_EFFECTS) turn it off synchronously inside the effects listener, so Classic's terrain is the
 * retail build. The host is read on every effects change rather than once, since main.ts creates the terrain renderer
 * before the env but a test or an embedder may supply it later; setFullResFarNormals is a no-op for an unchanged value.
 * One debug report (`farShading`).
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFeatureInstaller } from '../runtime.js';

export const FARSHADING_DEBUG_INFO = 'farShading';

export const installFarShading: GfxFeatureInstaller = (rt) => {
  let wanted = false;
  let applied = false;
  const apply = (): void => {
    const host = rt.env().terrainHost();
    if (!host) return;
    host.setFullResFarNormals(wanted);
    applied = wanted;
  };
  rt.onEffects((e: Readonly<GfxEffects>) => {
    wanted = e.farShading;
    apply();
  });
  rt.debugInfo(FARSHADING_DEBUG_INFO, () => ({ wanted, applied, host: rt.env().terrainHost() !== null }));
};
