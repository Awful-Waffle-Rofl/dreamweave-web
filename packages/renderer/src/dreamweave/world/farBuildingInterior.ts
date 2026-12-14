/**
 * DreamWeave perf (retail gap 7): a far building's interior is not drawn from outside.
 *
 * Retail draws a building's interior from outdoors only through the doorway polygons of its building part's
 * CURRENT degrade level (see BuildingInteriorLod in world/buildingCells.ts for the decomp chain). 4978 of the 5464
 * portal-bearing buildings in the end-of-retail world have no portal node in any level below 0, so past level 0's
 * range (plus the Degrade Distance preference) their rooms and furniture vanish; dw-web had no distance limit and
 * kept drawing them (about 18% of the frame's draws at the Holtburg park pose).
 *
 * This module builds the per-building record the gate rule reads (the part's degrade chain, its sort centre, and
 * which levels keep a portal node) and owns the page switch. The rule itself runs in applySurfaceCellVisibility
 * (world/buildingCells.ts: interiorLodShown), fed the level pick `DegradeLod.levelFor`, so the building's interior
 * follows the same preferences and deg_mul bias as every part's degrade. Like the part degrades it has no
 * hysteresis of its own: the level is a pure function of the viewer distance and the bias (whose own history
 * damps its drift), so a stationary camera never flips.
 *
 * The building exterior picks its level from the same distance, so shell and doorway are one level as in retail's DrawBuilding. Since C3-sc the exterior is
 * acgl2's (drawn from the dats; the three buildingsPool is gone), so only the doorway side lives here; the record's centre and 1 / scale stay Float32 rounded, as the pool stored them. A building whose
 * lower-level GfxObj was not resident (streamed DATs) is re-resolved by the streamer when the file lands.
 *
 * `?farinterior=` : on by default in the DreamWeave edition (retail-faithful, it only removes draws);
 * `?farinterior=0` turns it off; `=1` is honoured only where URL overrides are.
 */
import { mat4, vec3 } from '@ac/world-geom/math/index.js';
import type { DegradeChain } from '../../models/DegradeLod.js';
import { INVALID_DID } from '../../models/DegradeLod.js';
import { getPartPlacements } from '../../models/SetupModelGroup.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { collectDrawingPortalPolys, type BuildingInteriorLod } from '../../world/buildingCells.js';
import type { LandblockObjectStreamerDeps } from '../../world/LandblockObjectStreamer.js';
import type { LandblockInfo } from '@ac/dat-parser/file-types/LandblockInfo.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/** The DreamWeave edition's default for `?farinterior=`. */
export const FAR_INTERIOR_DREAMWEAVE_DEFAULT = true;

/** `?farinterior=`: a building's interior draws from outside only while its current degrade level has doorway polygons. */
export const farInteriorOn: () => boolean = pagePerfSwitch('farinterior', FAR_INTERIOR_DREAMWEAVE_DEFAULT);

/** What the record needs from the streamer's deps. */
export type FarInteriorDeps = Pick<LandblockObjectStreamerDeps, 'setupModels' | 'models'> & {
  /** DegradeLod.chainFor: part 0's degrade chain (null: no DIDDegrade). */
  chainFor: (gfxObjId: number) => DegradeChain | null;
};

/** Per chain: which levels hold a portal node. A chain is cached per part GfxObj by DegradeLod, so this follows its life. */
const levelPortalsCache = new WeakMap<DegradeChain, boolean[]>();

/**
 * Which of a chain's levels have at least one PORT node in their drawing BSP (RenderDeviceD3D::DrawMeshInternal's
 * portals-only walk). null when a level's GfxObj did not load (a streamed-DAT miss): the caller leaves the rule off
 * for that building rather than treat an unread level as "no doorway".
 */
export function levelsWithPortals(chain: DegradeChain, deps: Pick<FarInteriorDeps, 'models'>): boolean[] | null {
  const known = levelPortalsCache.get(chain);
  if (known) return known;
  const epoch = datMissEpoch();
  const out: boolean[] = [];
  for (const id of chain.levelIds) {
    if (id === INVALID_DID) { out.push(false); continue; }
    const gfx = deps.models.loadGfxObj(id);
    if (!gfx) return null;
    out.push(!!gfx.drawingBSP && collectDrawingPortalPolys(gfx.drawingBSP.rootNode).length > 0);
  }
  if (noDatMissSince(epoch)) levelPortalsCache.set(chain, out);
  return out;
}

const bldgMatrix = new Float64Array(16);
const bldgLocal = new Float64Array(16);
const partLocal = new Float64Array(16);
const sortCentre = new Float64Array(3);

/**
 * The far-interior record for one building, or null when the rule must not touch it: no degrade chain on part 0
 * (it draws at level 0 forever), level 0 itself has no portal node (the gates then rest on other data and keep their
 * old behaviour), part 0 or one of its levels did not load, or the building is a Setup with no parts.
 *
 * Part 0 is `**(building + 0x5c)` in RenderDeviceD3D::DrawBuilding: the one part retail draws (portals and exterior).
 * The sort centre is the level-0 GfxObj's, composed through the building frame and part 0's placement the way the
 * pooled exterior builds its matrix (LandblockObjectStreamer, SceneryInstancer.getPartList).
 */
export function resolveBuildingInteriorLod(
  building: LandblockInfo['buildings'][number],
  worldOffsetX: number,
  worldOffsetZ: number,
  deps: FarInteriorDeps,
): BuildingInteriorLod | null {
  const highByte = (building.modelId >> 24) & 0xff;
  let part0 = 0;
  mat4.identity(partLocal);
  if (highByte === PortalFileType.Setup) {
    const setup = deps.setupModels.loadSetupModel(building.modelId);
    if (!setup || setup.parts.length === 0) return null;
    const p = getPartPlacements(setup)[0];
    part0 = p.gfxObjId;
    const f = p.frame;
    mat4.compose(
      partLocal,
      [f.origin.x, f.origin.z, f.origin.y],
      [-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w],
      p.scale ? [p.scale.x, p.scale.z, p.scale.y] : [1, 1, 1],
    );
  } else if (highByte === PortalFileType.GraphicsObject) {
    part0 = building.modelId;
  } else {
    return null;
  }
  const chain = deps.chainFor(part0);
  if (!chain) return null;
  const levelHasPortals = levelsWithPortals(chain, deps);
  if (!levelHasPortals || !levelHasPortals[0]) return null;
  const pos = building.frame.origin;
  const rot = building.frame.orientation;
  mat4.compose(
    bldgLocal,
    [worldOffsetX + pos.x, pos.z, worldOffsetZ + pos.y],
    [-rot.x, -rot.z, -rot.y, rot.w],
    [1, 1, 1],
  );
  mat4.multiply(bldgMatrix, bldgLocal, partLocal);
  vec3.applyMatrix4(sortCentre, [chain.sortCenter.x, chain.sortCenter.y, chain.sortCenter.z], bldgMatrix);
  const e = bldgMatrix;
  const sy = Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]);
  // three world (X, Y, Z) = AC (x, z, y).
  // Float32 rounded, as the deleted three pool stored them (SceneryInstancePool: Float32Array centers / invScale), kept so the level pick is unchanged.
  return {
    cx: Math.fround(sortCentre[0]), cy: Math.fround(sortCentre[2]), cz: Math.fround(sortCentre[1]),
    invScale: Math.fround(sy > 1e-6 ? 1 / sy : 1),
    levelHasPortals,
    chain,
  };
}
