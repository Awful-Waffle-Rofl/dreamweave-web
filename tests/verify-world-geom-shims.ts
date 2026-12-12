/**
 * @ac/world-geom extraction: the old @ac/renderer paths are re-export shims, so a consumer importing
 * through either path must get the very same runtime objects.
 */
import { describe, it, expect } from 'vitest';
import * as geomLru from '@ac/world-geom/LruMap.js';
import * as shimLru from '@ac/renderer/utils/LruMap.js';
import * as geomMesh from '@ac/world-geom/LandblockMesh.js';
import * as shimMesh from '@ac/renderer/terrain/LandblockMesh.js';
import * as geomTerrain from '@ac/world-geom/TerrainManager.js';
import * as shimTerrain from '@ac/renderer/terrain/TerrainManager.js';
import * as geomScenery from '@ac/world-geom/SceneryGenerator.js';
import * as shimScenery from '@ac/renderer/terrain/SceneryGenerator.js';
import * as geomFar from '@ac/world-geom/farLod.js';
import * as shimFar from '@ac/renderer/terrain/farLod.js';
import * as geomMerge from '@ac/world-geom/TexMergeCodes.js';
import * as shimMerge from '@ac/renderer/terrain/TexMergeCodes.js';
import * as geomSetup from '@ac/world-geom/SetupModelGroup.js';
import * as shimSetup from '@ac/renderer/models/SetupModelGroup.js';
import * as geomGates from '@ac/world-geom/buildingGates.js';
import * as shimGates from '@ac/renderer/world/buildingCells.js';
import * as geomViews from '@ac/world-geom/portalViews.js';
import * as shimViews from '@ac/renderer/dreamweave/world/portalViews.js';
import * as geomSpill from '@ac/world-geom/cellStaticSpill.js';
import * as shimSpill from '@ac/renderer/world/cellStaticSpill.js';
import * as geomPunch from '@ac/world-geom/portalPunch.js';
import * as shimPunch from '@ac/renderer/world/PortalPunch.js';

const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['LruMap', geomLru, shimLru],
  ['LandblockMesh', geomMesh, shimMesh],
  ['TerrainManager', geomTerrain, shimTerrain],
  ['SceneryGenerator', geomScenery, shimScenery],
  ['farLod', geomFar, shimFar],
  ['TexMergeCodes', geomMerge, shimMerge],
  ['SetupModelGroup', geomSetup, shimSetup],
  ['buildingGates (renderer world/buildingCells.ts)', geomGates, shimGates],
  ['portalViews', geomViews, shimViews],
  ['cellStaticSpill', geomSpill, shimSpill],
];

describe('@ac/world-geom shims', () => {
  for (const [name, geom, shim] of pairs) {
    it(`${name}: shim exposes the same exports as the package`, () => {
      expect(Object.keys(geom).length).toBeGreaterThan(0);
      expect(Object.keys(shim).sort()).toEqual(Object.keys(geom).sort());
      for (const key of Object.keys(geom)) expect(shim[key]).toBe(geom[key]);
    });
  }

  it('PortalPunch re-exports the portal punch rule and constants from the package', () => {
    for (const key of Object.keys(geomPunch)) expect((shimPunch as Record<string, unknown>)[key]).toBe((geomPunch as Record<string, unknown>)[key]);
    expect(Object.keys(geomPunch).sort()).toEqual(['PORTAL_PUNCH_D3D_Z', 'PORTAL_PUNCH_STENCIL_BIT', 'retailPortalPunchDrawn']);
  });
});
