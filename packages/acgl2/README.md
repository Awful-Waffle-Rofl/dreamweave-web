# @ac/acgl2

A three.js-free WebGL2 core for drawing Asheron's Call world geometry the way the retail client does: geometry and draw lists
prepared at load, a small program family, uniform buffers, texture arrays, a redundant-state cache, no scene graph. It shares
one GL context and depth buffer with three.js for now. `tools/check-acgl2-boundary.ts` fails CI if this package ever pulls
in `three` or `@ac/renderer`.

The GL core (M1-4) is `gl/`, `shaders/` and `draw/`; the world model (M1-5: terrain, statics, buildings and scenery as GPU resources and
cell-filed part records, cull, level pick, draw lists, portal punch) is `world/`. The host bridge (`?acgl2=1`, SceneManager) is M1-6 and lives
in the renderer package, not here. Scope of the world model today: outdoors, noon, no interiors. M2 (A2.0, A2.3) adds the interior CORE and the static light bake, below; nothing in the world model draws with them yet.

## Modules (`src/`)

| Module | What it is |
| --- | --- |
| `gl/GlStateCache.ts` | Shadow of the GL state the executor depends on; every setter compares first; `invalidate()` forgets everything; counts `glCalls`, program switches, texture binds, draws, triangles. |
| `gl/Capabilities.ts` | Device limits read once, optional `WEBGL_multi_draw` / `KHR_parallel_shader_compile`, sizes derived from the limits, and the startup self-check (`{ ok, reason }`). |
| `gl/MeshArena.ts` | One vertex buffer (36 B/vertex: position, normal, uv, RGBA8 baked colour at attribute 3, white unless the geometry gives one), one Uint32 index buffer with pre-offset indices, one VAO; free-list allocator (no compaction), doubling growth with a GPU-side copy. A mesh added with `recolorable` keeps its CPU vertex words so `updateColors` can rewrite its colours (A2.3). |
| `world/CellBake.ts` | The env-cell static light bake (A2.3): `bakeCellColors` (pure: cell vertices + normals + frame + the static light pool -> packed RGBA8 words), `StaticLightPool`, and `CellBakeCache` (per-cell results, rebaked when the pooled static count changes). See "Static bake" below. |
| `gl/TextureArrays.ts` | `TEXTURE_2D_ARRAY` buckets keyed by (width, height, wrap), plain RGBA8 (no sRGB decode on read), refcounted layers, full mip chains averaged in GAMMA space, limits from the device. |
| `gl/DataTextures.ts` | RGBA32F part-matrix texture and surface-record texture (layouts documented in the file), row-coalesced dirty uploads, pure packers. |
| `gl/Lights.ts` | The std140 `Lights` block (binding 1, 14352 B): 256 point lights (camera-relative position, range = falloff x 1.5, colour x intensity, static flag) and 192 light sets of 8 indices, the CPU `LightTable` that fills it each frame and the `LightUbo` that uploads the used part. Limits and what happens past them are in the file header: nothing throws, extras are dropped and counted. |
| `gl/Ubo.ts` | The std140 `Frame` block, and the block-offset texture (RGBA32F, one texel per landblock slot: origin minus camera, cells per side): pure packers and the two per-frame GPU objects. |
| `gl/DetailTextures.ts` | The two detail images (building = terrain_desc list index 1, environment = index 2; A4.6) as mipped REPEAT textures on units 7 and 8, one GL texture when both name the same image, plus the tiling each kind reads. `tiling = 0` is off. See "Detail textures" below. |
| `gl/ProgramSet.ts` | Compiles and links the whole family at init, polls `COMPLETION_STATUS_KHR`, never relinks. |
| `shaders/` | GLSL ES 3.00 sources for `land`, `mesh`, `punch`, `cell` (+ `gl_DrawID` variants, compiled only when multidraw is switched on). RETAIL's colour model, not three's: gamma-space `texel * light`, per-vertex linear fog (see `common.ts`). |
| `draw/Executor.ts` | Runs a pre-built `Int32Array` draw list through the state cache, setting blend, depth test / func / mask, frontFace, alpha-to-coverage, stencil, cull, colour mask and polygon offset explicitly per pipeline; opt-in `coalesce` and `multidraw`. |
| `draw/Pipelines.ts` | The standard program + fixed-function state table a draw list indexes (11 pipelines: land, punch, opaque, clip, the alpha blend variants, and `PIPE_CELL`). |
| `world/World.ts` | Loaded landblocks (`MAX_BLOCKS` slots), their parts in struct-of-arrays storage filed into 24 m cells (a sphere on a corner is in 4 cells, drawn once by a per-frame stamp), and the per-frame cull (f64 frustum -> block -> cell -> part), retail degrade level (`selectDegradeLevel`, the user's `degMul` and `degradeDistance`) and draw-list fill: the opaque and alpha lists, filled in retail order by `ListFill` (see "Retail list fill"). |
| `world/ListFill.ts` | The retail list fill (A4.1): the visible parts of a frame (per 24 m cell, per env cell) go through `@ac/world-geom`'s `RetailDrawPlanner`, and the plan becomes the opaque and alpha lists. See "Retail list fill" below. `world/PartFlags.ts` holds the part flag bits. |
| `world/Billboard.ts` | Part-pose helpers for the billboard degrade modes (matrix decompose and compose, `Matrix4.decompose` / `compose` arithmetic, allocation free). The rotation is `@ac/world-geom` `billboardRotationInto`. |
| `world/DynamicParts.ts` | Dynamic parts (A3.0): server objects the host animates and poses per frame. A contiguous band of part rows, `setObjectPose` (object x part composed on the CPU), cell filing that re-files only when the touched-cell set changes, a per-object surface remap applied at list fill, a drawn-last-frame bitmap. See "Dynamic parts" below. |
| `world/Appearance.ts` | Appearance -> surfaces (A3.1): an ObjDesc's per-part texture changes and composite palette become per-object surface slots and shared texture layers, and the object's `SurfaceRemap`. See "Appearance" below. |
| `world/ServerObjects.ts` | Server objects (A3.2): CreateObject (Setup, ObjScale, placement, ObjDesc AnimPartChanges) -> a dynamic-band object through world-geom `resolveSetupParts`, and held items (wielded weapons, shields, torches) attached to a holder's holding location through `heldItemMatrixInto`, recomposed on every pose of the holder. See "Server objects" below. |
| `world/ModelLib.ts` | Dat GfxObj / Setup / Surface -> arena meshes, degrade chains, surface records and texture-array layers, once, refcounted: a mesh, chain, surface slot or layer is freed when no live part references it (idle objects are kept up to `IDLE_OBJECT_LIMIT` for reuse, everything idle when the arrays refuse a texture). A texture the arrays refused (decoded, but no room) is never cached as missing: its binding keeps the magenta layer and is retried on the next load, but only after a layer was actually freed since the last try; a texture that cannot be decoded at all falls to a solid colour for good and is never retried. |
| `world/CellLib.ts` | Env cells (A2.1): `buildCellGeometryData` -> one arena mesh + one-level chain per cell through `ModelLib.addCellObject` (same refcounted surface path), the cell frame as one `acFrameMatrix`, and the outside-portal punch mesh (`retailPortalPunchDrawn`). `acquire` / `release` per placement. Filed into the World by `CellLoader` (A2.2); not drawn yet. |
| `world/CellLoader.ts` | Cell filing (A2.2): `loadCell` builds a cell through CellLib and files its mesh part and its stabs (`ModelLib.objectFor` + `World.addCellObject`) into the cell's part list and the lists of the cells each stab reaches into (world-geom `cellStaticSpill`, per stab); `unloadCell` gives it all back. Implements the host's `Acgl2CellFeed` (`Acgl2.loadCell` / `unloadCell` / `setCellFrame`). |
| `world/WorldLoader.ts` | Dat -> world: a landblock's terrain, LandblockInfo statics and buildings and generated scenery, placed exactly as the three.js path places them. Owns the block slots: a full world refuses (or, with a focus, evicts the farthest block for a nearer one). |
| `world/Terrain.ts` | One arena mesh per block at its retail LOD (`LandblockMesh` / `buildLandblockLod`, wound so the ground faces up under the host's mirrored view), the per-cell layer words (`planCellLayers`, the planner the three.js path shares) and the cell-layer texture (8 blocks per row). |
| `particles/ParticleEmitter.ts`, `particles/Particles.ts` | Particle emitters (A4.4): the host seam over the shared `@ac/world-geom` `ParticleEmitterSim` (the same simulation three.js runs), the retail update pacing, and the instanced draw (`shaders/particle.ts`). See "Particles" below. |
| `world/Frustum.ts`, `world/Math4.ts` | f64 frustum planes from view-projection; 4x4 helpers. |

## Using it (host call order)

1. Once: `new Acgl2({ gl })`, `finishPrograms()` (null = ok), `attachDats({ cell, portal, region })`, then `renderer.resetState()`.
2. Streaming: `loadBlock(landblockId, objects)` for every terrain block of the grid (`objects` = inside the object ring), `unloadBlock(id)`
   and `setObjectsLoaded(id, bool)` as the ring moves. `loadBlock` returns false when the block has no file OR the world is full (see
   Capacity); never ignore it.
3. Every frame: `renderer.resetState()`, `invalidateGlState()`, `beginFrame(frame)` (view, proj, camera, `degMul`, the user's
   `degradeDistance` (Render.DegradeDistance, 50 when omitted), sun / ambient / fog, and the graphics option rows: `landscapeTexScale`, `anisotropy`,
   `mipFilter`, `mipBias`, `environmentTextureShift`, `farLodScheme`, `detailTexturing` (the Environment Detail Textures row), plus the carried `landscapeDetailTextures`, `multiPassAlpha`:
   see "Graphics options" below; every one is read each frame, so an option change needs no reload), `drawOpaque(target)` (terrain, portal punch, opaque
   and clip objects), the host draws what it still owns (sky, creatures, particles), `drawAlpha(target)`, `renderer.resetState()`.
4. `stats` is a snapshot object built per read (read it once per frame, not per draw). `profile = true` times the cull and the submission
   into `cullMs` / `submitMs` (clock reads allocate, so they are off by default and both read 0 while off). `beginFrame`, `drawOpaque`
   and `drawAlpha` allocate nothing once the lists are at their working size and no terrain LOD plan is running (`tests/verify-acgl2-world.ts`
   measures the whole path, `tests/verify-acgl2-world-capacity.ts` the same with terrain loaded). Reading `stats` allocates.
   A terrain LOD plan (the viewer crossed a block boundary) allocates once when it is made (bounded by the block count) and then only for
   the meshes it builds, `LOD_BUILDS_PER_FRAME` per frame, nearest blocks first; each group of touching changing blocks switches in one frame,
   so a switched block never sits next to a neighbour still on its old mesh (no seam). The switch waits for the group's builds: a few
   dozen frames on a long jump, during which the old meshes stay consistent with each other.

## Capacity

- `MAX_BLOCKS = 2688` landblock slots: the 51 x 51 = 2601 grid of Landscape Draw Distance 25 (the menu's largest) with 87 spare. Landscape
  Draw Distance 15 ("High") is 961 blocks, 8 ("Medium") 289. Block origins live in an RGBA32F texture (a uniform block is only
  guaranteed 16384 bytes = 1024 slots), the per-cell layers in an RGBA32UI texture 1024 texels wide x 336 rows (8 blocks per row), both
  inside the WebGL2 minimum `MAX_TEXTURE_SIZE` of 2048.
- A full world is loud: `loadBlock` returns false and `stats.blocksRefused` counts it (non-zero = terrain is missing). When full, a
  requested block that is nearer the focus than the farthest loaded block evicts it (`stats.blocksEvicted`); the focus is `setFocus(id)`
  or, by default, the last frame's camera block. `stats.blocksLoaded` / `blocksCapacity` give the fill.
- Device needs (checked at construction, `health.reason` names a miss): 6 fragment texture units, 3 vertex texture units, `MAX_TEXTURE_SIZE`
  of at least 1024, one uniform buffer binding.

## Cell core (M2, A2.0)

What the interior steps build on. Nothing in `world/` produces cell draws yet; a host or a later step uses these directly.

- **Vertex colour.** `MeshArena` vertices are 36 B: the ninth word is an RGBA8 colour (attribute location 3, normalised). `MeshGeometryInput.colors` (one `packVertexColor(r, g, b, a)` word per vertex) is the retail per-vertex diffuse, the BAKED static light of an env cell; omitted = white, which is what objects and terrain write, so no M1 output changes. Double-sided reversed copies keep the colour.
- **Part texel 3** is assigned once, `(blockIndex, lightSet, translucency, luminosity)`: `y` = index into the Lights block's sets, -1 = none; `z` = part translucency (alpha x (1 - z)); `w` = part luminosity (the part material's emissive, -1 = none; a surface with luminosity of its own wins, see Part translucency below). `PartMatrices.set(index, m, origin, block)` PLACES a part (matrix and block): the first `set` of a row starts `y`, `z`, `w` at the defaults, and a later `set` (moving the part) keeps them, so a 4-argument call can never reset them. `setLighting(index, { lightSet?, translucency?, luminosity? })` changes the named fields (validated: light set an integer in -1..191, translucency 0..1, luminosity -1 or 0..1, NaN refused); `release(index)` (World calls it when it frees a part) makes the next `set` start from the defaults. The `cell` program reads `y`, `z` and `w`; `mesh` reads `z` and `w` (A4.0) and `y` only for `PART_DETAIL_BUILDING`; `land` / `punch` ignore them, so a part with a light set drawn by `mesh` is lit by the sun only.
- **Lights.** Per frame, after `beginFrame`: `acgl2.beginLights()` (resets the table with the camera `beginFrame` was given, so the light positions and the Frame block share one camera), `lightTable.addLight(...)`, `lightTable.addSet(indices, n)`, then `acgl2.updateLights()` (it throws if the table was reset with a different camera). Both draw paths (`drawList`, `drawOpaque` / `drawAlpha`) bind the block. Past 256 lights or 192 sets `addLight` / `addSet` return -1, the extra is dropped and counted in `lightTable.stats`; write -1 into the part's light set then. Only POINT lights (DAT LightInfo type 0) are implemented: `addLight(..., type)` refuses a directional or spot type (returns -1, counts `stats.unsupportedLights`) instead of lighting it as a point. After `restoreContext` the CPU table is uploaded again at once, so a host that updates lights only when they change loses nothing; a host that never called `updateLights` gets an empty block (count 0).
- **`cell` program** (`PIPE_CELL`, opaque pass; clip and alpha variants are `{ ...table[PIPE_CELL], pass, blend }`): per vertex `clamp(baked colour + Frame.ambient.rgb * Frame.ambient.w + the part's DYNAMIC lights)` (the wall takes the object-scaled ambient, as an object does: retail has one render ambient, `SmartBox::SetWorldAmbientLight` @ 004530a0, passed `ambient_color * (|sunlight| * 0.2 + ambient_level)` by `LScape::set_landscape_lighting` @ 005054d0, so a SeenOutside cell's walls carry it; measured on the three.js program at the Holtburg inn at noon, `acAmbientScale` 1.4387 on a wall), per fragment `texel * clamp(light + emissive)`, then the same fog and output encode as `mesh`. No sun (the host puts the dungeon ambient, white 0.2, with `Frame.ambient.w` 1 in the Frame block). The light term is retail's fixed-function point light, `colour * intensity * max(0, N.L) / d` for `d < falloff * 1.5` (`config_hardware_light` @ 0059ad30); static lights in a set are skipped because they are already in the baked colour. Cell meshes are drawn UNCLIPPED (no clip plane), as retail does. The JS mirror is `shaders/cellLightMirror.ts`; `tests/verify-acgl2-cell-light.ts` pins it to goldens computed from `@ac/world-geom` lightingMath, and `tools/acgl2-gl-smoke.ts` reads a real cell pixel back against it.

### Cell library (A2.1) - what A2.2 to A2.5 must know

- `new CellLib(lib, { cell, portal }, punches?)` (`punches` = the `World`: `addPunchMesh` / `setPunchMesh`); `acquire(cellId)` (reads the EnvCell + Environment) or `acquireBuilt(cellId, cellStruct, source)`; `release(rec)` per placement. `CellRec`: `chain` (give to `World.addPart`; -1 = nothing drawable, the cell may still have a punch), `mesh`, `matrix`, `punchId`, counts.
- **World matrix: `cells.writeWorldMatrix(rec, out)`.** `rec.matrix` is the cell frame, landblock-local, and is SHARED by every placement of the cell: copy it first, never write into it (a second add of the block offset would drift the cell by a block per reload). `writeWorldMatrix` copies `rec.matrix` into `out` and adds the offset derived from the cell id.
- **Punch: CellLib owns the registration.** With a registry, each cell's punch is registered when the cell is first acquired and its id is in `rec.punchId` (pass it as `World.addPart`'s `punch`). Ids are recycled: `release` re-points the id at an empty range and the next cell reuses it, so `World`'s append-only punch table is bounded by the peak count of live cells, not by churn.
- **Context loss: `ModelLib.rebuildArena(arena)` THEN `CellLib.rebuild()`.** CellLib has no arena of its own (it reads `lib.meshArena`); `rebuild()` re-adds the punch meshes and calls `setPunchMesh` for every registered id. Forgetting it throws on the next `acquire` / `release`.
- The arena coalesces adjacent batches of one surface slot, so the mesh's draw batches (`lib.meshes[mesh].rec.batches`) can be fewer than `CellRec.batches` (world-geom's (surface, clamp, sidedness) batches); a double-sided polygon's reversed copy sits in the same batch.
- The chain's sort centre is the mesh bounding-box centre (retail's cell sort is M4 scope). The mesh is `MeshEntry.cell = true`.
- Batch rows in `ModelLib.batches` for a cell mesh keep the SURFACE pipelines (`PIPE_MESH_OPAQUE` / `PIPE_MESH_CLIP` / the alpha variants), not the cell program: the drawer maps them to `PIPE_CELL` and its clip / alpha variants (`{ ...table[PIPE_CELL], pass, blend }`, which the standard table does not yet contain).
- Vertex colour is WHITE: `buildCellGeometryData` provides no baked static lighting. The baked colours come from `world/CellBake.ts` (see Static bake below), passed as `colors` / `backColors` on the mesh geometry.
- Cell meshes are drawn unclipped; nothing in `CellLib` builds a clip.

