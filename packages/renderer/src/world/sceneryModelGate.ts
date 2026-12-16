import { getPartPlacements } from '@ac/world-geom/SetupModelGroup.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * Whether a landscape scenery object id has anything to draw: the rule the old three `SceneryInstancer.hasModel` applied, without building a three mesh.
 *
 * `LandblockScenery` registers collision only for a placement whose object "has a model", and counts those placements to key them (`collisionKey.scenery`). The old test was
 * "at least one part GfxObj builds a mesh with at least one sub-mesh": `ModelRenderer.createMesh` returned a group only when the GfxObj loaded and its geometry had a triangle,
 * and made one child Mesh per surface group of those triangles, so the test is exactly "some part's GfxObj has a triangle". The caller supplies that one fact (`hasGeometry`) from
 * the geometry data it already builds (`ModelRenderer.getGeometry(id).indices.length > 0`, no three object); this module holds the part walk and the miss rule.
 *
 * Part list: a GfxObj id (0x01...) is its own single part; a Setup id (0x02...) is its parts (`getPartPlacements`); anything else, or a Setup that does not load, has none.
 * RELEASE.dat-streaming: a verdict reached across a streamed-DAT miss is not remembered (the file may arrive and change it), as the old caches did.
 */
export interface SceneryModelDeps {
  /** The Setup for an id, or null (it does not load). */
  loadSetupModel(setupId: number): Parameters<typeof getPartPlacements>[0] | null;
  /** Whether the GfxObj loads and its geometry has at least one triangle. May throw (read as false). */
  hasGeometry(gfxObjId: number): boolean;
}

export function createSceneryModelGate(deps: SceneryModelDeps): (objId: number) => boolean {
  /** objId -> its parts' GfxObj ids (null: no part list). */
  const partLists = new Map<number, number[] | null>();
  /** GfxObj id -> has geometry. */
  const geometry = new Map<number, boolean>();

  const partsOf = (objId: number): number[] | null => {
    const cached = partLists.get(objId);
    if (cached !== undefined) return cached;
    const epoch = datMissEpoch();
    let parts: number[] | null = null;
    const highByte = (objId >>> 24) & 0xff;
    if (highByte === PortalFileType.GraphicsObject) parts = [objId];
    else if (highByte === PortalFileType.Setup) {
      const setup = deps.loadSetupModel(objId);
      if (setup) parts = getPartPlacements(setup).map((p) => p.gfxObjId);
    }
    if (noDatMissSince(epoch)) partLists.set(objId, parts);
    return parts;
  };

  const drawable = (gfxObjId: number): boolean => {
    const cached = geometry.get(gfxObjId);
    if (cached !== undefined) return cached;
    const epoch = datMissEpoch();
    let has = false;
    try { has = deps.hasGeometry(gfxObjId); } catch { has = false; }
    if (noDatMissSince(epoch)) geometry.set(gfxObjId, has);
    return has;
  };

  return (objId: number): boolean => {
    const parts = partsOf(objId);
    if (!parts || parts.length === 0) return false;
    return parts.some(drawable);
  };
}
