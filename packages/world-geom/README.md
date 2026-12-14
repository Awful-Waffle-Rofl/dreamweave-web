# @ac/world-geom

Three-free world geometry for the DreamWeave web client. Pure functions over plain inputs; nothing here imports `three`
(`tests/verify-world-geom-*-three-free.ts` mock it to throw).

## retailDrawOrder (N4.1): the retail alpha / clip draw order

three.js draws transparent meshes back to front by distance. The retail client does not. It walks land blocks and land
cells in a fixed ring order, queues every alpha and clip surface into two plain lists in the order it meets them, and draws
those lists at a few flush points. `retailDrawOrder.ts` reproduces that order so acgl2 can replace its global back-to-front
alpha sort. It draws nothing: it returns the submission order, and the renderer turns each position into a `renderOrder`.

### Use

```ts
import { RetailDrawPlanner, DrawPlan, SURFACE_IMMEDIATE, SURFACE_ALPHA, SURFACE_CLIP, ENTRY_LAND } from '@ac/world-geom';

const planner = new RetailDrawPlanner();   // keep one: it owns the list scratch and the once-per-frame stamps
const plan = new DrawPlan();                // keep one: planOutdoor / planIndoor reset it, its arrays only grow

planner.planOutdoor(landscape, plan);                  // camera outdoors (SmartBox::RenderNormalMode -> LScape::draw)
planner.planIndoor(landscapeOrNull, cellDrawList, plan); // camera in a cell (PView::DrawCells)

for (let i = 0; i < plan.count; i++) {
  // draw i-th: plan.ids[i] (a DrawPart id, an IndoorCell id, or a DrawCell.landId for ENTRY_LAND),
  //            plan.surfaces[i] (surface index in the part), plan.kinds[i] (ENTRY_*)
}
// plan.flushStart[f]..plan.flushEnd[f] are the flush segments (Clip list first, then Alpha list), plan.flushReason[f] why.
// plan.droppedCount: surfaces a full list refused; they are not drawn this frame.
```

Inputs (all plain objects; see the interfaces in the source):

- `Landscape`: `width` (LScape::mid_width), the viewer's block `(viewerBlockX, viewerBlockY)` in the grid, the viewer's cell
  inside its block `(viewerCellX, viewerCellY)` (0..7), `cellsPerSide` (8), and `blocks[width * x + y]`.