### Cell filing (A2.2) - what A2.5 must know

- **Lists.** `World` keeps one part list per env cell beside the 24 m grid: `cellListHead(cellId)` / `cellListHeadAt(ids, i)` (-1 = none), `nodePartAt(n)`, `nodeNextAt(n)`. Env-cell parts are NEVER in the grid, so `cull` does not see them. A part is in its OWNER cell's list and in the list of every cell it spills into, so a drawn cell's list holds its own mesh part, its own stabs and neighbours' stabs that reach into it.
- **Draw once.** `World.claimPart(i)` is the shared stamp (the same array and counter as the grid's): true the first time a part is claimed since the last `cull`, false after. Walk each drawn cell's list and draw a part only when it claims. Call it between `cull` and the next `cull`; a claim before the first `cull` of the frame belongs to the previous frame's stamp.
- **The cell's own part** has `PART_CELL | PART_CELL_MESH` in `flags[i]`, the chain of the cell mesh, and `punchOf[i]` = the outside-portal punch id (-1 = none; `World` draws punches with the part's matrix as for a building). Every stab part has `PART_CELL` only. `objOf[i]` is the stab's Setup / GfxObj id. `cellOwnedParts(cellId)` lists the parts a cell owns, `cellListParts(cellId)` those in its list (tests).
- **Level pick.** `pickLevel` skips the land-cell step for a `PART_CELL` part (`landCells: false` in three's furniture pool: `CObjCell::GetViewerDistance` is 0 in a cell): object origin when beyond `object_distance_2dsq`, else the part's sort centre. A cell mesh has no degrade chain (level 0).
- **Matrices.** Part rows are the world matrices with the block offset added to a COPY (the `CellRec` keeps its landblock-local matrix). Cell stabs sit at their exact DAT frame, as three's EnvCellRenderer and `WorldLoader` statics do.
- **Not filed (stay on three).** A stab whose Setup has a default animation (`CellLoader.policy.fileAnimated`, off). This differs from the landscape (M1 files animated Setups at their Resting frame, parity class A). A scripted Setup (torch, brazier) IS filed as a mesh; its emitters are three's (`policy.fileScripted`). Counters: `Acgl2.cellStats` (`animatedSkipped`, `scriptedSkipped`, `spilled`, `spillUnknown`, `refused`, `noData`, `punchOnlyDropped`).
- **A2.5 hides only what acgl2 filed, never a whole cell group.** three keeps drawing every stab acgl2 did not file (its per-object animated stabs), so the host must not hide a three cell group wholesale: hide, per drawn cell, exactly the three drawables whose stab acgl2 filed. `Acgl2.cellStabs(cellId)` (`CellLoader.stabsOf`) returns `{ filed, unfiled }`: `filed` holds positions in the EnvCell's `staticObjects` list that have parts in the World, `unfiled` is `{ index, id, reason }` for the rest (`animated`, `scripted`, `noModel`: the id names no readable Setup or GfxObj, `noGeometry`: nothing drawable). The cell's own mesh part is always filed when the cell has a mesh. Measured on the dats: animated stabs are 3 of 734 Setup stabs in the Town network block 0x0007 and none in Holtburg or dungeon 0x5950; a punch-only cell (an outside portal with no mesh) is dropped and counted in `punchOnlyDropped`, 0 in the retail dat.
- **Blocks.** A cell needs its block's slot: the landblock's own when loaded, else a terrain-less cell-only slot freed with the last cell (`World.ensureCellBlock`). A block with open cells is not evicted (`WorldLoader.makeRoom` skips it) and keeps its slot when the streamer unloads it (`World.removeBlock`); loading its terrain again takes the slot over. A cell that needs a new slot in a full world is refused (`loadCell` false, `cellStats.refused`) unless a block farther from the focus, with no open cells, can give its slot up.
- **Allocation.** The host's `CellFrame` sets are `CellIdSet` / `CellRects` (typed arrays plus `count`), not `Set`s: walk `drawn.ids[0 .. count)` with `World.cellListHeadAt(ids, i)`: an id above 2^31 read from a Uint32Array is a heap number as soon as it is passed to a function that is not inlined (measured 16 B per call, caught by the per-frame test), and `cellListHeadAt` reads it inside. `cellListHead(id)` takes a number you already hold. Never write `id >>> 0` on such an id in the frame path.
- `setCellFrame` is a STUB: it records the scalars of the host's `CellFrame` (`mode`, `frameNo`, `landscape` and the `count` of `drawn`, `rects`, `openGate`, `pool`) in `cellFrameRecord` and keeps nothing of the frame. `CellFrameInput` restates the host's `CellFrame` STRUCTURALLY (this package cannot import the renderer); `tests/verify-acgl2-cell-filing.ts` pins `Acgl2` to the host's `Acgl2CellFeed` (`const feed: Acgl2CellFeed = acgl2`), so tsc fails if either shape drifts.
- **Caches.** The loader keeps each block's parsed cells and boxes while the block has an open cell, so a 600-cell dungeon is read once; they go with the block's last cell. Model boxes (Setup / GfxObj) are a 4096-entry FIFO.

## Static bake (M2, A2.3)

The `cell` program reads the BAKED static light from the vertex colour; `world/CellBake.ts` makes it. Retail burns every pooled static light into a cell mesh's vertex diffuse (`D3DPolyRender::SetStaticLightingVertexColors` @ 0059cfe0, through `calc_point_light` @ 0059c8b0) and burns again only when the pooled static COUNT differs from the count the mesh was burned with (acclient.exe: `ConstructMesh` @ 0059dfa0 starts the byte at 0xff, `onlyOnce` .data 0x820e2c is 1, the skip test is at 0059d00c..0059d01e). The per-vertex term is `@ac/world-geom` lightingMath's `retailStaticPointLight`, the same equation three.js's env-cell shader evaluates; the bake repeats it in-line (same operations, same order, world-geom's constants) so it allocates nothing per vertex.

