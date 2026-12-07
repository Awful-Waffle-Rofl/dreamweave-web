# Outdoor doorway walk (perf candidate doorway-flood)

Status: built, ON by default in the DreamWeave edition since 2026-12-06 (owner ruling after the night timing; `?doorwayflood=0` is the kill switch). Code: `packages/renderer/src/dreamweave/world/doorwayFlood.ts` (pure walk),
`doorwayRectCull.ts` (the consumer). Switch: `?doorwayflood=0` turns it off on every build (`=1` only matters where URL overrides are honoured, and is now the default), `acDebug.setDoorwayFlood(on, dry)`.

## Problem

The 2026-12-06 visibility census at Holtburg (town-40fps) found 169 building-interior objects (env-cell room geometry and furniture) that
reach zero pixels in every frame while the player stands outdoors. The doorway-rectangle cull (`2026-12-03-doorway-rect-cull-design.md`)
tests each clipped wall, furniture mesh and object part against the UNION of every open punch's screen rectangle, so a room the retail
walk would never reach still draws whenever it overlaps ANY doorway on screen.

## Retail

`PView::DrawPortal` @ 005a5ab0 -> `ConstructView(CBldPortal)` @ 005a59a0 clips the doorway polygon to the view, then floods
`ConstructView(CEnvCell)` @ 005a57b0 from the doorway's cell through the cell portals that are on screen, narrowing the view at each step.
Only the cells it reaches draw. (Recalled from the acclient decomp, as cited in `scene/IndoorView.ts floodIndoorView`.)

## Design

Per landblock, a `cellPortalGraph` over the gate's stab cells is cached and rebuilt when the block's gate list or cell count changes (not on the
global `surfaceCellGeneration`: another block's change must not rebuild every block). For each OPEN gate with a COMPLETE punch:

1. Seed rectangle = bounding rectangle of the punch's on-screen triangles (NDC, cut at the eye, never at the screen sides).
2. Seeds = every gate cell with an outside portal (OtherCellId 0xFFFF) whose plane the camera is on the OUTSIDE of (the mirror of
   PView::InitCell's test for a viewer inside the cell). Each gets the seed rectangle.
3. Walk through cell portals the camera is on the open side of, only into the same gate's stab cells; each portal polygon is bounded on
   screen and intersected with the rectangle it is seen from (inclusive: a zero-area result is kept, where `portalClipRect` drops it).
4. Through-halls (review F1): the shared stencil bit means a pixel inside the gate's punch is drawn by any room of the gate, so a cell the walk
   did not reach (a line-up through a hall: the ray leaves the room by an outside portal other than the one the camera sees) is given the
   union rectangle of every OUT portal a reached cell looks out of, projected and clipped to the cell's own rectangle, and the walk goes on
   from there (bounded: `FLOOD_LEAK_ROUNDS`). A conservative superset of every ray that can leave through such a portal.
5. Fallbacks to the union, per gate: the camera is within `FLOOD_NEAR_PLANE` (0.5 m) of an outside-portal plane of the gate (facade hugging,
   F1; a camera standing in the doorway reveal is the same case, F5); the walk hits its iteration bound or the leak rounds do not settle (F3).
6. Output: rectangles per room, per landblock.

Consumer: a wall tests against its own room's rectangles; furniture against its own room's plus the rooms sharing a
cell portal with it; object parts (the recorded cell can lag the object) against every room rectangle of every gate holding that cell (F2). A cell with no flood answer (cell data not loaded, or its gate has no outside opening facing
the camera) is tested against the union, as before. Every flood rectangle lies inside its gate's punch rectangle, so the flood only culls
more than the union. First-draw guard, one-draw hides, the shadow-caster list, release on indoor frames, cell groups and lights are unchanged.
`floodCulled` counts what the flood hid that the union kept. `dry` (page switch `?doorwayflooddry=1`; the `doorway.flood` ablation refuses a page in dry mode, F7) computes the same decisions, hides nothing, and tags each mesh it would
hide with `userData.dwWouldCull` (cleared after the draw; a shadow caster also gets `dwWouldCullCasterKept`, because the real cull hides it for the
world draw and lists it in `cullHiddenCasters` for the shadow pass, so the census excuses its shadow-pass samples and still fails a main-pass one): the oracle `tools/visibility-census.ts --fail-on-false-cull` reads.

## Known divergence (reported, not loosened)

The punch stencil bit is shared by every punch. Today a wall of building A's room that overlaps building B's doorway on screen is drawn
through B's punch. The walk is retail-correct (A's room is reached only through A's doorway), so such a pixel can change. If the pixel A/B
finds one, it is reported with coordinates and the owner decides; the walk is not widened to hide it.

## Checks

`tests/verify-perf-doorway-flood.ts` (synthetic, fixtures, the Holtburg census world and a seeded ray probe: 65 gates, 2269 poses, 217k rays, no ray through an open doorway meets a flood-tagged mesh of the same gate; 38 hits with the F1 rules off), `tools/probe-doorway-cull-ab.ts` with `AB=flood`
(pixel A/B; poses: the town scenarios, a park pose, a through-hall pose and a facade-hugging pose found by the dat-backed ray probe), the visibility census in dry-run mode, the `doorway.flood` ablation, `tools/draw-census.ts` (flood on by default; `--no-doorway-flood` is the explicit-off path, each with its own committed baseline).
