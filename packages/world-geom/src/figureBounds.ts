/**
 * The examine portrait's framing box, three-free (C1b-2b). BasicCreatureExamineUI::Init @ 004ab9c0 fits its camera to the headed figure's bounding box, seeded at
 * the origin (CPartArray::GetBoundingBox @ 00518ef0 grows it over every part, whatever the part draws). This is that box computed from the Setup, the part frames and
 * the GfxObj vertex boxes, with no scene graph.
 *
 * The rule, as the old path computed it (goldens frozen from the old clone path over real dats: tests/verify-examine-figure-bounds.ts). The old figure was a clone of the
 * live mesh, boxed with `Box3.setFromObject` after `rotation.y = heading`. That counts EVERY mesh under the clone, drawn or not, each by its geometry's local vertex box
 * (all vertices of the GfxObj, referenced or not) carried by the mesh's world matrix (its eight corners, not its vertices):
 *  - every part of the Setup counts, the elided (dormant) placeholder parts too (the clone was given them back);
 *  - a part counts through its own GfxObj (the ObjDesc's replacement when it has one) AND, when that GfxObj has a degrade chain whose level 0 is another GfxObj, through that
 *    level-0 GfxObj (the base meshes stay under the part, hidden, beside the level-0 holder: 1 of the 18 goldens, the human female, differs by 1.9 cm from a level-0-only box);
 *  - a part whose own GfxObj has no triangles adds nothing, its level 0 neither (ModelRenderer.createMesh built no mesh, so the part never existed);
 *  - a part's visibility and translucency do not matter;
 *  - the levels below 0 count only on a mesh that had been seen from far enough to build them, so the old box drifted with the object's viewing history (a few millimetres in the
 *    goldens, always larger). That history is not reproduced: the box is the one of a mesh freshly built.
 * The box is then seeded at the origin and written in AC axes.
 */
import type { Out } from './math/types.js';
import { box3, mat4, quat } from './math/index.js';
import { acFrameMatrixInto, type AcFrameVec3 } from './acFrame.js';
import { heldItemMatrixInto, heldItemPartMatrixInto } from './heldItem.js';
import { PLACEMENT_RESTING } from './SetupModelGroup.js';
import { anchoredPartIndices, resolveSetupParts, type SetupPartsSource } from './setupParts.js';

/** One part frame of an animation (AC axes), as the feeds carry it. */
export interface FigureFrame {
  origin: { x: number; y: number; z: number };
  orientation: { x: number; y: number; z: number; w: number };
}

/**
 * The local vertex box of a GfxObj's geometry, in the geometry's own axes (AC x, z, y: `buildGfxObjGeometry`'s swizzle), written to `out` as [minX, minY, minZ, maxX, maxY, maxZ].
 * False (out untouched) when the GfxObj draws nothing (no triangles: ModelRenderer.createMesh built no mesh for it). The positions are the Float32 values the mesh holds.
 */
export function gfxObjLocalBox(geometry: { readonly positions: ArrayLike<number>; readonly indices: ArrayLike<number> }, out: Out): boolean {
  const p = geometry.positions;
  if (geometry.indices.length === 0 || p.length < 3) return false;
  box3.setFromPoints(out, p, Math.floor(p.length / 3));
  return true;
}

/** Writes a GfxObj's local box (see `gfxObjLocalBox`) to `out`; false when the GfxObj is missing or draws nothing. */
export type GfxObjBoxLookup = (gfxObjId: number, out: Out) => boolean;

/** The degrade system as the box reads it (DegradeLod.chainFor): a GfxObj's chain of level GfxObj ids (0 = INVALID, draws nothing), or null when it has none. */
export interface FigureDegrade {
  chainFor(gfxObjId: number): { readonly levelIds: readonly number[] } | null;
  /** DegradeLod.neverDrawn: a part built from this GfxObj can never draw (the human's 17 placeholder parts). Read only with `FigureBoundsOptions.drawnOnly`. */
  neverDrawn?(gfxObjId: number): boolean;
}

/**
 * An item held at one of the figure's holding locations (a copy hung on the holder's part: C1b-1 `ObjectRecord.held`). Its parts count in the box, composed as the old copy tree and
 * `HeldCopyPoses` compose them: `heldItemMatrixInto` (holder part world x the holding frame x the item's ObjScale, the chain `holder ObjScale x part scale` divided out) and each
 * item part at the item's placement frame. A held item of a held item (a dart on an atlatl) is not followed.
 */
export interface FigureHeld {
  /** The item's Setup. */
  setup: SetupPartsSource;
  /** The item's own ObjScale. */
  objScale: number;
  /** The placement the copy was built with (`heldPlacement`; Resting when it had none). */
  placement: number;
  /** The holder's holding location the copy hangs at (`heldLoc`). */
  loc: number;
}

/** What the box counts beyond the examine figure's rule. */
export interface FigureBoundsOptions {
  /**
   * Count only the parts the object draws: the dormant placeholder parts (`FigureDegrade.neverDrawn`, never an anchored part: `anchoredPartIndices`) add nothing, as the live
   * world mesh built with `elideParts` has no node for them (SetupModelRenderer, DreamWeave edition default). The nametag height reads this; the examine portrait counts them (retail
   * `CPartArray::GetBoundingBox @ 00518ef0` boxes every part). Needs a `degrade` that carries `neverDrawn`; without one nothing is dropped.
   */
  drawnOnly?: boolean;
  /** The placement key the parts stand at when `frames` has no frame for a part (an object's `serverObjectPlacement`); default Resting. */
  placement?: number;
  /** The items held on the figure's parts: their parts are counted too (the nametag height: the live mesh's held children were part of its Box3). */
  held?: ReadonlyArray<FigureHeld>;
}

