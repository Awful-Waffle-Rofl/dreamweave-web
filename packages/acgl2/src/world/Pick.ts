/**
 * Picking the dynamic objects acgl2 draws (M5, A5.3): a synchronous query over what the LAST frame drew.
 *
 * Retail (the `acclient-decomp` skill, acclient.exe 11.4186): `SmartBox::find_object @ 00451c60` only records the mouse position and
 * `Render::pick_ray @ 0054b610` builds the ray from it. The find itself happens while the scene DRAWS: `CPhysicsPart::Draw @ 0050d7a0` sets
 * `check_curr_object` for the parts of an object that has an id, and `RenderDeviceD3D::DrawMesh @ 005a0860` hands such a part to
 * `Render::GfxObjUnderSelectionRay @ 0054c740`, which tests the DRAWN degrade level's drawing sphere and then (when `check_curr_object_polys` is set) its
 * polygons (inside a part the FIRST polygon in list order that hits, `CPolygon::polygon_hits_ray @ 005395e0` culling only a SidesType 0 back face), and keeps
 * the nearest of those across parts. So a pick sees exactly: parts that were drawn (a part past the frustum, without a mesh at its level or fully
 * translucent never reaches DrawMesh), at the level they were drawn at, of objects that have an id. A static without an id never occludes.
 *
 * acgl2 does the same query after the fact. `World.visitPart` records the level of every dynamic part it draws (`DynamicParts.noteDrawnLevel`, cleared
 * each `beginFrame`); this walks the band's live objects and runs the carved three-free triangle test (`@ac/world-geom` pickGeom, the arithmetic of
 * three's `Mesh.raycast`) on the CPU geometry of that level's mesh with the part's world matrix as last posed, under retail's rules (A5.3b):
 *   - inside a part the FIRST polygon in list order that the ray hits answers, not the nearest (`GfxObjUnderSelectionRay` breaks out of its polygon loop at
 *     the first hit), via `rayPartFirstHitBuf`;
 *   - a SidesType 1 or 2 polygon is hit from either side, a SidesType 0 polygon from the front only (`polygon_hits_ray`).
 *   - a ray lying in a polygon's plane does not hit it (`Plane::compute_time_of_intersection @ 00538320`: |dir . N| < 0.0002 with retail's local direction,
 *     which is 1 / sqrt(sx^2 + sy^2 + sz^2) long, so |cos| < 0.000346 at unit scale and wider for a larger part).
 * Across parts the nearest wins; the first part wins a tie (a strict `<`, as retail's `fClosestPolygon` compare is). A held item is its own band object, so a
 * hit on it answers the ITEM's handle, never its holder's. Where this differs from three's raycast on purpose (three takes the nearest triangle and draws
 * a SidesType 2 polygon's back as a separate front-only copy): README "Picking".
 *
 * Triangles. The mesh's index buffer is stored in acgl2's winding (two indices swapped from world-geom's, see `ModelLib.addMesh`) and in the GfxObj's
 * polygon order (a polygon's fan triangles consecutive, a SidesType 2 polygon's back copy right after its front); `buildPickGeometry` swaps the winding back
 * and keeps the order, with the per-triangle sidedness `GfxObjGeometry.pickBothSides` carried through `ModelLib.addMesh`.
 *
 * Allocation: none per call once a mesh's pick geometry is built (once per mesh, lazily, on its first pick). The ray goes in and the answer comes out
 * through Float64Arrays, because a double passed to or returned from a call V8 does not inline is a heap number.
 */
import {
  PICK_FRONT_SIDE, computePickSphere, rayPartFirstHitBuf,
  type PickPart, type PickSphere,
} from '@ac/world-geom';
import type { World } from './World.js';

/** What a pick tests of one mesh: the vertex positions (Y-up, xyz triples), the triangles in three's order and in the GfxObj's POLYGON order, per triangle whether it is hit from both sides, and the local bounding sphere. */
export interface PickGeometry {
  positions: ArrayLike<number>;
  /** Every triangle, in list order (a polygon's fan triangles are consecutive, polygons in the GfxObj's order). */
  indices: ArrayLike<number>;
  /** Per triangle: 1 = hit from either side (SidesType 1 or 2), 0 = front only (SidesType 0). */
  bothSides: Uint8Array;
  sphere: PickSphere;
}

/** What the pick needs of the model library (`ModelLib` implements it; tests give a hand-built one). */
export interface PickModels {
  /** The pick geometry of mesh `meshIndex` (a `ModelStore.meshes` index), or null when the mesh has no CPU geometry. Built once per mesh. */
  pickGeometryOf(meshIndex: number): PickGeometry | null;
}

