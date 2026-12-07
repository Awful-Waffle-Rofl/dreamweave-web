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

Per landblock, a `cellPortalGraph` over the gate's stab cells is cached and rebuilt when `surfaceCellGeneration` (or the block's gate list)
changes. For each OPEN gate with a COMPLETE punch:

1. Seed rectangle = bounding rectangle of the punch's on-screen triangles (NDC, cut at the eye, never at the screen sides).
2. Seeds = every gate cell with an outside portal (OtherCellId 0xFFFF) whose plane the camera is on the OUTSIDE of (the mirror of
   PView::InitCell's test for a viewer inside the cell). Each gets the seed rectangle.
3. Walk through cell portals the camera is on the open side of, only into the same gate's stab cells; each portal polygon is bounded on
   screen and intersected with the rectangle it is seen from (inclusive: a zero-area result is kept, where `portalClipRect` drops it).
4. Output: rectangles per room, per landblock.

Consumer: a wall tests against its own room's rectangles; furniture and object parts against their own room's plus those of rooms sharing a
cell portal with it (objects straddle cells). A cell with no flood answer (cell data not loaded, or its gate has no outside opening facing
the camera) is tested against the union, as before. Every flood rectangle lies inside its gate's punch rectangle, so the flood only culls
more than the union. First-draw guard, one-draw hides, the shadow-caster list, release on indoor frames, cell groups and lights are unchanged.
`floodCulled` counts what the flood hid that the union kept. `dry` computes the same decisions, hides nothing, and tags each mesh it would
hide with `userData.dwWouldCull` (cleared after the draw): the oracle `tools/visibility-census.ts --fail-on-false-cull` reads.

## Known divergence (reported, not loosened)

The punch stencil bit is shared by every punch. Today a wall of building A's room that overlaps building B's doorway on screen is drawn
through B's punch. The walk is retail-correct (A's room is reached only through A's doorway), so such a pixel can change. If the pixel A/B
finds one, it is reported with coordinates and the owner decides; the walk is not widened to hide it.

## Checks

`tests/verify-perf-doorway-flood.ts` (synthetic, fixtures and the Holtburg census world), `tools/probe-doorway-cull-ab.ts` with `AB=flood`
(pixel A/B), the visibility census in dry-run mode, the `doorway.flood` ablation, `tools/draw-census.ts` (flood on by default; `--no-doorway-flood` is the explicit-off path, each with its own committed baseline).