const rootM = new Float64Array(16);
const partM = new Float64Array(16);
const worldM = new Float64Array(16);
const rootQ = new Float64Array(4);
const zero3 = new Float64Array(3);
const rootS = new Float64Array(3);
const local = new Float64Array(6);
const local2 = new Float64Array(6);
const part = new Float64Array(6);
const acc = new Float64Array(6);
const heldM = new Float64Array(16);
const heldPartM = new Float64Array(16);
const chain: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 };

/** Box3.union into the accumulator. */
function unite(b: Out): void {
  for (let i = 0; i < 3; i++) { if (b[i] < acc[i]) acc[i] = b[i]; if (b[3 + i] > acc[3 + i]) acc[3 + i] = b[3 + i]; }
}

/**
 * The examine figure's box: the figure turned to `headingDeg` about the vertical (three's rotation.y = heading in radians, as `headingToModelYaw`), scaled by `objScale`,
 * its parts at `frames` (indexed by Setup part index, AC axes; a missing frame leaves the part at the Setup's Resting placement), united over every part of `setup` with the
 * ObjDesc's `partChanges` applied, seeded at the origin. Written to `out` as AC axes [minX, minY, minZ, maxX, maxY, maxZ] (AC y is three's z, AC z is three's y).
 * Returns false when no part has geometry (out is the origin point then, as the old path's empty box seeded at the origin).
 */
export function figureBoundsAc(
  setup: SetupPartsSource,
  partChanges: Map<number, number> | null | undefined,
  frames: ArrayLike<FigureFrame | null | undefined> | null | undefined,
  objScale: number,
  headingDeg: number,
  gfxBox: GfxObjBoxLookup,
  degrade: FigureDegrade | null | undefined,
  out: Out,
  opts?: FigureBoundsOptions,
): boolean {
  // three: root.rotation.set(0, yaw, 0) -> quaternion; root.scale = objScale; root.position = 0.
  quat.setFromEuler(rootQ, 0, (headingDeg * Math.PI) / 180, 0);
  rootS[0] = rootS[1] = rootS[2] = objScale;
  mat4.compose(rootM, zero3, rootQ, rootS);
  box3.makeEmpty(acc);
  let any = false;
  const neverDrawn = opts?.drawnOnly ? degrade?.neverDrawn?.bind(degrade) : undefined;
  const anchored = neverDrawn ? anchoredPartIndices(setup) : null;
  const resolved = resolveSetupParts(setup, opts?.placement ?? PLACEMENT_RESTING, { partChanges: partChanges ?? undefined });
  for (const p of resolved) {
    if (neverDrawn && !anchored!.has(p.partIndex) && neverDrawn(p.gfxObjId)) continue; // dormant: no node in the world mesh
    // A part whose own GfxObj builds no mesh is no part at all: its degrade holder is never attached.
    if (!gfxBox(p.gfxObjId, local)) continue;
    const level0 = degrade?.chainFor(p.gfxObjId)?.levelIds[0] ?? 0;
    const lod = level0 !== 0 && level0 !== p.gfxObjId && gfxBox(level0, local2);
    const f = frames?.[p.partIndex] ?? p.frame;
    acFrameMatrixInto(partM, f.origin, f.orientation, p.scale);
    mat4.multiply(worldM, rootM, partM);
    box3.applyMatrix4(part, local, worldM); unite(part);
    if (lod) { box3.applyMatrix4(part, local2, worldM); unite(part); }
    any = true;
  }
  const held = opts?.held;
  if (held) for (const h of held) uniteHeld(setup, resolved, frames, objScale, h, gfxBox, degrade);
  // AC axes, seeded at the origin (Box3 min/max with the origin point).
  out[0] = Math.min(acc[0], 0); out[1] = Math.min(acc[2], 0); out[2] = Math.min(acc[1], 0);
  out[3] = Math.max(acc[3], 0); out[4] = Math.max(acc[5], 0); out[5] = Math.max(acc[4], 0);
  return any;
}


/** Unite the parts of one held item (see `FigureHeld`) into the accumulator. `worldM` is clobbered; `rootM` is the figure's root matrix. */
function uniteHeld(
  setup: SetupPartsSource,
  resolved: ReadonlyArray<{ partIndex: number; frame: FigureFrame; scale: AcFrameVec3 | undefined }>,
  frames: ArrayLike<FigureFrame | null | undefined> | null | undefined,
  objScale: number,
  h: FigureHeld,
  gfxBox: GfxObjBoxLookup,
  degrade: FigureDegrade | null | undefined,
): void {
  const hold = setup.holdingLocations.get(h.loc);
  if (!hold) return;
  const hp = resolved.find((r) => r.partIndex === hold.partId);
  if (!hp) return;
  const f = frames?.[hp.partIndex] ?? hp.frame;
  acFrameMatrixInto(partM, f.origin, f.orientation, hp.scale);
  mat4.multiply(worldM, rootM, partM);
  const ps = hp.scale;
  chain.x = objScale * (ps ? ps.x : 1); chain.y = objScale * (ps ? ps.y : 1); chain.z = objScale * (ps ? ps.z : 1);
  heldItemMatrixInto(heldM, worldM, hold.frame, h.objScale, chain);
  for (const p of resolveSetupParts(h.setup, h.placement)) {
    if (!gfxBox(p.gfxObjId, local)) continue;
    const level0 = degrade?.chainFor(p.gfxObjId)?.levelIds[0] ?? 0;
    const lod = level0 !== 0 && level0 !== p.gfxObjId && gfxBox(level0, local2);
    heldItemPartMatrixInto(heldPartM, heldM, p.frame, p.scale);
    box3.applyMatrix4(part, local, heldPartM); unite(part);
    if (lod) { box3.applyMatrix4(part, local2, heldPartM); unite(part); }
  }
}