/**
 * Build a mesh's pick geometry from its CPU copy. `indices` is acgl2's stored order (world-geom's `(a, b, c)` stored as `(a, c, b)`), kept in list order;
 * `pickBothSides` the per-triangle retail sidedness (`GfxObjGeometry.pickBothSides`; absent: `doubleSided`, absent too: front only). Done once per mesh.
 */
export function buildPickGeometry(geom: { positions: ArrayLike<number>; indices: ArrayLike<number>; doubleSided?: ArrayLike<boolean>; pickBothSides?: ArrayLike<boolean> }): PickGeometry {
  const idx = geom.indices, sides = geom.pickBothSides ?? geom.doubleSided;
  const tris = Math.floor(idx.length / 3);
  const indices = new Uint32Array(tris * 3), bothSides = new Uint8Array(tris);
  for (let t = 0; t < tris; t++) {
    indices[t * 3] = idx[t * 3]; indices[t * 3 + 1] = idx[t * 3 + 2]; indices[t * 3 + 2] = idx[t * 3 + 1];
    bothSides[t] = sides && sides[t] ? 1 : 0;
  }
  return { positions: geom.positions, indices, bothSides, sphere: computePickSphere(geom.positions) };
}

/** The answer of a pick. Reused: `pickDynamic` fills the one it is given and allocates nothing. */
export class PickResult {
  /** The hit object's handle (`DynamicParts` / `ServerObjects`; a held item's own handle), -1 for none. */
  handle = -1;
  /** The SETUP part index of the hit part (`ObjectPart.index`: what `setTranslucency` takes), -1 for none. */
  part = -1;
  /** The hit distance from the ray origin (a Float64Array cell: a double field of a reused object would be a heap number per store). */
  readonly dist = new Float64Array(1);
  get distance(): number { return this.dist[0]; }
}

/** The ray's layout in the 8 numbers `pickDynamic` reads: origin xyz, unit direction xyz, near, far. */
export const PICK_RAY_FLOATS = 8;

const world16 = new Float64Array(16);
const dOut = new Float64Array(1);
const bestD = new Float64Array(1);
/** The part in flight: one record reused for every test (a pointer store per field, no allocation). */
const partScratch: PickPart = { id: 0, world: world16, positions: world16, indices: null, side: PICK_FRONT_SIDE, sphere: null, box: null };

/**
 * The nearest part of the dynamic band under `ray` (8 numbers: origin, unit direction, near, far) among the parts the last `cull` drew. True and `out`
 * filled on a hit; false (and `out` reset) otherwise. No UI-hidden rule here: that belongs to the object, which the host owns.
 */
export function pickDynamic(world: World, models: PickModels, ray: ArrayLike<number>, out: PickResult): boolean {
  out.handle = -1; out.part = -1; out.dist[0] = Infinity;
  const dyn = world.dyn;
  if (dyn === null) return false;
  const chains = world.store.chains;
  const chainOf = world.chainOf;
  const part = partScratch;
  bestD[0] = Infinity;
  let bestH = -1, bestPart = -1;
  for (let x = 0, top = dyn.slotTop; x < top; x++) {
    const h = dyn.slotHandle(x);
    if (h < 0) continue;
    const rec = dyn.slotRec(x);
    if (rec === null) continue;
    const first = dyn.slotFirst(x);
    for (let k = 0, n = dyn.slotCount(x); k < n; k++) {
      const row = first + k;
      const level = dyn.drawnLevelAt(row);
      if (level < 0) continue;
      const mi = chains[chainOf[row]].levelMesh[level];
      if (mi < 0) continue;
      const g = models.pickGeometryOf(mi);
      if (g === null) continue;
      if (!dyn.rowWorldInto(row, world16)) continue;
      part.positions = g.positions;
      part.sphere = g.sphere;
      part.indices = g.indices;
      // Inside the part: the first triangle in polygon order that the ray hits (retail), per-triangle sidedness. Across parts: the nearest (strict `<`).
      rayPartFirstHitBuf(ray, part, g.bothSides, dOut);
      if (dOut[0] < bestD[0]) { bestD[0] = dOut[0]; bestH = h; bestPart = rec.parts[k].index; }
    }
  }
  if (bestH < 0) return false;
  out.handle = bestH; out.part = bestPart; out.dist[0] = bestD[0];
  return true;
}
