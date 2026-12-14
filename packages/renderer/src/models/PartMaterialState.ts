import { linkedRecord } from './PartRecordLink.js';
import { partIndexOf } from './ObjectTranslucency.js';
import { CELL_LIGHTING_KEY, setCellLighting } from './RetailLighting.js';
import type * as THREE from 'three';

/**
 * CPhysicsPart::SetLuminosity @ 0050e5f0 / SetDiffusion on one part (a PhysicsScript hook): the part's `luminous` / `diffuse` in its object's record (C1b-3f-3), which acgl2 draws
 * the part with. Retail's part draws every degrade level through one CMaterial, so the value is the part's, not a level's: nothing is written on a material. An unlinked part
 * (a clone, a preview figure), or a root that is itself a bare mesh (no `part_N` name, so no slot), writes nothing. Allocates nothing.
 */
export function setPartMaterialValue(kind: 'luminous' | 'diffuse', part: THREE.Object3D, value: number): void {
  const parent = part.parent;
  if (parent === null) return;
  const rec = linkedRecord(parent);
  if (rec === undefined) return;
  const i = partIndexOf(part.name);
  if (i < 0) return;
  const live = i < rec.partCount;
  const lum = live ? rec.luminous[i] : NaN, dif = live ? rec.diffuse[i] : NaN;
  rec.setPart(i, live ? rec.translucencyQ[i] : 0, live && rec.partHidden[i] !== 0, false, kind === 'luminous' ? value : lum, kind === 'diffuse' ? value : dif);
}

/** The light set (`true` = cell pass) the nearest ancestor-or-self of `node` was switched to, if any. */
function cellLightingOf(node: THREE.Object3D): boolean | undefined {
  for (let n: THREE.Object3D | null = node; n; n = n.parent) {
    const v = n.userData[CELL_LIGHTING_KEY] as boolean | undefined;
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * RENDER.lazy-lod-misses-state - bring a level holder built after the fact (`built`, about to be added to a part) to its object's light set (CORE.17.q.b: the cell pass's
 * `cellobject` variants, setCellLighting; the landscape pass is the base material every mesh is built with). The part's translucency, no-draw and script values are the record's
 * now and apply to every level the moment it is drawn, as retail's one-CMaterial part does (CPhysicsPart::SetGfxObjArray @ 0050e2e0).
 */
export function inheritPartState(part: THREE.Object3D, built: THREE.Object3D): void {
  if (cellLightingOf(part) === true) setCellLighting(built, true, true);
}