- `DrawBlock`: `inView`, `cells[n * x + y]`. `DrawCell`: `inView`, `landId`, `hasShadowObjects`, `building` (a `DrawPart` or null),
  `parts` (the cell's shadow part list in its CURRENT order).
- `DrawPart`: `id` (small non-negative integer, unique per part for the frame), `sortKey` (CYpt), `surfaces` (one
  `SURFACE_*` per mesh surface of the current degrade level), `playerPart`.
- `IndoorCell` (one `PView::cell_draw_list` entry, in the list's own order): `id`, `hasStructure`, `envSurfaces`, `parts`.

`plan.ids` mixes three id spaces (land id for `ENTRY_LAND`, `DrawPart.id`, `IndoorCell.id`), and structure surfaces use the same
`ENTRY_IMMEDIATE / ALPHA / CLIP` kinds as parts, so keep part ids and indoor cell ids in disjoint ranges. The caller supplies every
`SURFACE_*` kind itself (`classifySurface` needs inputs that are not confirmed, below).

Output order helpers are exported too: `blockDrawOrder`, `cellDrawOrder`, `closestCellIndex`, `landDefsGetDir`,
`sortShadowParts`, `classifySurface`.

Steady state allocates nothing: the planner's lists are fixed `Int32Array`s, the plan's arrays and the stamp arrays grow
only when a larger frame or id appears. `planOutdoor` and `planIndoor` MUTATE the input part lists: a cell's `parts` array is
sorted in place, because the client sorts its own list in place and the next frame starts from that order. Keep one `parts`
array per cell across frames.

### Rules, with the retail function that implements each (build 11.4186)

| Rule | Retail source |
|---|---|
| Blocks draw far to near, in expanding-ring order from the viewer's block; a null or out-of-view block is skipped | `LScape::get_block_order` @ 00504c50, `LScape::draw` @ 00506330 (walks `block_draw_list` from its end) |
| Each block's cells draw far to near, in the same ring order from a "closest" cell picked by the block's Direction | `CLandBlock::calc_sq_draw_order` @ 0052f4a0 (via `calc_draw_order` @ 00530300), `RenderDeviceD3D::DrawBlock` @ 005a17c0 |
| Direction = which side of the viewer's block a block lies on | `LandDefs::get_dir` @ 005a9aa0, `LScape::calc_draw_order` @ 00505c70 |
| An in-view cell with shadow objects and more than one shadow part sorts its part list in place, stable, descending CYpt (far first) | `DrawBlock` first loop, `CShadowPart::insertion_sort` @ 006b5130 |
| Per cell: terrain (in view), then the building, then the parts in list order | `DrawSortCell` @ 0059f140, `DrawObjCell` @ 005a1a40, `DrawPartCell` @ 005a07a0 |
| A part draws at most once per frame stamp; the player's own parts are exempt | `DrawMeshInternal` @ 0059f360, `CPhysicsPart::Draw` @ 0050d7a0 |
| Alpha and clip surfaces queue into two lists (3000 each), in insertion order, no sorting; a full list drops the surface | `D3DPolyRender::AddMeshToAlphaList` @ 0059c230 |
| A flush draws the whole Clip list, then the whole Alpha list | `D3DPolyRender::FlushAlphaList` @ 0059d2e0 |
| After every cell: flush only when a list holds 2250 or more (0.75 x 3000; `flush` = float 0.75 at .data 0x820ed0) | `DrawBlock` |
| Before drawing a building: a hard flush (it empties what earlier cells queued) | `RenderDeviceD3D::DrawBuilding` @ 0059f2a0 |
| After the landscape pass inside `DrawCells`: a hard flush, then the frame stamp advances | `PView::DrawCells` @ 005a4840 |
| Indoors: all structure meshes first, walking the cell list from the end (only cells with a `drawing_bsp`), then all parts, walking it from the end again (every cell, with or without a structure; disassembly 005a4af0..005a4b17 has no test), each cell's parts sorted | `PView::DrawCells`, `DrawEnvCell` @ 0059f170, `DrawObjCellForDummies` @ 005a0760 |
| One hard flush at the end of the frame | `SmartBox::RenderNormalMode` @ 00453aa0 |

The golden set that pins each rule is `tests/fixtures/world-geom-draw-order-golden.json`: traced by hand from the decompiled
client and committed before the module.

### Corrections to the brief, and what is not confirmed

- The building flush is BEFORE the building's draw, not after (`DrawBuilding`, disassembly `push 0; call FlushAlphaList` at
  0059f30b, before `CPhysicsPart::Draw`). Nothing flushes after the building; its own queued surfaces wait for the next flush.
- `PView::DrawCells` has ONE flush, right after `LScape::draw`, not one after the cell walk. The indoor cell passes have no
  flush of their own; the frame-end flush draws them.
- A flush is not "after each cell": it is called after each cell but returns at once below 2250 entries per list (the lists are
  compared separately, never summed).
- Alpha parts are NOT sorted by distance at any flush. The only distance sort is the per-cell part sort above, applied to
  the part list before drawing, so it orders the QUEUEING, not the flush.
- `CreatureMode::Render` (the paperdoll) also flushes; it is not modelled.
- UNCONFIRMED: what sets each bit of `MeshBuffer::isStippledOrAlphaedMask`, and the run-time value of `s_AlphaDelayMask`
  (written through an address-take in `D3DPolyRender::Begin` @ 0059ead0). `classifySurface` restates `DrawMesh`'s branches for a
  textured surface; the untextured-surface branch (`skipNoTexture`) is not modelled. The caller decides each surface's kind.
- Resolved: DrawBlock's per-cell `FlushAlphaList(flush)` guard is true iff `flush <= 1.0` and not NaN (disassembly 005a19ee..005a1a07:
  `fcomp 1.0; fnstsw; test ah,0x41; jp`), so with the constant 0.75 it always fires.