- **Pool.** `StaticLightPool`: `clear()`, then `add(x, y, z, r, g, b, intensity, falloff)` per pooled static point light, nearest the player first (f64 world, render axes, `r g b` the raw DAT colour bytes / 255, NOT times the intensity). `pool.count` is the bake trigger. Point lights only (DAT LightInfo type 0): retail's static directional lights are not baked.
- **One cell.** `bakeCellColors({ positions, normals, origin?, orientation? }, pool, out?, { ambient?, negateNormals? })` returns one packed word per vertex (alpha 255, stored as retail stores it: `trunc(float32(v) * 255)`). Vertices are what world-geom `buildCellGeometryData` returns (cell-local, Y up); `origin` (f64) and `orientation` (quaternion x, y, z, w, render axes, the one the host places the cell with) put the cell in the pool's world frame. Each light is carried into the cell's local frame once per bake (retail's `LIGHTINFO::convert_to_local`), so the large world coordinates cancel in f64.
- **Many cells.** `CellBakeCache(pool)`: `bake(key, source, { back?, ambient? })` at load returns `{ colors, backColors, bakedCount }` (live arrays: a rebake rewrites them in place; `back` defaults to TRUE, `false` is the opt-out for a cell with no double-sided triangle; a second `bake` of a held key returns the same result object, so re-read its arrays); `update(onRebaked, maxCells = 8)` once per frame rebakes every cell whose own `bakedCount` differs from `pool.count` (at most `maxCells` per call, so a change spreads over frames and converges; `Infinity` is explicit) and calls `onRebaked(key, result)` so the caller can push the colours on; when every cell is already at the pool's count it costs one comparison and allocates nothing. A pool refilled with different lights but the same count is NOT rebaked (retail compares the count only); `invalidateAll()` forces it.
- **Into the arena.** First fill: `MeshArena.add({ ..., colors: r.colors, backColors: r.backColors }, resolve, { recolorable: true })`. Rebake: `arena.updateColors(meshId, r.colors, r.backColors ?? undefined)` (both calls THROW for a mesh with reversed copies and no `backColors`, so a missing back bake cannot silently light them with the front colour) then the normal `upload()`; it re-sends the mesh's vertex range only. `backColors` (one word per BASE vertex, baked with `back: true`, i.e. lit with -N) colours the reversed copy of a double-sided triangle: retail lights that copy with -N (`ConstructMesh` @ 0059dfa0 `copyVert(..., -1)`), so it does not take the front's baked light.
- **Ambient: do not bake it twice.** The `cell` program adds `Frame.ambient` to the baked colour, so the default bake carries none. `SEALED_CELL_AMBIENT` (white `DUNGEON_LIGHT_MINIMUM` 0.2) is the dungeon value for a caller that bakes the complete static look into the colour (Frame ambient then 0); a SeenOutside cell's ambient follows the sky and must never be baked. Baking it in and leaving the Frame ambient on counts it twice.
- **Pins.** `tests/verify-acgl2-cell-bake.ts` (always runs: a synthetic room against the JS mirror of three's env-cell term, `tests/_harness/acgl2CellBakeMirror.ts`, and against world-geom `retailStaticPointLight`; the rebake trigger; sealed ambient; the arena path; no allocation), `tests/verify-acgl2-cell-bake-dat.ts` (real Holtburg and dungeon cells with the lights the dat places there; needs the dats), and the cell pixel check in `tools/acgl2-gl-smoke.ts`.

## Cell frame paths (M2, A2.5)

`setCellFrame(frame)` takes the host's `CellFrame` (cellFeed.ts; this package restates the shape as `CellFrameInput`, it never imports the renderer). The drawn and pool ids are COPIED (the host reuses its sets); the rest is recorded as scalars. Per frame, `beginFrame` then: gathers the nearest `maxStatic` (`degradeLevelDerived(degMul).maxStaticLights`) DAT lights of the pool cells to the camera into the `StaticLightPool` (`CellLightGather`, from the per-cell `CellLightStore` that `CellLoader` fills at load), runs `CellBakeCache.update` (a pool-count change rebakes the cell and `MeshArena.updateColors` sends the colours to the GPU), writes the pooled lights and one set per drawn cell into the Lights block, and culls.

- **Modes.** 0 outdoors: landscape + the drawn cells (a doorway punch only with the landscape). 1 indoor view: the landscape only when `landscape`, then a depth-only clear, then the cells (retail `PView::DrawCells` order, as three's `renderIndoorView`); the opaque list is `[landscape][ordered tail][cells]` split at `world.opaqueSplit`. 2 dungeon: cells only, the landscape never, the sealed ambient (white 0.2, `Frame.ambient.w` 1) written by the world whatever the host passed. No cell frame (or `clearCellFrame()`): the landscape alone, as in M1.
- **Bake timing.** A cell is baked at load against the pool of the last frame; `prepareCells` then rebakes (`CellBakeCache.refresh`) every DRAWN cell whose bake is at another pooled count, unthrottled and before anything draws (retail burns a mesh's static light as it draws it), and leaves the loaded-but-not-drawn cells (a dungeon holds 600+) to the throttled `update` (8 a frame) or their first draw.
- **Drawn set.** Exactly the ids named; an id the world never opened is ignored. Cells are drawn UNCLIPPED (retail's cell draw has no clip); `rects` and `openGate` are recorded only (a building-portal cell is in `drawn` because the host's visibility rule says so).
- **Pipelines.** A cell batch row keeps its surface pipeline in ModelLib; the cull maps it through `CELL_PIPELINE_OF` to `PIPE_CELL` (opaque), `PIPE_CELL_CLIP` or the alpha variants (`PIPE_CELL_ALPHA` ... `PIPE_CELL_INVALPHA_ADD`), each `{ ...mesh pipeline, program: cell }`. `PIPELINE_COUNT` is 17.
- **Objects in cells.** A stab or a dynamic part (a non-mesh cell part) takes the part light-set channel `LIGHT_SET_OBJECT_BASE + set` (255..447; a cell mesh keeps -1..191): the cell program then uses no baked colour (a white vertex colour would read as "fully baked"), ambient times `Frame.ambient.w`, and the set's lights static or not. The set is chosen PER PART by retail's rule (A3.4, "Object lights" below); the per-cell set (the nearest pooled lights to the cell centre plus the dynamic lights) is only the fallback when the set table is full.
- **Ids are int32 keys.** Cell ids above 2^31 read from a Uint32Array are doubles and box on a `Map.get`; the world keys its cell tables by `id | 0` so a frame allocates nothing.
- **Executor.** `execute(list, count, ctx, first)` runs records `[first, count)`: the indoor view's two segments.

The viewer light (`setViewerLight`, retail `SmartBox::viewer_light`: white, intensity 2.25, falloff 10, 2 m above the player, in the player's cell) is a dynamic light like the ones server objects carry (A3.4): it joins the dynamic list, lights the drawn cells' geometry and is picked per part like any other. Limitations: spell and projectile lights are fed only as the Setup lights of a server object (a projectile that is a server object with LightingOn); the landscape's alpha draws in the alpha pass, after the indoor view's depth clear (in mode 1 the landscape alpha and the cell alpha share one sorted alpha list, so a translucent landscape object hidden behind a hill but seen through a portal may draw over terrain it should be occluded by; whether retail draws landscape alpha before its depth clear is [?], unchecked against the decomp: look at a doorway halo in a twin before changing it); animated stabs are not filed (three keeps drawing them); a stab lit per cell rather than per object; three's shadow pass still sees the cell geometry; the indoor view's three-drawn objects share one main pass instead of three's per-cell passes.

## Retail list fill (A4.1)

`World.cull` finds the visible parts (frustum, retail degrade level); `ListFill` decides the ORDER. Per frame it hands the planner the cells the retail client walks: for the landscape, each loaded
block in view with its 24 m cells (`cells[8 * x + y]`, x east, y north = world z), the viewer's block and cell from the camera, each cell's visible parts, and a building in its OWNER cell; for env
cells, the drawn cells in the order the host gave them, each with its structure (its own mesh part) and its stabs. `RetailDrawPlanner.planOutdoor` (no env cell drawn) or `planIndoor` (otherwise; the
landscape is passed when it draws) returns the retail sequence, which becomes the two lists. `World.listStats` counts the plan (immediate, clip and alpha entries, flushes by reason, drops, segments)
and `World.listPlan` is the plan itself; neither is part of the pinned `FrameStats` keys.

**The pass split.** The host runs two passes with its own three.js objects between them, and an alpha surface has to blend over those. So the retail sequence is divided, not run in one:

- `opaqueList` (`drawOpaque`): terrain and portal punches first (as before); then, per SEGMENT (the plan entries between two flushes), that segment's immediate draws batched by (pipeline rank, texture bucket),
  then the clip entries of the flush that ends the segment, in retail insertion order. A segment ends at each flush that drew something (a building flush, a per-cell threshold flush of 2250, the landscape
  flush of an indoor view, the frame-end flush).
- `alphaList` (`drawAlpha`): the alpha entries of every flush, flush by flush, each in retail insertion order (the Clip list of a flush is drawn before its Alpha list; alpha is never sorted by distance).
- The indoor view's depth clear (`opaqueSplit`) falls where the cells' records start: after the landscape's segments and its landscape-flush clip entries.

**Batching, and the retail reason for each.**

- Immediates of ONE segment sort by pipeline rank (terrain, punch, opaque, ordered tail, cell program) and texture bucket. They are opaque, depth-tested LESS with depth writes and no blending (retail's `SetSurface`
  @ 0059c4d0 state, `Pipelines.ts`), so any order gives the same pixels except at exactly equal depth, which two coplanar opaque surfaces can only produce in a model that keeps its surface order: such a mesh is
  `ordered` and keeps its plan order in the tail rank (as before): the tail's records sort on one constant bucket, so rows in different texture buckets stay in surface order (the recorded bucket, which the
  executor binds, stays each row's own). A mesh in an env cell is never in the tail.
- Segments are NOT merged. A clip surface blends and writes depth, so an immediate drawn after a flushed clip entry is rejected behind it or wins in front of it, which only matches retail when the segment boundary
  is kept (pinned by "an immediate in a cell drawn after a threshold flush follows the flushed clip entries").
- Terrain and portal punches stay at the head of the list (whole block meshes, not per land cell). The retail terrain draws per land cell in the cell walk; terrain is opaque and depth-writing, so its position
  matters only against an alpha surface flushed earlier. The punch is depth-only. [drv] A terrain cell behind an alpha surface flushed before it would, in retail, overwrite that surface; here the alpha surface draws
  over it. That needs the walk order to disagree with depth, which the ring order does not do for terrain; it was not measured.
- Clip entries are NOT batched: their retail order is insertion order, so consecutive clip records can differ in pipeline, bucket and surface, and the executor's coalesce and multidraw runs are shorter on them
  than on the old sorted clip block. `tools/draw-census.ts --acgl2` reports the cost in draws, program switches and texture binds; the frame cost is in the PR.

**What the pass split does not reproduce.** In retail every flush draws in the middle of the walk, so an opaque surface walked after a flush overwrites an earlier flushed alpha surface wherever it is behind it. Here
all alpha draws after all opaque (and after the host's creatures and particles), so alpha always blends over what is behind it. The planner's order of alpha against alpha, and of clip against clip, is exact; alpha
against later opaque is not. This keeps the host contract (creatures, particles and the sky pre-pass see the finished depth) and is the deliberate trade. The indoor view's landscape alpha (the landscape flush) still
draws in the alpha pass, after the depth clear, as in M2: whether retail draws it before the clear is [?], unchecked (look at a doorway halo in a twin before changing it).

**What each plan input is.**

- Which cell a part is filed in: every 24 m cell its bounding sphere touches (`World.fileSphere`), so a part is a candidate in each VISITED cell that holds it and the planner draws it at the first in ring order (retail's
  once-per-frame stamp). A cell the cell sphere test culls is not visited, so a part may be drawn from the next cell in ring order rather than from the culled one: retail has no such cull (`alwaysDrawObjects`), so
  the position in the walk can differ for a part whose first cell is off screen. [drv]
- CYpt (`sortKey`) is the part's viewer distance before the degrade rule's 1 / scale: `CPhysicsPart::UpdateViewerDistance` @ 0050e030 stores the distance, then divides by the scale for `get_degrade`. The per-cell
  sort (descending, stable, in place) is the planner's; equal keys keep the cell list's order, which is acgl2's filing order (newest first), not the order retail's list had when the object entered the cell [?].
- Building: a `PART_BUILDING` part is drawn from its owner cell only, the cell of its object origin when the part's sphere reaches it, else the cell of the part's centre; the hard flush comes before it. A second
  building part of the same cell is an ordinary part of that cell (one flush per cell, not per part) [?: whether retail draws a multi-part building under one `DrawBuilding`].
- Env cells: ordinal in the drawn list is the planner's cell id (the host's `drawn.ids` order, walked from the END as `PView::cell_draw_list` is; whether the host's order is the flood order is [?]). A cell's own mesh
  part is its structure (a cell whose mesh is culled or absent has none and still draws its stabs: `DrawObjCellForDummies` has no structure test). Outdoors with env cells (mode 0) uses the indoor frame shape
  (landscape, landscape flush, then cells) without the depth clear; whether retail orders a doorway view that way is [?].
- Plan ids: a part's id is `PART_ID_BASE + part index` and an env cell's its ordinal below `PART_ID_BASE` (65536), so the planner's two stamp spaces stay disjoint. At most `MAX_PLANNED_CELLS` env cells are planned a
  frame; the rest are counted in `listStats.cellsRefused`.

- **The cell program comes from the walk, not from the part.** `visitPart(i, cellWalk)` records per part whether the env-cell walk found it, and the records take the cell programs (`PIPE_CELL`, `PIPE_CELL_CLIP`) and the cell rank from that. A dynamic part filed in an env cell carries only `PART_DYNAMIC`, never `PART_CELL`, and still draws with the cell programs, on the cell side of `opaqueSplit`.
- **Draw once across the two walks (invariant).** `planIndoor` restarts its draw-once stamps after the landscape pass, so a part filed in both a land cell list and an env cell list would be planned twice. `cullCells` therefore never files a part the landscape walk already claimed (it is drawn by the landscape pass, once); a part first found by the cell walk may be in several env cells and is drawn at the first in plan order, as before. No producer files a part in both today; the invariant is pinned by a test, not left to the producers.
- Dynamic parts (A3.0): a band part goes through the same fill. `World.markDrawn(i)` runs once per drawn part in `visitPart` (the draw-once stamp is the same one), and the object's surface remap is applied to each record's slot and bucket when the plan is converted (`ListFill.remapRow`).

**Allocation.** The planner, plan, per-part records, per-cell and per-block records and the sort scratch are pooled; a frame allocates nothing once they are at working size. A part keeps one surface-kind array per batch count it has drawn (`byLen`), so a degrade flip between two level meshes reuses them (two allocations in the part's life, none per flip).
`tests/verify-acgl2-list-fill-alloc.ts` pins this in a scene that moves (two alternating cameras: levels flip and per-cell counts change), with the windowed `youngGrowth` probe and positive controls.

**Checks.** `tests/verify-acgl2-list-fill.ts` (hand-built scenes whose expected order is derived from `tests/fixtures/world-geom-draw-order-golden.json`, on the lists and on the executor's draw calls),
`tests/verify-acgl2-list-fill-alloc.ts` (zero allocation under a moving camera), `tests/verify-acgl2-list-fill-dat.ts` (Holtburg: the world's lists against `RetailDrawPlanner` fed the same inputs by an independent builder; needs the dats).

## Dynamic parts (M3, A3.0)

Creatures, players and items are posed by the HOST (AnimationPlayer / MotionManager / SkeletonSystem); acgl2 composes the pose into part rows and draws them through the same cull, list and executor as the statics. `world.dyn` (a `DynamicParts`; null unless `Acgl2Init.dynamicParts` > 0. The default is 0 so no existing host's part rows move; a host that poses server objects passes `RECOMMENDED_DYNAMIC_PARTS`, 4096 parts).

- **API.** `h = acgl2.addDynamicObject(setupOrGfxObjId)` (or `world.dyn.addObject(rec)` with an `ObjectRec`): -1 when the band has no contiguous run (`dyn.stats.refused` counts it; non-zero = creatures are missing). Per frame BEFORE `beginFrame`: `world.dyn.setObjectPose(h, entry, frames?, cells?, nCells?)`, `entry` = the object's world matrix (column-major f64, Y-up, block origin included: what `World.addObject` takes), `frames` = `AnimationPlayer.getPartTransforms()` as it is (AC axes `{ origin, orientation }`), addressed by SETUP part index (`ObjectPart.index`: it differs from the position in `ObjectRec.parts` when an earlier Setup part has no geometry), omitted/null = rest pose, a missing frame = that part's rest pose. `cells` = the ENV CELL ids the object is in (full ids, `0xXXYYCCCC`, the first `nCells` of the array; the host knows the physics cell): with at least one the object is filed in those cells' lists and NOT in the grid, without any it is outdoors. A part is `entry x acFrameMatrixInto(frame, the Setup's scale)`. `hideObject(h)` unfiles it (a later pose re-files); `removeObject(h)` frees rows, nodes and model references, and the handle is dead for good: a handle is `reuseCount * cap + slot` (a plain number kept below 2^31 by wrapping the count after `floor(2^31 / cap)` reuses of one slot), so one kept past `removeObject` is refused by every call even after the slot is reused. Ids in `cells` may repeat (one node per distinct cell). `dynamicParts` must be a finite number >= 0 or `World` throws.
- **Band.** Part rows `[0, dynamicParts)` of the part-matrix texture; static parts start at `dynamicParts`. An object takes ONE contiguous run (first fit, lowest address, freed runs merge), so a frame that moves N objects dirties a few adjacent texture rows (256 parts a row) and uploads as one or two `texSubImage2D` runs. 100 objects of 5 parts moving = 2 rows, 1 run (`tests/verify-acgl2-dynamic-parts.ts`; a control of 100 scattered movers takes 100).
- **No write when nothing changed.** A pose whose matrix equals the last one writes no row, so nothing uploads (`dyn.stats.skipped`). A host that re-sends every object every frame costs the compare only.
- **Filing.** The part's sphere is filed in the 24 m cell lists it touches among the LOADED blocks (the `fileSphere` test, in `World.dynTouchedCells`) and re-filed only when that set changes (`stats.refiles`): unlink what dropped out, link what is new. A block loaded or unloaded marks the band stale; the next `cull` re-files every posed part and re-binds rows whose block slot went away. A sphere over `MAX_DYNAMIC_RADIUS` (256 m) or not finite is not filed and is counted (`stats.rejected`). Indoors the object is filed in exactly the lists named by `cells` (`World.dynLinkCell` / `dynUnlinkCell`; the same diff as the grid, so a new cell set re-files even when the matrix is unchanged, and a pose with the same matrix and the same cells still writes nothing). A dynamic node stays in a cell's list when the cell closes (`removeCell` frees only dead parts) and is found again when it reopens; an emptied list keeps its key (head -1) rather than deleting it, so an object walking between cells does not delete and re-add Map keys; no test pins that choice, it is a precaution. EVERY list walk (`cullLandscape`'s grid walk and `cullCells`) does, per part it is about to draw: `claimPart(i)` (draw-once), the frustum and level tests, then `World.markDrawn(i)`, which sets the object's bit in `dyn.drawnLastFrame` and returns its `SurfaceRemap | null` to apply to the batches. `dyn.beginFrame()` comes before any walk and `dyn.endFrame()` after all of them, or a bit set by a late walk is lost. `cull` places `dyn.beginFrame()` / `dyn.endFrame()` around both walks; a test that reads `drawnLastFrame` indoors drives `setCellDraw` + `cull`.
- **Draw-once.** A band part uses the same `stamp` array as a static part, so one in 4 cells draws once, and a static and a dynamic part in the same cell each draw once. `partFlags` carry `PART_DYNAMIC`.
- **Surface remap.** `world.dyn.setRemap(h, new SurfaceRemap([{ from, toSlot, toBucket, part? }]))` (null clears). Applied at list fill: a batch whose surface slot is `from` is recorded with `toSlot` and `toBucket` (a draw record carries both); the pipeline is the original batch's. A pair names ONE part (`part` = its position in `ObjectRec.parts`) or, without `part`, every part; the cull asks `findAt(slot, ordinal)` (`DynamicParts.ordinalOf(row)`, once per part), and a part's own pair wins. `AppearanceLib` (below) builds the remaps; `find(slot)` still answers for any part. `DynamicParts.onRemoved` is called with the handle at the start of `removeObject`; `recOf(h)` returns the handle's `ObjectRec`.
- **Drawn last frame.** `world.dyn.drawnLastFrame` (a stable `Uint32Array`, one bit per object SLOT = `handle % cap`, not per handle: a reused slot's handle is above `cap`) and `drawnLastFrameOf(h)` (use this one): objects with at least one part past the frustum and level pick in the most recent `cull`. Read it when updating poses for the next frame (skip the animation of what was not drawn).
- **Stats.** `world.dyn.stats`: `objects`, `parts`, `bandUsed` / `bandCapacity`, `filedNodes`, per frame `posed` / `skipped` / `refiles` (the interval before the last `cull`), cumulative `rejected` / `refused`. `Acgl2.uploadStats` (`partBytes`, `partRuns`, `partFullUploads`): the part-matrix texture bytes and `texSubImage2D` calls since `beginFrame`, read after the draws (a whole-texture re-upload after growth or a context loss counts as one run). It is a separate getter, not part of `FrameStats`, so the host's pinned stat names do not change.
- **No allocation per frame.** `setObjectPose`, the refile and the part-row write allocate nothing once the band's records are at their working size (`PartMatrices.set` writes into the shadow in place). A part whose sphere touches more cells than it ever has grows its record once.
- **Not modelled yet.** Shadows, particles, alpha order within an object. (Per-part translucency and luminosity: see Part translucency and luminosity.)

## Part translucency and luminosity (A4.0)

`serverObjects.setTranslucency(h, part, t)` and `setLuminosity(h, part, v)` (`world.dyn.setPartTranslucency` / `setPartLuminosity` underneath): `part` is a SETUP part index (`ObjectPart.index`, what a PartTranslucency hook names), -1 = every part of that object (a held item is its own object). Values live in two per-row arrays in `DynamicParts` (so they may be set before the first pose, and survive a move or a re-bind) and in the part row's texel 3 (z, w) once the row is placed; no call allocates. The object floor (`translucencyOriginal`, `CPhysicsObj::SetTranslucencyInternal @ 0050f960`) and the Cloaked rule (`physobj->state & 0x100000` makes the part call a no-op) belong to the HOST, which owns PhysicsState; so does `SetTranslucencyHierarchical @ 005116c0`. The retail rules, with addresses, are the header of `src/world/PartFade.ts`. In short:

- **t = 1** sets the part's draw_state no-draw bit (`CPhysicsPart::SetTranslucency @ 0050e670`, `CPhysicsPart::Draw @ 0050d7a0` returns first): `PART_UNDRAWN`, no list record, not counted as drawn. **t above 0** gives the part's material alpha 1 - t (`SetTranslucencySimple @ 005396f0`; `has_alpha` is "1 - t < 1" in single precision, so a t below 6e-8 stays opaque): `PART_FADED`.
- **List fill seam (wired into `ListFill`, A4.1 + A4.0).** `World.flags[i] & PART_FADED` is the per-part input and `fadedPipeline(p)` the pipeline. Retail's rule is `DrawMesh @ 0059d4a0` with `s_AlphaDelayMask` 14: an opaque subset of a faded part goes to the ALPHA list, a clip subset stays in the CLIP list, an alpha subset stays; all three draw as `SetSurface @ 0059c4d0`'s has_alpha branch says (SRCALPHA / INVSRCALPHA, alpha test off, depth write off; a surface that already blends keeps its factors). `@ac/world-geom` `classifySurface(mask, { ..., materialHasAlpha })` is that rule. In code: `World.visitPart` skips a `PART_UNDRAWN` part (`markHidden`, not counted in `partsDrawn`) and passes `faded` to `ListFill.setPart`, which records an opaque batch row as `SURFACE_ALPHA` (so the planner puts it in the alpha list) and leaves clip and alpha rows as they were; `ListFill.emit` maps every row of a faded part through `fadedPipeline` after the cell mapping (a clip row keeps its place in the clip segment but draws as `PIPE_MESH_ALPHA` / `PIPE_CELL_ALPHA`). A faded part has no IMMEDIATE entry, so `pushEntry` never sees one.
- **Allocation (measurement, open).** `tests/verify-acgl2-part-fade-alloc.ts` is a measurement with a loose bound, not a hard zero. On a sim PC (node 22, vitest, 20000 calls in 5000-call windows) an empty loop reads about 10000 bytes, `cull` alone about 10000, `setPartTranslucency` alone about 10000, `setPartLuminosity` 6500 to 11000 and all three together about 6300 once warm; alone with a 6000-call warm-up the same loop read about 330000 (16.5 bytes a call, a boxed double; mechanism unconfirmed). The cross-area investigation of that cost will set the bound.
- **Mesh and cell programs:** alpha = texel alpha x (1 - surface translucency) x (1 - part translucency); emissive = `surface luminosity > 0 ? surface : part` (`RenderMeshSubset @ 0059ca10` overwrites the material's emissive with the surface's for that subset), summed into the vertex light before the clamp. This CHANGES the cell program's earlier rule (a part luminosity >= 0 replaced the surface's), which was not retail.
- **Open (retail, not a regression here):** the surface's own `Translucency` factor. A disassembly of `SetSurface @ 0059c4d0` (11.4186, at 0059c792-0059c7a6) shows `curr_alpha = (1.0 - surface.translucency) * 255` stored to the global at 00820d94, and `globalrefs` finds no reader besides `SetSurface` itself (it is the function's return value; `RenderMeshSubset @ 0059ca10`, the mesh path, discards it). So no alpha reaches a TEXTURED mesh draw from the surface's translucency in the code read; only the blend state follows the surface's Translucent type bit. acgl2 and three both multiply `(1 - surface translucency)` into the alpha anyway, and this change keeps that and multiplies the part factor on top (what three does). If the factor is not retail, the fix is one term in `mesh` / `cell` fragment (`(1.0 - s1.x)`) and the surface record; an in-game look at a translucent-surface object (a spectral weapon) settles it.
- Not modelled: translucency of parts drawn with the `land` / `punch` programs, particles, the 11.6096 end-of-retail exe (the 11.4186 PDB build was read).

## Appearance (M3, A3.1)

`acgl2.appearance` (an `AppearanceLib`; set by `attachDats` when the world has a dynamic band; `new AppearanceLib(world.dyn, lib)` otherwise) turns an ObjDesc into the surfaces a dynamic object draws. A3.2 (the object build) creates the objects; this takes the handle and the ObjDesc as the three.js path converts it (`buildAppearanceOverrides` in the renderer package: `perPartTextureOverrides` and `paletteColors`; the part changes decide which GfxObjs the object has, so they are the build's).

- **API.** `appearance.set(h, { perPartTextureOverrides?, paletteColors? })` (null or empty = the model's own surfaces; false for a dead handle) resolves, acquires and sets the object's remap at once. `queue(h, input)` + `pump(maxObjects)` spread a crowd's decodes over frames (an object not yet resolved draws the model's surfaces; `isPending(h)`). `release(h)` forgets one; `DynamicParts.removeObject` does it itself through `onRemoved`, so no removal path can leak. `retryRefused()` (also run by `pump`) retries objects the texture arrays had no room for once a layer was freed. `resolvedOf(h)` lists what changed per (part, surface slot); `stats`. The arrays passed in must not be mutated afterwards.
- **What resolves.** For each part (its position in `ObjectRec.parts`, its Setup part index for the texture changes) and each surface slot its chain draws with (`ModelLib.chainSlots`: every degrade level, a (surface, wrap) pair having one slot library-wide), world-geom `surfaceTextureSource` names the texture and palette (the choice three's `MaterialFactory` makes; a part's texture change applies to its own part, the composite palette to every part). The image id is `t:<texture>:<palette>:<clip>:<clamp>` with the palette the composite's content hash (`hashPaletteColors`, once per ObjDesc; the same function three's `TextureManager` keys by) or the palette file id (0 = none), the existing key of an unchanged surface. A change that resolves to the surface's own image makes no pair; an untextured surface makes none; an undecodable texture falls to the surface's solid colour, as the model's own surfaces do.
- **Sharing.** `ModelLib.overrideFor(fromSlot, ...)` returns an `OverrideBinding` (its own surface-record row, whose bucket and layer come from the image's texture-array layer) shared by every object that asks for the same (surface, wrap, image) and refcounted. At zero refs it waits in the grace list (`ModelLib.overrideGraceLimit`, default `OVERRIDE_GRACE_LIMIT` 64, oldest evicted first), where a creature that comes back decodes nothing and takes the same slot; past the bound the layer and slot are released. A change of ObjDesc takes the new references BEFORE it gives the old back. A texture array that refuses a layer first flushes the grace list, then retries; still full, the pair is left out (the part keeps the model's surface, never a missing layer), counted in `stats.refused`, and retried after a layer is freed.
- **Per part.** One pair per (part, surface slot), because three.js applies a texture change to its own part only, so two parts of one object can show the same surface differently. Measured once on every creature the dat test uses, 10 or more from the packet corpus (a throwaway count in a sim run): no object had such a clash, so a per-object remap would have done for that data; the per-part form costs a scan of one part's few pairs per batch and is the exact semantics. `tests/verify-acgl2-appearance.ts` pins the clash with a hand-built object. A palette applies to palette-indexed textures; a part whose texture is not indexed still gets its own binding under a palette (three's `TextureManager` keys the same way): the cost is one extra layer per such texture per distinct palette.
- **Not in the frame path.** `set`, `queue`, `pump` and `release` are object events (the decode happens there, `TextureDecoder` being synchronous); the cull only reads the `SurfaceRemap` (`findAt`, no allocation: `tests/verify-acgl2-appearance.ts`).
- **Pins.** `tests/verify-acgl2-appearance.ts` (no dats: the draw records, per-part pairs, sharing, grace and its bound, 1000-cycle churn, ObjDesc change, queue, full arrays, no allocation) and `tests/verify-acgl2-appearance-dat.ts` (real CreateObject / ObjDesc from the packet corpus against the real `MaterialFactory`'s requests and `overrideCacheKey`).

## Server objects (M3, A3.2)

What the host's per-frame feed (A3.3) calls. `acgl2.serverObjects` (a `ServerObjects`; null until `attachDats`, and null when `dynamicParts` is 0) sits over `world.dyn`; `world.dyn` stays the pose and draw layer and is still reachable for `setRemap`, `drawnLastFrameOf`, `stats`.

- **Create.** `h = serverObjects.create({ setupId, objScale?, placement?, desc? })`. The parts are world-geom `resolveSetupParts(setup, placement, { partChanges })`: the ObjDesc's `animPartChanges` are the replacement GfxObj per Setup part index (a change equal to the Setup's own GfxObj, or to a part index the Setup lacks, is ignored), `placement` is the host's placement key (`serverObjectPlacement` in the renderer; Resting when omitted; a missing key falls back to Default). The record is made by `ModelLib.objectForParts` once per distinct (Setup, placement, effective changes) and shared, refcounted and evicted like every other; no change at Resting is the shared `objectFor(id, false)` record. A part with no geometry has no row (`ObjectRec.parts` omits it) but stays in `resolvedOf(h)`. -1 = unknown Setup, no drawable part, or no contiguous run in the band (`world.dyn.stats.refused`).
- **ObjScale is the layer's, not the host's.** `setPose(h, entry, frames?, cells?, nCells?)` takes `entry` WITHOUT the ObjScale (rotation and translation, Y-up, block origin included) and multiplies the scale in (`entry x diag(s, s, s)`, what three's `group.scale` does). A scale that is not finite and > 0 is 1. Everything else is `world.dyn.setObjectPose`. `cells` is copied (one scratch array may serve every object); `frames` is kept by reference for the holder's items, so it must be a per-object array that stays unchanged until that object's next `setPose`.
- **Held items.** `attach(holder, item, location, placement?)`: `location` is the ParentLocation (a key of the holder Setup's `holdingLocations`; the part it names may have no geometry), `placement` the item's own placement frame (the ParentEvent's; omitted keeps the placement it was created with). The item is its own band object: its record, its `SurfaceRemap` and its drawn bit are its own. From then on it is posed only through its holder (`setPose(item)` returns false) at `heldItemMatrixInto(holder part world x holding frame x item ObjScale)` with the chain `holder ObjScale x part scale` divided out (retail does not scale a child by its holder), in the holder's cells. It is posed at once when the holder already has a pose, else it stays unfiled until the first one. Every `setPose` of the holder recomposes its items; a pose that changes no matrix writes nothing (the band's compare). An attached item cannot hold items (retail parents to the creature, three.js does the same), and an item has one holder: attaching it again moves it.
- **Hide / detach / remove.** `hide(holder)` unfiles it and its items until its next pose; an attached item is hidden by detaching it (`detach(item)`: unfiled until `setPose(item)`). `remove(holder)` removes its items too: they are the holder's COPY of the item (the host's world object stays the host's), as the three.js path destroys the copies with the holder. Removing an item detaches it first.
- **Appearance seam (A3.1).** Only AnimPartChanges are applied. `descOf(h)` returns the ObjDesc whole, and `onObjDesc(h, desc, rec)` is called after each create that carries one: build the `SurfaceRemap` there and `world.dyn.setRemap(h, remap)`. Nothing in this layer reads a texture or a palette.
- **Not modelled.** An ObjDescEvent that changes the part set (remove and create again; the held items go with the holder, so re-attach), animated parts of a held item, an item held by an item, `DynamicParts` for a bare GfxObj with holding locations. `world.dyn.partWorldInto(h, k, out)` is the f64 world matrix of a part as last posed.
- **Checks.** `tests/verify-acgl2-server-objects.ts` (hand-built Setups against three's `matrixWorld`: part set, ObjScale, placement, every holding location x holder transform x scales x item placement x rest/animated, follow-the-holder, lifecycle, zero allocation with a positive control) and `tests/verify-acgl2-server-objects-dat.ts` (the 65 CreateObjects recorded in `tests/fixtures/ac-session-001.bin` on the real dats, the recorded wielded spear on its holder, every holding location of the recorded holders; needs the dats).

### Is it filed? (A3.3)

`serverObjects.isFiled(h)` is true when a pose put at least one part of the live object into the grid or a cell. `setPose` answers true for any live handle (it does not say whether anything was filed), so a host that hides its own drawable only for what acgl2 draws asks this after the pose: an object whose parts are not loaded (a block acgl2 refused, a cell it does not hold) stays the host's.

## Server-object feed, host side (M3, A3.3)

`packages/renderer/src/dreamweave/acgl2/objectFeed.ts` (`Acgl2ObjectFeed`) is the host half of the layer above. Requested with `dynamicParts: ACGL2_DYNAMIC_PARTS` (= `RECOMMENDED_DYNAMIC_PARTS`) on the factory; behind `?acgl2=1`.

- **Source.** Every frame, inside the world draw and after the cell feed, the feed visits `ServerObjectManager.getAllObjects()` and diffs it against its own books (generation stamps; per-frame allocation is not proven zero, see Checks). It does not hook CreateObject: an object is created in acgl2 the first frame three has a mesh for it, rebuilt when its mesh, Setup, placement or appearance changes (a later ObjScale is sent with `setScale`, no rebuild: the layer multiplies its own scale into the pose and into its held items' chain), and removed the frame it leaves the map (despawn, out of range).
- **Pose.** `setPose(h, entry, frames, cells, n)` with the root's position and rotation (no scale: the layer multiplies ObjScale in), the animation player's own part frames (`ServerObjectManager.partFramesOf`, the arrays are the player's cache, valid until its next step), and, for an object in an env cell, the full cell id three stamps on the root (`userData.objCellId`) when acgl2 holds that cell; otherwise nothing, which files it in the outdoor grid.
- **Held items.** The feed finds the `wielded_<ParentLocation>` copies three builds under a holder's part and attaches the item to the holder with the item's own scale and the copy's placement. A holder is drawn by acgl2 only when EVERY copy on it is attached (hiding a part hides the copy under it); a copy that carries a light keeps the holder on three.
- **What three stops drawing.** Only the `part_N` children of an object acgl2 posed and filed (`isFiled`), hidden for three's main pass and restored after it (`feed.drawables`). The roots are never hidden: three's matrix walk stops at a hidden top-level child and would leave the subtree stale (picking, attachments), and a hidden owner kills its object lights (`ObjectLightCarrier.sync`).
- **What stays on three.** A recoloured object whose dress the appearance layer refused or only partly bound (or all of them with `?acgl2recolour=0`), per-part state three honours, a translucent or fading one, the selected one (a highlight copy), a root three itself hides (cell not drawn, offscreen, out of the world), an object whose cell acgl2 does not hold, one acgl2 refused or could not file, and the kinds opted out.
- **Appearance (A3.1, #476).** `create` still passes the host's ServerObject as `desc`; after each create the feed dresses a recoloured object (sub-palettes or texture changes) with `acgl2.appearance.set(h, { perPartTextureOverrides, paletteColors })`, converted by `ServerObjectManager.appearanceOf` (the same `buildAppearanceOverrides` three's mesh build uses; once per create, never per frame; the part changes are `create`'s). A refusal, a throw, or a partial dress (`set` answers true while `complete(h)` is false: some surfaces were refused for want of texture room) removes the object again and leaves it on three (retried on the backoff). At most `DRESSES_PER_FRAME` (3) recoloured objects or held copies are dressed per frame (each decodes its palette-indexed textures on first sight); the rest stay on three and are dressed on the following frames, so a crowd arriving together is spread over frames. `appearanceOf` follows `buildAppearanceOverrides` (retail `Palette::Modify` refuses a sub-palette range past the palette's end); three's world-object build applies the in-bounds part: the one documented difference, pinned by `tests/verify-acgl2-appearance-of.ts`. A held item is dressed the same way when its copy is attached, and its copy is redone when the item's recolouring changes (an ObjDescEvent). `?acgl2recolour=0` (or `knobs.objects.recolour = false`) is the kill switch: recoloured objects then stay on three. Without an appearance layer they stay on three too. An appearance change on a LIVE world object rebuilds it (`changed()`), so the new look is dressed on the rebuild.
- **PhysicsState (A3.4, #482).** `create` gets the object's (and each held copy's) real PhysicsState as an int32 `physicsState`, because an omitted one means no lights; a change after create calls `setPhysicsState(h, state)` once (cached per object and per copy; only a LightingOn edge changes the lights). Pinned by `tests/verify-acgl2-object-feed.ts` (forwarded at create, one call per change, none when unchanged).
- **frames are by reference.** `setPose` holds the `frames` array; the feed passes each object's own AnimationPlayer array (`partFramesOf`, one per object, never a shared scratch). With pose blend on that array is the player's `out`, REWRITTEN IN PLACE by the player's next step or by three's own `getPartTransforms` between two poses (and without an animation, or with `?noPoseBlend`, each call returns a fresh array). So the layer may only read `frames` inside `setPose` and `attach`, and must not derive and keep anything from it between poses.
- **Fallback.** Per object: a refusal or a throw leaves that object on three and is asked again after 30 frames, doubling to 960. A throw outside the per-object guard (the feed itself) releases every object and leaves three drawing all of them for that frame.
- **Switches.** `?acgl2objects=0` (feed off), `?acgl2skip=player,creature,item,held`, `?acgl2recolour=0` (kill switch: recoloured objects stay on three; default on); the same on `__ac.acgl2.knobs.objects` live.
- **Not modelled.** The player's own character is not fed (its model is the host's own), per-part translucency, per-part state (an object with a part that is hidden, undrawn or carries script-set luminosity / diffusion stays on three whole), shadows (three's shadow pass still sees the objects), other objects' dynamic lights, an object straddling a portal (filed in the one cell its root is in).
- **Checks.** `tests/verify-acgl2-object-feed.ts` (a recording fake of the layer, the 65 recorded CreateObjects, the install's hide / restore, held-copy re-evaluation, per-part state, a scale ramp, a steady state of 1000 frames). `tests/verify-acgl2-object-feed-alloc.ts` measures the allocation in isolation (80 objects, a precomputed driver, young-generation growth, repeated 4x and the worst taken; positive control): 0.07 to 0.09 B per object per frame outdoors or animated, and 0.04 B with 8 holders carrying a copy each (nothing). Objects inside an env cell read 0.04 B once the test stamps every mesh's `objCellId` the way the host does (`ServerObjectManager.updateInteriorVisibility` stamps every mesh every frame): an earlier 16 B per indoor object was the test's own fixture, where a load site that had seen meshes without the key and then a double-valued field boxed its result. Nothing in the feed or the host allocates per indoor object (a browser run could still differ: Chrome's pointer compression makes an int32 beyond 2^30 a heap number; not measured). A guid above 2^31 handed to `Map.get` every frame did cost a held copy 16 B, and WAS removed: a guid above 2^31 passed to `Map.get` every frame cost 16 B per copy, and keeping it as a tagged number on the copy's record took it to 0.04 B. The test pins a ceiling of 8 B per object per frame for all four variants, not zero. The cell lookup is cached per object, `objectLightsOf` returns a shared empty array and the drawn list is written by index, `tools/acgl2-live-objects.ts` (the live arms: off, no feed, feed, feed with the appearance kill switch).

## Particles (A4.4)

`acgl2.particles` (null until `attachDats`): `start(emitterInfoId | info, parent, partIndex, offset, { rng, inLandCell })` returns an emitter handle (0 = refused),
`stop(h)` (the StopParticle hook: the live particles play out), `destroy(h)` (the owner went away), `update(dt)` once per frame after the parents were posed, and
`beginFrame` (called by `Acgl2.beginFrame`) lays the live particles out as instances for the camera. `drawOpaque` ends with the opaque and clip batches of the
particle meshes, `drawAlpha` with the alpha-family batches. `parent` is a dynamic-object handle (`partIndex` = the object's part ROW, -1 = row 0), `{ staticPart }`
(a World part row) or `{ matrix }` (a column-major world matrix the host keeps current). `offset` is the hook offset in AC axes in the parent's frame.
**The A3.3 seam**: the host feed calls `start` when a CreateParticleEmitter / PlayScript hook fires, `stop` / `destroy` for StopParticle / DestroyParticle, nothing else.

Parents. A dynamic handle's emitter is killed only when the handle dies (`isLive` false, so a reused slot, which has a new handle, never revives it). While the object is
alive but has no pose (not posed yet, hidden this frame, or its last pose was rejected) the emitter HOLDS: its clock does not run, nothing is drawn or emitted,
`stats.waiting` counts it, and it resumes when a pose returns. `start` on a not yet posed object is allowed (A3.3 fires hooks at creation): the initial burst
(`InitEnd`) then runs at the first posed `update`. A hidden owner freezes its emitters rather than ending them (a waiting emitter is never removed, even a stopped one, until the handle dies). A `{ staticPart }` parent (a row at or above `World.dynCap`; a dynamic-band row is refused, the band frees rows without a generation) captures `World.partGen[row]` (bumped each time a part row is freed, rows being reused by the
next `addPart`) and stops when the row is freed or reused. `start` needs `opts.inLandCell` for a handle or a matrix parent (no cell of its own; it throws without) and
derives it from the part's `PART_CELL` flag for a static part; false takes the 3-D viewer distance, true the land cell's 2-D one beyond 50 m (`UpdateObjCell`).

Simulation: `ParticleEmitterSim` (`packages/world-geom/src/particleKinematics.ts`, C4.2), unchanged. `tests/verify-acgl2-particles-golden.ts` drives the acgl2
`ParticleEmitter` through the same scenarios as the three.js `ParticleSystem` and must reproduce the digests recorded from the ORIGINAL three.js code
(`tests/_harness/worldGeomParticleGoldenValues.ts`): hand-built emitters of every particle type always, sampled real portal.dat emitters with the dat.

Draw: every particle is an instance of the emitter's HW GfxObj (`hw_gfxobj_id`; its degrade chain picks the level per particle, a billboard level re-orients it,
an INVALID level draws nothing). One instance is 36 B: camera-relative position (f64 difference of the sim's f32 world position), scale, orientation xyzw, opacity. The
`particle` program is the `mesh` program with those per-instance inputs; it reads the surface's translucency, the particle's own fade multiplies it. One staging
buffer (`DEFAULT_INSTANCE_CAPACITY` = 16384 instances) is uploaded once a frame; past it the particles are dropped and counted (`stats.dropped`).

Retail facts the module follows (decomp build 11.4186; `ClassName::Method @ address`):
- The cap is the emitter's own `max_particles`: `ParticleEmitter::SetInfo @ 0051ce90` allocates that many particle parts; `EmitParticle @ 0051d010` finds a free one.
  Retail has no global emitter or particle cap. No HW GfxObj means no emitter (`SetInfo`), so `start` returns 0.
- A particle is an ordinary `CPhysicsPart` of a private particle object (`makeParticleObject @ 00512640`, `CPartArray::CreateParticle @ 005194f0`,
  `CSetup::makeParticleSetup @ 005201f0`) drawn through the part path (`CPhysicsPart::Draw @ 0050d7a0`, `RenderMeshSubset @ 0059ca10`); translucent, additive and
  clip-map surfaces go to the delayed alpha list (`s_AlphaDelayMask`) sorted by part viewer distance. The alpha batches here are sorted far to near by emitter
  distance (and by particle distance inside an emitter when the batch's blend is order dependent; additive blends commute and skip the sort), then merged into the
  world's alpha list by that distance (difference 6).
- A fading particle (`start_trans`, `final_trans` or `trans_rand` nonzero) draws opaque and clip surfaces as SRCALPHA/INVSRCALPHA with the test and the depth write
  off (`SetSurface` state of a faded part): the particle program maps those batches to `PIPE_MESH_ALPHA`.
- `CPhysicsObj::ShouldDrawParticles @ 0050fe60`: an emitter whose object is farther than the emitter's degrade distance (`GfxObjDegradeInfo::get_max_degrade_distance @ 0051e2d0`,
  100 m with no chain) takes `ParticleEmitter::UpdateParticles @ 0051d180`'s degraded-out branch: persistent emitters freeze, bounded ones keep ageing and count
  emissions (`RecordParticleEmission @ 0051c870`) without creating them. `update` does the same with the distance of the last `beginFrame`'s camera (the land cell's
  2-D distance beyond 50 m, `UpdateObjCell`).
- Update pacing, `CPhysicsObj::update_object @ 00515d10`: a total under 0.0002 s is dropped (not carried: `update_time` catches up to `cur_time`), one over 2 s is dropped, a longer gap runs in `MAX_QUANTUM` (0.2 s)
  chunks, a final remainder of `MIN_QUANTUM` (1/30 s) or less carries. `update(dt)` applies this once for all emitters (retail applies it per object).

Allocation (`tests/verify-acgl2-particles-alloc.ts`) is a MEASUREMENT, not a pin of zero. Stage probes found `Math.hypot` boxing (25 MB over 6000 frames, removed:
`Math.sqrt`) and a computed-double argument boxed in `shouldDraw` (now inline); what remains is about 70 B per frame (0.1 to 0.4 MB over 6000 frames) that moves
between the `update` stage and the `beginFrame` stage depending on what V8 inlined in that run, so no stable per-stage bound exists. The test measures the whole
frame (parent move, `update`, `beginFrame`, both draws), prints the figure and bounds it at 2 MB, a guard for the hypot class of regression only. The allocation
harness belongs to a separate acgl2 allocation investigation (branch `acgl2-alloc`); the residual is its follow-up.

Differences from retail that remain (each is a place the shared simulation, pinned by the three.js goldens, or this draw differs):
1. `GetRandomOffset @ 005174a0` draws z, y, x; the simulation draws x, y, z. Same distribution, different stream order.
2. Retail lifespans are `max(0, ...)` (`GetRandomLifespan @ 00517210`); the simulation clamps at 0.01 s, so a zero-lifespan particle lives a frame longer.
3. Retail kills with `lifespan <= lifetime` and stops on `total_particles != 0`; the simulation tests `> 0` for the count.
4. Retail integrates in x87/float32; the simulation in doubles and writes f32 outputs (about 4 mm at the world edge, the same as three.js).
5. The in-view half of `ShouldDrawParticles` (the object's cell being in view) is not modelled: an emitter behind the camera still simulates and is laid out.
6. Alpha order is an approximation. Retail files every translucent part, a particle's included, in one alpha list (`AddMeshToAlphaList @ 0059c230`, flushed in insertion
   order by `FlushAlphaList @ 0059d2e0`; nothing sorts at the flush), so the order is cell-major (cells far to near, CYpt-descending inside a cell). Here the world's
   alpha list keeps its planner order and each particle alpha record (far to near) is merged into it by CYpt: the record's key is its emitter's CYpt (what
   `UpdateViewerDistance` computes: the 3-D distance, or for a land-cell emitter beyond 50 m its land cell's 2-D distance, the same quantity `World.alphaKey` holds per
   world record, written by `ListFill`), and it goes at the split of the world list with the fewest inversions (`particleSplit`: records before it that are nearer plus
   records after it that are farther; ties draw the world record first), never before the previous particle record's split. `ParticleSplitter` answers a key above or below every remaining world key without a scan (suffix extrema built once per frame), so the degenerate frames are
   O(n + R); a key inside the range scans the rest of the list. The planner's order is not monotone in CYpt,
   so a particle can land a cell off from where retail files it, but one outlier record cannot drag it in front of farther ones. Particle records at one split draw in
   one call. Exact retail order would need one virtual part per (emitter, mesh run) filed through `ListFill` (a larger change). Indoor view with a landscape backdrop
   (`cellFrameMode` 1): `PView::DrawCells @ 005a4840` runs `LScape::draw`, `FlushAlphaList(0.0)`, then the depth `Clear(4)`, then the env cells, so a land-cell emitter's
   opaque, clip AND alpha records draw before the clear and an env-cell emitter's after the cells (alpha records of the latter in `drawAlpha`'s merge); the world's own
   landscape alpha entries still sit in the single alpha list after the clear, which retail does not do. Consequence in that mode: a land-cell emitter's alpha
   particles always draw UNDER the landscape's own translucent entries (water, glass roofs), whatever their distances, and the distance merge does not apply to them
   (retail flushes the landscape's alpha list in list order, particles inside it, before the clear). Fixing it means splitting `alphaList` at the landscape's last
   flush (`FLUSH_LANDSCAPE_END`), a world-side change left to the follow-up. Particles are lit by the sun and ambient only: the env-cell
   light pool (A3.4) is not applied, and emitters of the sky pass are not covered.
7. Faces are culled by the mesh's sidedness (`cullBack`), where three.js draws every particle double sided.

## Sky (A4.5)

`SkyPass` (`src/sky/SkyPass.ts`) draws the retail sky objects through the model library and a `sky` program (`src/shaders/sky.ts`). The per-object state (what draws,
Emissive, Diffuse, translucency, rotation, position, texture scroll) is `SkyObjectsFrame` in `@ac/world-geom` (`skyFrame.ts`, on the carved `skyState.ts` primitives),
not a second copy of the rules. `FrameInput.sky` carries the clock and switches; `Acgl2.drawSky(target, pass)` draws.

Retail (decomp 11.4186; cite by name and address, the decomp is private):
- `LScape::draw @ 00506330` runs `GameSky::Draw(sky, 0)` before the landscape walk and `GameSky::Draw(sky, 1)` after it when weather is enabled; `PView::DrawCells @ 005a4840`
  flushes the alpha list after `LScape::draw`.
- `GameSky::Draw @ 00506ff0`: pass 0 always, pass 1 only while `SmartBox::is_player_outside`; both set `SetFFFogEnable(LScape::m_override_enabled)` (fog is OFF unless a server
  environs override is active), `SetDepthBufferMode(DEPTHTEST_ALWAYS, false)` (no depth test, no depth write) and the sky-draw flag. Pass 0 skips after-sky (props & 1) objects, weather
  objects (props & 4) while weather is off, and fog-hidden objects while the override is on.
- `GameSky::MakeObject @ 00506ee0` (props & 1 goes to the after-sky cell), `GameSky::UpdatePosition @ 00506dd0` (non-weather objects at the viewer landblock's origin, weather objects
  at the viewer), `SkyDesc::GetSky @ 00501ec0`, `GameSky::UseTime @ 005075b0`, `CPhysics::UpdateTexVelocity @ 00509820` (the scroll).
- `D3DPolyRender::RenderMeshSubset @ 0059ca10`: the sky-draw flag lights every sky surface (`SetFFLighting(true)`); `D3DPolyRender::DrawMesh @ 0059d4a0`: a sky surface is never delayed into the alpha
  list, so the pass draws every surface at once in object order.

Host contract: call `drawSky(t, 0)` after `beginFrame` and before `drawOpaque`; `drawSky(t, 1)` after the host's own opaque draws and before `drawAlpha`. The host hides the sky objects'
three.js pivots from its pre-pass (the clear, the gradient and the script anchors stay with three) and sets `FrameInput.sky` only while acgl2 draws the sky.

Differences, on purpose: (1) pass 1 sits after the host's three.js main pass, retail draws it before the immediate objects; (2) `follow` (the DreamWeave placement, a non-weather object
under the viewer) is supported; the cloud-layer texture parallax and the moon-halo edge fade of the DreamWeave edition are NOT, so the host draws the sky here only while the Enhanced sky layers
(`sky`, `clouds`, `skydetail`) are all off; (3) the Emissive follows three's rule (the last `SetLuminosity`, else the surface's), retail's `RenderMeshSubset` lets a surface luminosity above 0 win
(documented in `skyState.ts`); (4) Setup-type sky objects (script carriers: rain, snow emitters) are not drawn here, three's particle system keeps them (routing them to the A4.4 particles
is open).

## Object lights (A3.4)

Retail facts (decomp build 11.4186, cited `Name @ addr`):

- **Only the cells' draws use pool lights.** `RenderDeviceD3D::DrawMeshInternal @ 0059f360` calls `Render::minimize_object_lighting @ 0054d480` only while `Render::useSunlight` is 0. `PView::DrawCells @ 005a4840` sets `useSunlightSet(1)` for the landscape (and `SmartBox::RenderNormalMode @ 00453aa0` for a landscape-only frame), where the sun is the ONLY active light (`Render::useSunlightSet @ 0054d450` -> `add_active_light(-1, 0)`), then `useSunlightSet(0)` for the cells and the objects standing in them. So a creature outdoors is sun + ambient (`LScape::calc_object_light @ 00455730` is the ambient scale `|sunlight| * 0.2 + ambient_level`, not a light choice) and an object in a cell is lit by the pool; object lights never light the landscape or a land-cell object.
- **The choice is per PART**, from `RenderDeviceD3D::DrawMesh @ 005a0860` -> `Render::viewconeCheck @ 0054c250`, which sets `local_object_center` / `local_object_radius` to the part's `CGfxObj::drawing_sphere` (the root sphere of the drawing BSP, `CGfxObj::Serialize @ 00534970`) times `object_scale`, moved through the part's frame. Stabs, creatures and held items all go through it.
- **The rule** (`minimize_object_lighting @ 0054d480`): up to 8 lights (`curLightUsage[8]`). The dynamic list first (`sorted_dynamic_lights`), each taken while fewer than 8 are chosen and `Render::remove_object_light @ 0054c1b0` keeps it: `d^2 - (falloff + r)^2 < 0.0002` (the DAT falloff, not 1.5 x falloff; a non-point light always passes). Then the static list by the same test while fewer than 8 are chosen in all.
- **The cell's own geometry** takes every dynamic light with no test (`minimize_envcell_lighting @ 0054c170`) and the static ones through its baked colours.
- **The lists.** `CObjCell::add_static_to_global_lights @ 0052b350` / `add_dynamic_to_global_lights @ 0052b390` feed them from the visible env cells; `Render::insert_light @ 0054d1b0` ranks a light by the distance from the player to its OWNER's frame, nearest first, and keeps `max_static_lights` / `max_dynamic_lights` (`degradeLevelDerived`: 40 / 7 at deg_mul 0). The viewer light is dynamic (`SmartBox::set_viewer @ 00452c40`). A LIGHTOBJ is static when its owner's PhysicsState has Static.

How acgl2 does it:

- **Lights on objects.** `ServerObjects.create({ ..., physicsState })` follows retail's order (`ACCObjectMaint::CreateObject @ 00558870`): the object's lights are built first under the constructor's state (`CPartArray::SetSetupID @ 00519330` -> `InitLights @ 00518c00`; LightingOn set, Static clear: dynamic), then the server's state goes through `CPhysicsObj::set_state @ 00514dd0`, where only a LightingOn (0x800) EDGE acts (cleared: `DestroyLights`; set: `InitLights` again, which reads Static then). So a lamp whose creation state has LightingOn and Static keeps DYNAMIC lights; static lights (joining the pool and baked into the cells' colours) come from a later off-then-on edge with Static set. **Omitted state = 0: no light** (the host passes the server's PhysicsState; a forgotten one gives no phantom lamp). `setPhysicsState(h, state)` is `set_state`. Each frame `Acgl2` collects the lights of every POSED object whose env cell is in the pool cells (`ServerObjects.collectLights`); the offset is the LightInfo's, turned by the object's rotation and NOT scaled by ObjScale, ranked from the object origin. `hide` and `remove` take them out; an object with no env cell lights nothing (as retail's lists come from env cells).
- **Lights on objects, the choice.** `pickObjectLights` (pure, `world/ObjectLights.ts`) is the rule above; `World.cullCells` calls it through `ObjectLightPicker` for every non-mesh part of a drawn cell with the part's world drawing sphere (`World.lcx/lcy/lcz/lrad`, set where `cx/rad` are set, from `MeshEntry.lx/ly/lz/lradius`, which `ModelLib` takes from the GfxObj's drawing BSP root and falls back to the bounding sphere for a mesh without one). Parts that pick the same lights share one set (content hash); a full set table falls back to the cell's set (`objectLightStats.noRoom`). The cell mesh's set is the dynamic lights (8 at most).
- **Outdoors** nothing changes: the landscape programs read no light set, so a creature in the grid is sun only, as retail.
- **Cost.** Per part: up to 8 + (dynamic <= 10 + pooled <= 60) distance tests and one hash lookup, no allocation (`tests/verify-acgl2-object-lights-alloc-dat.ts` measures both with a positive control; figures in the PR).
- **Differences from retail**, each known: the static pool is ranked by each light's own position (retail: the owner's frame); a part's sphere is that of its level-0 GfxObj (retail: the drawn degrade level's); the radius takes the part's largest axis scale; directional and spot lights are not implemented (they would always pass retail's test); a set holds 8 lights, so the dynamic cap of 10 at deg_mul +1 is cut to the hardware's 8 as retail's slots are. A creature standing in a doorway: retail lists its parts in the land cell's shadow list too, so when that land cell is in the outside view the landscape pass draws it first, sun only (`PView::DrawCells @ 005a4840` under `useSunlightSet(1)`), and the env-cell pass skips it as already drawn (`DrawMeshInternal @ 0059f360`); acgl2 files a dynamic object in its env cells' lists (cells given) or in the 24 m grid (none), never both, so that creature takes the lamp where retail draws it sun-only. Retail also exempts the player's own parts from the drawn-once guard (`IsPartOfPlayerObj`), so the player is drawn in both passes; acgl2 draws it once.
- **Allocation, measured.** The object-light path adds nothing per frame (a Holtburg scene with 21 creatures, a torch-bearer, the viewer light and 14 pooled lights measures the same as the bare scene). That scene with real dat cell ids does allocate about 16 B a frame in `beginFrame` on its own (`setCellFrame` measures 0, an idle step 0; identical with no objects and no lights, outdoors and in the inn; the existing cell-frame test, with small fake ids, does not see it). Not found: the Map keys are already int32 (`CellLightStore`, `CellBakeCache`), and a reviewer's probe puts Map get/forEach with large number keys at 0 B, so a non-Smi from `x >>> 0` stored or compared in the frame path (for example `World.drawnCellAt`) is the better suspect. Hypothesis, not verified.
- **Pins.** `tests/verify-acgl2-object-lights.ts` (dat-free: the reach bound, cap, order, skip rules, the lights of a server object), `tests/verify-acgl2-object-lights-dat.ts` (the golden over the Holtburg buildings and outdoors, `tests/fixtures/acgl2-object-lights-golden.json`, from the reference `tests/_harness/acgl2ObjectLightRef.ts`), `tests/verify-acgl2-object-lights-alloc-dat.ts`.

## Graphics options (A4.9): every retail option row and where it lands

The retail options panel (`gmConfigUI::InitOptions @ 0049e400`) writes `Render::m_RenderPrefs`, and `Render::UpdateFromPreferences @ 0054d850` applies a change the
moment it happens (no restart); dreamweave-web keeps the same rows in `GameUI.optionsSettings` (`ui/OptionsStrings.ts` lists them, `dreamweave/gfx/qualityTiers.ts`
writes them for the Classic / Low / Medium / High tiers, so a tier reaches acgl2 only through the rows below). The host answers each row live every frame
(`dreamweave/acgl2/frameInput.ts` + `optionSources.ts`, read from the same objects three.js consumes), so an option change shows on the next frame with no
reload and no per-frame allocation: `tests/verify-acgl2-options-alloc.ts` pins both the host builder (flat in a fresh worker, about 0.12 bytes a frame measured) and acgl2's `beginFrame` with every option field flipping each frame (a few KB over 20000 frames). The 32 bytes a frame seen when the same loop ran inside `verify-acgl2-options.ts` came from that file's mix of frame shapes (hypothesis: boxed doubles on a megamorphic read), not from production. `tests/verify-acgl2-options.ts` drives every "consumed" row from the real option class to what `Acgl2` holds.

| Row (options key) | Retail meaning | three.js consumer | acgl2 |
| --- | --- | --- | --- |
| Landscape Draw Distance (`landscapeDrawDistance`, menu 3 5 8 11 15 25) | grid radius R: `SmartBox::set_mid_radius @ 00453180` -> `LScape::SetMidRadius @ 00504c00` (`mid_width = 2R + 1`, R <= 0 refused) | `TerrainManager.setLoadRadius` + `LandblockObjectStreamer.setLoadRadius` (main.ts `applyLandscapeDrawDistance`, which also takes the adaptive step-down) | CONSUMED through the block feed, not a frame field: the terrain observer reports the blocks the radius loads and drops (`loadBlock` / `unloadBlock`), the objects signal the ring. 25 is 2601 blocks, inside `MAX_BLOCKS`. |
| Landscape Texture Detail (`landscapeTextureDetail`) | merged per-cell terrain texture size `base_tex_size >> ImageShift[scale]` (`Render::UpdateFromPreferences`, `ImgTex::fLandTextureScale`) | `TextureSamplerPrefs` crops the terrain textures and repeats them `M / 512` per cell | CONSUMED: `FrameInput.landscapeTexScale` (`landscapeMergedSize() / 512`) -> `Frame.sunDir.w`. |
| Environment Texture Detail (`environmentTextureDetail`) | object, building and env-cell textures are allocated at `size >> scale`, floored at `min_tex_size` (`ImgTex::CreateD3DTexture @ 0053edb0`; `fClipmapTextureScale` / `fRGBATextureScale`); Very High keeps the HiFi dat's level | `TextureSamplerPrefs` re-images every registered environment texture at `shiftFor('environment')` | CONSUMED: `FrameInput.environmentTextureShift` -> `TEXTURE_BASE_LEVEL` of the model / surface arrays (see below). Very High's highres level is NOT read by acgl2: it draws High's. |
| Texture Filtering (`textureFiltering`: Bilinear 0, Trilinear 1, Sharp 2, Anisotropic 3) | `RenderDeviceD3D::SetSamplerFilterMode @ 005a3350`: Bilinear demotes the mip filter to POINT, Anisotropic sets the device's anisotropic filter; Sharp adds a -1.4 mip LOD bias (`RenderDeviceD3D::BeginScene @ 0059fc80`) | min / mag filter + `anisotropy` on every registered texture, the shared `acMipBias` uniform | CONSUMED: `FrameInput.mipFilter` (`'nearest'` for Bilinear, `'none'` for the 1999 era's mip-less sampler), `mipBias` (-1.4 for Sharp, in `Frame.sunColor.w`, added to every colour sample and to the terrain's alpha maps: retail sets it on all 16 sampler stages), `anisotropy`. All texture arrays. The non-Sharp bias is 0 here: retail reads it from a field of `Render::m_pRenderer` (+0x98) whose initial value is not traced [?]. |
| Degrade Distance (`degradeDistance`, 0..100) | `Render::s_rDegradeDistance`: `GfxObjDegradeInfo::get_degrade @ 0051e4b0` treats a part nearer than it as distance 0 (best level) | `DegradeLod.effectiveDegradeDistance` (0 in an era without the shift) | CONSUMED: `FrameInput.degradeDistance` -> `World.pickLevel`. |
| Adaptive Degrade (`adaptiveDegrade`) and its Bias slider (`adaptiveDegradeBias`, -1..1) | `Render::auto_update_deg_mul` on: `get_degrade` uses `deg_mul`, the frame-rate controller's value; off: `s_rUserSuppliedDegradeBias`, the slider | `DegradeLod.bias` | CONSUMED: `FrameInput.degMul` (also the object sort distance and the static light budget). |
| Environment Detail Textures (`buildingDetailTextures` in the options, `detailTexturing` in the frame) | the building and env-cell detail pass: `SmartBox::SetDetailTexturing @ 00451df0` -> `LScape::SetDetailTexturing @ 00506b40` | `DetailTexturing.setEnabled` (one shared uniform) | CONSUMED (A4.6): `FrameInput.detailTexturing` (`DetailTexturing.isEnabled`, ONE flag for both kinds) gates the building and env-cell detail pass: the Frame block's `detailBuilding` / `detailEnvironment` tilings are the region's tilings when it is on and 0 when it is off (see "Detail textures"). |
| Landscape Detail Textures (`landscapeDetailTextures`, AC1999 only, webac#23) | the 1999 client's landscape detail pass | `DetailTexturing.setLandscapeEnabled` | CARRIED ONLY: retail's landscape detail pass is off in the ToD / EoL client (`DetailTexturing.setLandscapeRule` is a 1999-era rule), so acgl2 draws none; `FrameInput.landscapeDetailTextures` is recorded in `Acgl2.options`. |
| Multiple Pass Alpha (`multiPassAlpha`) | `D3DPolyRender::DrawMesh @ 0059d4a0` sends alpha-flagged meshes to the delayed alpha list only when it is on (its default comes from the overall quality presets: `Render::SetOverallGraphicsQuality @ 0054b020` sets it off for the three lower presets and on for the two higher) | none: the row is stored and ignored | PENDING (M4, alpha order): carried as `FrameInput.multiPassAlpha`, recorded in `Acgl2.options`. |
| Distant Terrain Detail (`farTerrainDetail`, a DreamWeave tier row; not retail) | which far-terrain LOD bands the landscape is meshed with (retail / medium / high, `world-geom` `farLod.ts`) | `TerrainRenderer.setFarLodScheme`, through the Classic rule | CONSUMED: `FrameInput.farLodScheme` (`TerrainRenderer.farLodSchemeInForce`) -> `World` re-plans every block's level when it changes; cached meshes are reused. |
| Screen Brightness (`screenBrightness`) | the swap-chain gamma ramp, `RenderDeviceD3D::SetGamma @ 005a0b70`, over the whole back buffer | a CSS `brightness()` filter on the page body (`ScreenGamma.ts`) | NOT APPLICABLE: the filter sits over the canvas, whatever drew into it. |
| Field of View (`fieldOfView`) | `SmartBox::SetDefaultFov` | the camera projection | CONSUMED with no field of its own: `FrameInput.proj` is the camera's projection. |
| Resolution, Full Screen, Sync with Refresh Rate | display mode and present interval (`Device::ChangePresentation`) | the canvas size and the browser | NOT APPLICABLE (the target size is the host's: `DrawTarget`). |
| Quality tiers (Classic / Low / Medium / High) and the Enhanced effects (water, shadows, haze, sky layers, post) | the tiers write the rows above (`TIER_ROWS`); the effects are DreamWeave additions | `dreamweave/gfx` | The tier rows arrive as the rows above. The effects are three's (acgl2 draws no shadows, water or post; see Host contract). |
| Chat / sound / camera / input rows | not world rendering | - | NOT APPLICABLE. |

**Environment Texture Detail is a base mip level, not a re-upload.** Retail shrinks the texture (`size >> scale`) and rebuilds every texture on a change
(`FlushGraphicsResources`). The arrays already hold the whole mip chain averaged in gamma space, as `D3DXFilterTexture` makes it, so showing level `s` as the
top level (`TEXTURE_BASE_LEVEL`, both for minification and for the blur when magnified) is the same picture as the shrunk texture for magnification and for minification down to retail's chain length: one `texParameteri` per
bucket when the row changes, nothing when it holds. Retail builds at most 4 mip levels per texture (`ImgTex::CreateD3DTexture @ 0053edb0`, counted from the shrunk size), so the model and
surface arrays are capped to 4 levels from their top level (`TEXTURE_MAX_LEVEL` = top + 3, `setMaxMipLevels`); a distant surface stops at retail's coarsest level instead of going on to 1 px. The terrain arrays keep the whole chain. The retail floor is kept per bucket (`bucketBaseLevel`: no side below 8 px; a texture with one side
already at the floor is not shifted, where retail would still shrink the other side). A mip BIAS would not do: a bias only moves the level a minified texture
picks, and the shrunk texture also blurs when magnified (the level cannot go below the new top level). The terrain arrays are not shifted (the terrain's detail is Landscape Texture Detail).

**What is not wired, and why.** A block packed without cell layers (only the tools' no-terrain-texture mode: the host always has them) draws its base texture from the model / surface array, so Environment Texture Detail's base level and the 4-level cap reach it; real terrain never does. `degradeLod.disabled` (Map View's `DisableDegrades`) and `forceLevel` are debug / mode switches,
not rows, and are not sent. The Enhanced anisotropy boost is part of `anisotropy` (the host reads `effectiveAnisotropy`).

## Known limitations (M1)

- Alpha and clip order is retail's (A4.1, "Retail list fill" below), not a distance sort.
- The billboard pass runs only on frames that draw the landscape (`landscapeDraws`); a dungeon-view frame (cell mode 2, or the landscape switched off) poses no outdoor billboard part, and the first landscape frame after it poses them for the camera of that frame.
- Dynamic-band parts (A3.0, `DynamicParts`) whose chain has a billboard level are not modelled: they never go through `World.addPart`, so they draw unrotated.
- Billboard degrade modes (2-5) re-orient OUTDOOR parts toward the viewer every frame (see "Billboard parts" below); an env-cell part's billboard level
  still draws unrotated, and a billboard part's list-order key (CYpt) uses its un-rotated sort centre. Setups with a default animation (a few scenery pairs at Holtburg) draw at the Resting
  placement; no interiors / EnvCells, creatures, particles, or day / night. `PIPE_MESH_OPAQUE_LEQUAL` has no producer in the world list
  (the interior pass of M1-6 is its consumer).
- Local dat streaming (dreamweave/localDats) is forced OFF while `?acgl2=1` (`localStreamApplies`, `acgl2Enabled`): with streaming, `getFileData` returns null for a not-yet-read cell/highres file and the file arrives later, but acgl2 treats null as permanently absent (CellLib caches a missing Environment, WorldLoader skips a landblock whose file is missing). Merge checklist: before acgl2 ships to players it must adopt the miss rule (retry on arrival, never cache a null), then this guard goes.
- A texture refused while the arrays are full leaves that surface on the magenta missing layer until the next load retries it.

## Billboard parts

A part whose degrade chain has a billboard level (`degrade_mode` 2 Billboard, 3/4/5 AroundX/Y/Z) is registered at load (`World.addPart`, outdoor parts only) in a
billboard list that keeps its world matrix, its decomposition (position, quaternion, scale) and a flag for "the row holds a re-oriented pose". Each `cull`, before the
cell walk, `orientBillboards` walks THAT list (cost in proportion to billboard parts, not to all parts): a part inside the view picks its level exactly as the walk
will (`pickLevel`), and when the level is a billboard mode its matrix row is rewritten from `billboardRotationInto` (CPhysicsPart::calc_draw_frame) with the
camera position, keeping the part's position and scale (`compose(position, billboard rotation, scale)`, the three.js scenery pool's arithmetic). The viewer heading
comes from where the level pick measured its distance: the land cell's centre at the viewer's height beyond 50 m, else the object origin beyond the object sort
distance, else the part's sort centre. When the level is a plain one again the row gets the part's own matrix back (bit-identical to its placement). A part
outside the view is left alone and posed the first frame it is back in view. A part whose pose was written at the current camera position for the same level and
heading source is skipped, so a still or turning-only camera writes no rows (a move rewrites every in-view billboard part: the heading changes with the position).

The composition is retail's: `CPhysicsPart::calc_draw_frame @ 0050dfa0` replaces only the part's draw FRAME (rotation, no scale) and `CPhysicsPart::Draw @ 0050d7a0`
hands the part's `gfxobj_scale` to `Render::SetObjectScale @ 0050d430`; `PrimD3DRender::CalcObjectMatrixInternal @ 0059b830` then scales each LOCAL axis of the draw
frame's rotation by it, so the drawn matrix is `T * R_billboard * S`. The three.js scenery pool (`SceneryInstancePool.orientRow`) composes the same way. three's
`DegradeLod` holder composes `part x R(inverse part rotation x billboard rotation)`, which is the same only for a uniform scale (or one that commutes with the rotation);
for an anisotropic Setup part it differs from retail, and `tests/verify-acgl2-billboard.ts` pins that divergence.

The row write is `PartMatrices.setPose` (the pose texels only; light set, translucency and luminosity are carried over), which marks the part's row dirty without
allocating, so it coalesces with every other row write into the frame's one `flush()` (contiguous dirty rows are one `texSubImage2D`). A billboard part's cull
sphere is centred on the part origin with radius (|mesh centre| + mesh radius) x max scale over every level, so the part stays inside it whatever way it faces.
`tests/verify-acgl2-billboard.ts` (dat-free) pins hand-derived golden matrices, parity with the three.js arithmetic over a camera grid, restore, lifecycle, row
coalescing and zero per-frame allocation; `tests/verify-acgl2-billboard-dat.ts` compares real Holtburg Setups against three's `DegradeLod` holder and the
scenery pool's arithmetic within 1e-5.

## Allocation rules

A per-frame path allocates nothing once warm. These are the V8 rules behind that, each measured with `tests/_harness/allocProbe.ts` (bytes per frame; windows that ran a GC are discarded; the empty-body noise floor and a positive control are reported) on node 22.22.1 (V8 12.4), in a fresh process and again inside vitest; the micro rules (the table rows other than the Holtburg tier-up one) were also re-measured on node 20.20.2, which is what CI runs, and matched. The pins are not gated by version on purpose: a failure on a new V8 is the tripwire, and the failure message carries `process.version` and the V8 version. `tests/verify-acgl2-alloc-probe.ts` pins the ones marked (pinned) and fails if a V8 upgrade changes them. Only the measured lines are stated as fact.

| Pattern in a frame path | Measured | Do instead |
|---|---|---|
| a double stored in a field that was initialised `null` or `undefined` (`x: number \| null = null`, `x: number;` assigned later) | 16 B per store (pinned) | initialise the field with a number (`0` or `0.5`: 0 B per store, also after an integer was stored first) |
| a double stored in a module-level or closure-captured `let` (`t += 0.37`) | 16 B per store (pinned) | keep the scalar in a `Float64Array` element |
| a computed double written to a `Float64Array` / `Float32Array` element, or to a JS array of numbers | 0 B | - |
| a cell id above 2^31 read from a `Uint32Array` used as a `Map` key (`>>> 0` gives the same) | 16 B per lookup (pinned) | key the Map by `id \| 0` and look it up with `ids[i] \| 0` (0 B) |
| `id >>> 0` only compared, or an id above 2^31 passed to a call V8 inlined | 0 B | - |
| a double argument, a double return value or an id above 2^31 passed to a call that is NOT inlined | 16 B per double or id (48 B for three doubles); `\| 0` ids cost 0 | write into a scratch typed array, or `\| 0` the id. Measured with `node --no-turbo-inlining` as the stand-in for "not inlined": whether a given production call is inlined was not checked |
| `Math.hypot(a, b, c)` of computed doubles | 72 B per call (pinned) | `Math.sqrt(a * a + b * b + c * c)` (0 B). The call in `Billboard.ts`, whose arguments are `Float64Array` reads, read 0 B in `tests/verify-acgl2-billboard.ts`, so not every hypot call allocates; the micro-measurement was with computed arguments |
| code that has not tiered up yet | the Holtburg inn frame read 31577 B/frame in the first 500 frames, 369 B at about 2000 frames, 0 B from about 10000 | warm up 20000+ frames before the first window |

Measuring, and what went wrong before:
- The probe reads V8's new space only. Typed-array backing stores, large objects and external memory are not counted: a per-frame `new Float64Array(20000)` read 184 B/frame, the same as `new Float64Array(64)` (measured, node 22 and 20). Read a per-frame typed-array construction as "allocates", not as a byte count.
- `bytesPerFrame` is the mean over the clean windows, with the median and the worst window beside it: 16 KB allocated every 5000 frames read 0.000 as a median and is 3.3 B/frame as a mean. A path that refreshes every P frames needs windows of at least 2P frames. A body that scavenges in every window throws rather than returning NaN.
- `youngGrowth.ts` read the young generation across windows and summed the windows that grew. A window that scavenged reads low or negative (a one-Float64Array-per-frame loop read +466552, +466616, then -1461056 in consecutive windows), so the sum moved with the GC schedule, and the two single-reading probes (`verify-acgl2-cell-light.ts`, `verify-acgl2-billboard.ts`) accepted a window that scavenged and then grew. `allocProbe.ts` wraps each window in `v8.GCProfiler`, which reports synchronously how many GCs ran inside it, and throws those windows away.
- Reading `getHeapSpaceStatistics()` costs a constant 2496 B (2272 B on the first read) in this node, not the 2.5 KB to 50 KB some reports gave.
- The quiet fake GL (`fake.setQuiet(true)`) returns undefined from create calls, so a lazily created GL object is created again every frame and inflates the reading: run live frames before going quiet.
- Test code allocates too: a `let phase += 0.01` in a test's own frame closure produced exactly 16 B per frame in a probe of a scene that read 0 B without it. Keep scalars of the probed loop in typed arrays.
- A probe run in a vitest worker shares V8 feedback with the earlier files of that worker; the options test measured 32 B/frame there against about 0 in a fresh process (hypothesis in `tests/verify-acgl2-options-alloc.ts`, not verified).

State of acgl2's `beginFrame` (measured, origin/acgl2 5424a01f): 0 B/frame (probe jitter under 1 B) for the two-cell dungeon at landblock prefixes 0x0001, 0x7001 and 0xA9B4, with `setCellFrame` every frame; 0 B/frame for the real Holtburg inn (67 drawn cells, 14 pooled lights) with `setCellFrame` every frame, and still 0 B with 20 server objects `setPose`d in their cells every frame; 0.2 B/frame with the same objects posed in the landscape. So a real-dat cell id is not itself an allocation here, and the 16 B figures reported against `beginFrame` were not reproduced on this branch; the patterns in the table are the candidates for the in-flight branches' own new code (hypothesis: not checked on those branches).

## Checks

- Unit tests (fake context, `tests/_harness/acgl2FakeGl.ts`): `npx vitest run tests/verify-acgl2-*.ts`.
- Do the shaders compile and link in a real browser: `npx tsx tools/glsl-compile-check.ts --provider acgl2`.
- Does the core DRAW the right pixels on a real WebGL2 context (SwiftShader): `npx tsx tools/acgl2-gl-smoke.ts`. Both browser
  checks need a browser, so they run on the main PC, not through the sim queue.
- The world on a real context (SwiftShader), with a per-cell and per-quadrant terrain pixel check against a CPU composite of the same layers (diff image written; the quadrants make a wrong alpha-map rotation fail): `npx tsx tools/acgl2-world-smoke.ts`.
- The same view with culling on and off (the pipelines' `cullBack` cleared): a model wound the right way draws nearly the same either way, one wound inside out does not (ground 0.0135 vs 0.2499 of pixels differing); the smoke fails past 0.05 / 0.01. Reverting the `ModelLib.addMesh` swap makes it FAIL.
- What three.js generates for the colour output and fog: `npx tsx tools/acgl2-capture-three-programs.ts`.

## Colour and fog: retail, not three.js

Retail's D3D9 fixed-function pipeline works in gamma space, and so does acgl2: textures are RGBA8 sampled with no sRGB decode,
mips are averaged in gamma space, the vertex light and `texel * light` are gamma-space, fog is mixed in the same space, and the
result is written as-is to any target that holds display-encoded values (the canvas, or any scene target three.js treats as sRGB, whatever
its storage format: the Enhanced scene target is tagged sRGB in both its 8-bit and HalfFloat forms). Only a target three.js treats as
linear takes the finished colour decoded once at the end (`Frame.fogParams.z = 0`); the host sets `outputSrgb` by three's own encode rule. Sun, ambient and fog colours in the Frame block are retail's raw values.

Fog is retail's `FOGVERTEXMODE=LINEAR`: the VERTEX stage computes `(depth - near) / (far - near)` clamped, the fragment stage mixes
it. D3D interpolates that factor in screen space; the varying carries `vec2(f * w, w)` so the divide in the fragment stage recovers
the screen-space value exactly (GLSL ES 3.00 has no `noperspective`). three.js does something else (an sRGB round trip and a
per-fragment smoothstep): `tools/acgl2-capture-three-programs.ts` prints it, and `shaders/common.ts` says why acgl2 differs.

Depth: retail's Z compare is LESS (`zfuncVal`, SetSurface `0059c4d0`), so the standard pipelines use LESS. A redraw that must pass at
the depth a punch just stamped uses `PIPE_MESH_OPAQUE_LEQUAL`; every vertex shader declares `invariant gl_Position` so the two
programs produce the same depth.

## Detail textures (A4.6): buildings and env cells only

Retail facts (decomp build 11.4186, cited as `Name @ addr`):

- **Landscape detail is off in the end-of-retail client.** `SmartBox::SetDetailTexturing @ 00451df0` passes the preference to
  `LScape::SetDetailTexturing @ 00506b40` as (landscape, building, environment, object = 0), and `Render::UpdateFromPreferences @ 0054d850`
  forces the landscape flag false. So only buildings and env cells get detail. The dat does name a landscape detail texture (terrain_desc list
  index 0) and the three.js path has a 1999-era landscape pass behind its own checkbox; acgl2 implements neither (retail wins).
- **One option row** drives both: "Environment Detail Textures" (`Render.BuildingDetailTextures`, `m_RenderPrefs.EnvironmentDetailTextures`).
- **Where the id comes from:** the region's `terrainDesc[i].terrainTex.detailTexGID` / `detailTexTiling`; `LScape::SetDetailTexturing` reads list
  index 1 for buildings and 2 for environment, `GenerateDetailSurface @ 00506230` builds the surface (an invalid id gives none).
- **Which surfaces:** `RenderDeviceD3D::DrawBuilding @ 0059f2a0` (building parts) and `DrawEnvCell @ 0059f170` (the cell structure only) set
  `Render::curr_detail_surface` with blend DESTCOLOR / INVSRCALPHA; `DrawPartCell @ 005a07a0` clears it, so statics, scenery, objects and cell
  stabs get none.
- **How:** `D3DPolyRender::RenderMeshSubset @ 0059ca10` draws every subset a second time through `ACRender::SetDetailSurfaceInternal @ 006b6280`
  (detail image, WRAP, trilinear, blend 9 / 6, depth LESSEQUAL), texture coordinate set 1 = set 0 x tiling (`SetDetailTiling @ 0059c150`),
  stage-0 ops from `SetSurface @ 0059c4d0` (MODULATE with the lit diffuse). Equation, in gamma space:
  `out = detail.rgb * L * dst + dst * (1 - detail.a)`, L the lit vertex colour, dst what the first draw wrote. No distance fade
  (`ACRender::get_alpha_for_z @ 006b6230`, 10 m to 50 m, is only on the immediate-mode paths).
- **Not in three's version** (`DetailTexturing.ts`, which clamps `texel * L * (1 + detail * L - alpha)` and ignores both): the fixed-function fog
  applies to the second draw's source colour too (so fogged pixels are modulated by the fogged detail), and an alpha-tested (clip) subset keeps
  its alpha test for the second draw, against the DETAIL alpha. acgl2 follows retail on both ([drv] from the state set-up above; not compared
  against a retail frame).

Does retail's second draw actually run? (resolved statically from the decomp, after a review asked; no live probing): yes. `RenderMeshSubset` gates it on
`MeshBuffer.detailTilingFactorSet` != 0, and the field looks write-once-by-itself in the Ghidra body, but `ConstructMesh @ 0059dfa0` stores its tiling
argument there as its last store (0059e982), 1.0 for a GfxObj (`CGfxObj::InitLoad @ 005346b0`) and 3.0 for an env cell (`CEnvCell::UnPack @ 0052d470`);
`copyVert @ 0059c080` fills UV set 1 with the same factor x UV and `SetDetailTiling @ 0059c150` rescales it to the current tiling. The single-pass branch is
dead (`trysinglepass @ 008ed064` is a never-written .bss static), so every detailed subset takes the DESTCOLOR two-pass route modelled here. `use_built_mesh`
is 1 whenever the client runs (`DBCache::IsRunTime()`) and the build succeeded; the poly-list route of `DrawEnvCell` (a single-pass BLENDCURRENTALPHA lerp,
a different equation) is only the fallback for a failed build and is not modelled. Landscape is never re-enabled: every caller of
`LScape::SetDetailTexturing` passes 0 for it (`ResetDetailTexturing @ 00453070`, `LScape::ChangeRegion @ 00506cb0`) or the forced-false preference. Fog:
the second draw leaves D3DRS_FOGENABLE as `SetSurface` set it for the base draw (`SetFFFogAlphaDisabled @ 005a2f30` is SetRenderState 28), so the detail
source is fogged like the base colour [drv from D3D9 semantics, not compared against a retail frame].

How acgl2 does it, with no extra draw call: the `mesh` and `cell` programs take a second texture sample in the same fragment. A building shell
part carries `PART_DETAIL_BUILDING` (512) in part-meta y (outside the light-set ranges, which the mesh program ignores); the cell program tells the
cell structure from a stab by the light-set range already in that texel. The Frame block grew to 160 B: `u_detailTiling` (x building, y
environment, 0 = off) is the scale and the enable flag at once, set from `FrameInput.detailTexturing` (omitted = off). The sampler `u_detail` is
unit 7 (mesh) or 8 (cell). The land and punch programs have no detail path. The alpha pass is not detailed: retail modulates the framebuffer
after a translucent blend, which a per-fragment fold cannot reproduce (known difference). Detail UV is raw UV x tiling (no scroll, no mip bias).

## Winding contract (mirrored view, CCW front)

- The host's frame carries the CORE.18 mirror in `view` (`diag(-1,1,1,1) * V`) and a plain perspective `proj`. Seen on screen that is the same
  mirrored image three.js draws, and three.js flips ITS front face to CW for the mirrored camera (`scene/WorldMirror.ts`
  `installMirrorAwareCulling`). acgl2 keeps `frontFace(CCW)` and `cullFace(BACK)` in every pipeline (`Executor.ts`, `Pipelines.ts`), so every
  index order it uploads must be the OPPOSITE of the one world-geom's `buildGfxObjGeometry` produces (world-geom's order is right for an
  unmirrored right-handed view).
- Models: `ModelLib.addMesh` swaps two indices per triangle; `MeshArena` and its double-sided reversed copies take that order as given. Env cells (`CellLib`): `buildCellGeometryData` fans each polygon in the same `(first, i, i-1)` order as `buildGfxObjGeometry`, so a cell takes the same swap; pinned by the facing test in `tests/verify-acgl2-cell-lib.ts` (world-geom's own order measures the mirror image there).
  Terrain: `Terrain.ts` `windDown` winds each ground triangle so its right-handed cross product points down, the same order.
- A mesh in the wrong order is not obviously broken: it draws inside out (the near side culled, the far side's inner faces showing). Tests
  that pin it: `verify-acgl2-world-parity.ts` (a software projection of every model mesh through this frame transform, and the oriented
  triangle sets against what three.js's pools draw) and the culling-on/off check in `tools/acgl2-world-smoke.ts`.

## Host contract (the context is shared with three.js)

Around every acgl2 pass: `renderer.resetState()` AND `acgl2.invalidateGlState()` BEFORE our passes, `renderer.resetState()` AFTER
them, and `renderer.resetState()` after constructing `Acgl2`. The executor and the upload paths also set what three.js leaves
behind and our cache owns (frontFace, depth func, alpha-to-coverage, stencil test, the UNPACK_* pixel-store values), so a missed
reset cannot flip the world inside out or fail an upload; framebuffer, viewport, scissor box and bound buffers are the host's.

`resetState()` rebinds the CANVAS framebuffer and resets the viewport, so a host that draws into a render target must re-set that target
(`renderer.setRenderTarget(rt)`) after every `resetState()` and hand `drawOpaque` / `drawAlpha` the framebuffer and size it has bound.
The stencil buffer is the host's too: acgl2 draws with the target's own depth/stencil attachment, and the host's autoClear / clear is
what empties it.

**A three.js pass drawn after acgl2 must not clear.** `autoClear = false` is not enough: a Colour `scene.background` makes three clear colour AND
depth for that render whatever `autoClear` says (WebGLBackground forces it), which erases everything drawn before it. The live Enhanced scene
has one (the fog grey), so the host sets `scene.background = null` for its main pass and restores it afterwards (`drawAcgl2Frame`).

**Keep the world scene's three.js state still between the passes.** Two things the host does (dreamweave-web `dreamweave/acgl2/frame.ts`,
`install.ts`) exist because the extra passes were measured to cost more than acgl2 saved (+4.9 ms CPU at Eastham, High; `tools/acgl2-ab-uncapped.ts`).
(1) The sky pre-pass renders a private `Scene` whose `children` hold the sky roots and the scene's lights (filled directly, never reparented), not the
world scene with everything else hidden. three keeps one render state, and one `lights.state.version`, per scene; hiding the world for a render
switched the object-light carriers off and on (their owners were hidden) and bumped the version twice a frame, which made three redo
`getParameters` / `getProgram` for every material the main pass drew. (2) The sun shadow pass leaves the ported roots out of its maps while acgl2
draws them (`casterExclusion` in `gfx/shadows/live.ts`): acgl2 draws no shadows, so those casters could only shade the server objects three still draws.
`__ac.acgl2.knobs.legacyPrepass` and `.keepShadowCasters` put both back (the A/B arm `acgl2-legacy`).

**The mirror.** `FrameInput.view` (f64) carries the AC -> Y-up mirror (an eye-space x reflection) and `proj` is a plain perspective; the
meshes are wound for that and the executor's front face is fixed (CCW, back faces culled). A host whose camera carries the mirror in
its projection instead (dreamweave-web's CORE.18 `mirrorCameraX` puts a clip-x reflection into `camera.projectionMatrix`) converts:
view = diag(-1,1,1,1) * (camera view), proj = the projection with that reflection taken out again. `proj * view` is then the same clip
transform the host's own renderer draws with, which `tools/acgl2-host-world-smoke.ts` proves pixel-for-pixel (the host frame equals the
world model driven by its own convention, and its terrain covers the same pixels as three drawing the same terrain from the mirrored
camera). A host camera WITHOUT the mirror is not a case acgl2 supports; the dreamweave-web host keeps such a frame on three.

**Output encoding.** `FrameInput.outputSrgb` is true when the target stores display-encoded values: the canvas, and the dreamweave-web
Enhanced scene target in both its 8-bit and its HalfFloat form (it is sRGB-tagged and XR-flagged so three encodes into it); false only
for an ordinary linear target.

## Rules the code follows because a real driver enforces them

- A buffer ever bound to a non-element target can never be bound to `ELEMENT_ARRAY_BUFFER`: the arena's index buffer is created
  and written through `ELEMENT_ARRAY_BUFFER` with its VAO bound (the element binding is per VAO).
- `texSubImage3D` raises INVALID_OPERATION with `UNPACK_FLIP_Y_WEBGL` or `UNPACK_PREMULTIPLY_ALPHA_WEBGL` set, and flipped float rows
  put every part at the wrong row: every upload sets the pixel store first (shadowed in the cache).
- Raw GL calls outside the cache (uploads) call `cache.note()` so `stats.glCalls` is honest.
