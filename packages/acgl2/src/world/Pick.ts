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
 * three's `Mesh.raycast`) on the CPU geometry of that level's mesh with the part's world matrix as last posed. The nearest part wins; the first part
 * wins a tie (a strict `<`, as `nearestPartHit` does). A held item is its own band object, so a hit on it answers the ITEM's handle, never its holder's.
 * Inside a part the nearest triangle wins and a SidesType 2 polygon is front-only, as in three's raycast; retail differs on both only for a ray that crosses a part
 * twice or meets a SidesType 2 face from behind (README "Picking", Not modelled).
 *
 * Triangles. The mesh's index buffer is stored in acgl2's winding (two indices swapped from world-geom's, see `ModelLib.addMesh`); the test needs the
 * order three tests, so `buildPickGeometry` swaps them back, and splits the triangles by facing: a SidesType 1 polygon (`doubleSided`) is tested from
 * both sides, every other triangle from the front only (three's FrontSide material of that surface).
 *
 * Allocation: none per call once a mesh's pick geometry is built (once per mesh, lazily, on its first pick). The ray goes in and the answer comes out
 * through Float64Arrays, because a double passed to or returned from a call V8 does not inline is a heap number.
 */
import {
  PICK_DOUBLE_SIDE, PICK_FRONT_SIDE, computePickSphere, rayPartDistanceBuf,
  type PickPart, type PickSphere,
} from '@ac/world-geom';
import type { World } from './World.js';

/** What a pick tests of one mesh: the vertex positions (Y-up, xyz triples), the triangles in three's order split by facing, and the local bounding sphere. */
export interface PickGeometry {
  positions: ArrayLike<number>;
  /** Triangles tested from the front only (null when there are none). */
  front: ArrayLike<number> | null;
  /** Triangles tested from both sides (null when there are none). */
  both: ArrayLike<number> | null;
  sphere: PickSphere;
}

/** What the pick needs of the model library (`ModelLib` implements it; tests give a hand-built one). */
export interface PickModels {
  /** The pick geometry of mesh `meshIndex` (a `ModelStore.meshes` index), or null when the mesh has no CPU geometry. Built once per mesh. */
  pickGeometryOf(meshIndex: number): PickGeometry | null;
}

/**
 * Build a mesh's pick geometry from its CPU copy. `indices` is acgl2's stored order (world-geom's `(a, b, c)` stored as `(a, c, b)`), `doubleSided` the
 * per-triangle flag (absent = none). Done once per mesh.
 */
export function buildPickGeometry(geom: { positions: ArrayLike<number>; indices: ArrayLike<number>; doubleSided?: ArrayLike<boolean> }): PickGeometry {
  const idx = geom.indices, dbl = geom.doubleSided;
  const tris = Math.floor(idx.length / 3);
  let nBoth = 0;
  for (let t = 0; t < tris; t++) if (dbl && dbl[t]) nBoth++;
  const front = new Uint32Array((tris - nBoth) * 3), both = new Uint32Array(nBoth * 3);
  let f = 0, b = 0;
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3], c = idx[t * 3 + 1], d = idx[t * 3 + 2];
    if (dbl && dbl[t]) { both[b++] = a; both[b++] = d; both[b++] = c; } else { front[f++] = a; front[f++] = d; front[f++] = c; }
  }
  return { positions: geom.positions, front: front.length > 0 ? front : null, both: both.length > 0 ? both : null, sphere: computePickSphere(geom.positions) };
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
      if (g.front !== null) {
        part.indices = g.front; part.side = PICK_FRONT_SIDE;
        rayPartDistanceBuf(ray, part, dOut);
        if (dOut[0] < bestD[0]) { bestD[0] = dOut[0]; bestH = h; bestPart = rec.parts[k].index; }
      }
      if (g.both !== null) {
        part.indices = g.both; part.side = PICK_DOUBLE_SIDE;
        rayPartDistanceBuf(ray, part, dOut);
        if (dOut[0] < bestD[0]) { bestD[0] = dOut[0]; bestH = h; bestPart = rec.parts[k].index; }
      }
    }
  }
  if (bestH < 0) return false;
  out.handle = bestH; out.part = bestPart; out.dist[0] = bestD[0];
  return true;
}