- CYpt is the caller's input. Retail computes it in `RenderDeviceD3D::UpdateObjCell` @ 005a0690 before the sort: when the cell is
  within 50 of the viewer each object runs `CPhysicsObj::UpdateViewerDistance` @ 00510b30 (per-part distance to the part's
  sort centre while the object is inside `Render::object_distance_2dsq`, otherwise the object's own distance for every part);
  beyond 50 every part of every object in the cell gets the cell's distance, so the sort is a stable no-op there. The value of
  `object_distance_2dsq` is not read here.
- Not modelled: the view-cone cull (a culled part is simply left out of `parts`), sky and weather passes, particle emitters,
  the multiple-views loop of an indoor cell (a cell is visited once; only the player's own parts would draw more than once).

## cameraBoom (C6.2): the third-person camera boom

The boom is the distance the camera sits behind the player's pivot after geometry has shortened it. `cameraBoom.ts` holds the
pure part: the cylinder stage (`boomCylinderBest`), the hit rules (`boomLandContactCounts`, `boomLandMeshSkipped`,
`boomApartHitSkipped`), the clamps (`boomRayAnswer`, `boomSphereClamp`), the mesh stage over plain parts (`boomMeshDistance`,
`boomRayDistance`) and the surface and dungeon compositions (`surfaceBoomDistance`, `dungeonBoomDistance`). The terrain leg
(`TerrainCollision.getCameraDistance`) already lives in `@ac/shared` and is three-free.

Which path the three.js client takes: `DungeonCollision.getCameraDistance` still collects the mesh hits with three's Raycaster
(the meshes, the static ray grid and the temporary double-siding of materials hang off the scene graph), and calls cameraBoom for
every decision and for the cylinders; `ViewerBoom` forwards to the two compositions. `boomMeshDistance` is the same mesh stage
without a scene graph, built on pickGeom's `rayPartDistance`; `tests/verify-world-geom-boom.ts` proves it returns three's own
distance for every recorded pose (synthetic worlds and, with the dats, Holtburg A9B4 and the Facility Hub). Not modelled: material
groups that leave triangles out, draw ranges, morph targets, skinning.

Retail (note only, nothing here changes behaviour): `SmartBox::update_viewer @ 00453ce0` has no ray. It builds a `CTransition`
(`init_object(player, 0x5c)`, `init_sphere(viewer_sphere, 1.0)`, `init_path` from the player's cell to the sought position) and
calls `CTransition::find_valid_position`; the viewer ends where the 0.3 m sphere stops, and a failed transition falls back to the
player's own position. The web client's ray over render meshes and cylinders, then a sphere sweep over the physics BSPs
(`DungeonCollision.viewerSphereContact`) that may only shorten it, is an approximation of that one sphere sweep, and the ray
stage's 0.25 m cylinder padding and 0.5 m / `CAMERA_MIN_BOOM` floors are web-client inventions, so retail's collision does not
match it exactly (the sphere stage is the closer copy).

## math/ (three-free vector math)

`src/math/` (`vec3`, `quat`, `mat4`, `box3`, `sphere`, imported as `@ac/world-geom/math/index.js`) is the replacement for the three.js
math classes: write-into-`out` functions over `Float64Array` or plain number tuples, no allocation. Layouts are three's: vec3
`[x, y, z]`, quat `[x, y, z, w]`, mat4 column-major, box3 `[minX, minY, minZ, maxX, maxY, maxZ]`, sphere `[cx, cy, cz, r]`.
`tests/verify-world-geom-math.ts` compares every function with three on seeded random inputs (1e-9); `tests/verify-world-geom-math-three-free.ts`
is its boundary check. `mat4.invert` is `invert4Into` from `cameraMatrices.ts`. No caller uses it yet.
