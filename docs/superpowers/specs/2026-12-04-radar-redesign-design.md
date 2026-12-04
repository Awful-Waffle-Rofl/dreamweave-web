# Radar redesign (Rynth-style square radar with dungeon map) - design

Status: approved by owner 2026-12-04 ("Approved build"). Visual mockup: claude.ai artifact
Tw9bzBn2bQWJBEdRZfHsyU (outdoors, dungeon, chrome boards); where it differs from this doc, this doc wins.

## Intent

The retail radar in the web client is too limited to play with comfortably: a 120 px disc, a fixed
range, no map. The owner wants it brought up to the level of the RynthCore radar used with the retail
client, while keeping retail's dot colours and click-to-select, and fixing what Rynth does badly
(angled dungeon walls). The new radar **replaces** the retail radar; there is no second radar window
and no toggle back (owner, 2026-12-04).

**Performance is key** (owner, 2026-12-04). The radar is drawn every frame on every client, so it
must cost almost nothing, including in the largest dungeons. The perf covenant in
`docs/performance-budgets.md` applies unchanged: no visible debouncing, no dropped fidelity.

## Goals

1. **Square, not round.** The full square shows map and dots; nothing is wasted on corners.
2. **Retail chrome kept.** The padlock (top-left) and 4-way move icon (top-right corner area) the radar
   draws today (`ui/GameUI.ts:12537-12606`) stay, with the same behaviour: lock stops moving and
   resizing; move icon drags the window.
3. **Resizable** by a grip in the **bottom-left** corner (owner, 2026-12-04: the radar's default and usual
   place is the screen's upper right, so it grows down and to the left).
4. **Scroll-wheel zoom** while the pointer is over the radar.
5. **No indoor zoom-in.** Retail and the current port switch to a 25 m range in any interior cell
   (`ui/RadarBlips.ts:560-565`); the new radar keeps the player's chosen zoom everywhere.
6. **Rotates with the player's facing** (already true today: `ui/RadarBlips.ts:491-518`; keep it).
7. **Weapon range ring** around the player: the wielded missile weapon's max range, otherwise 75 m
   (the retail outdoor radar range, owner ruling: "whatever the standard retail radar range is
   outdoors") for melee, magic, unarmed, or a missile weapon whose range is not yet known.
8. **Dungeon map** drawn under the dots while the player is in a dungeon, with angled walls drawn at
   their true angle.
9. **Retail dot colours and shapes and retail click-to-select**, unchanged from the current port
   (`ui/RadarBlips.ts:42-55,107-141,359-380,521-558`).

## Eras

The new radar is the end-of-retail (DreamWeave) era's radar. The 1999 era keeps its retail radar
unchanged (round, 10 m reveal, still/combat gating, no coordinate strip: `ui/RadarBlips.ts:160-206`,
`era/EraFeatures.ts:79-88`), because era variants exist to reproduce that era faithfully. The old draw
path therefore stays, behind the era flag. (Orchestrator's call; say if the 1999 era should get the
new radar too.)

## Non-goals

- **No labels on dots.** Owner: too crowded. The existing hover tooltip stays (`ui/GameUI.ts:13931-13947`).
- No outdoor terrain/landscape map under the radar.
- No map in building interiors (cells that are SeenOutside): plain radar there.
- No user-configurable colours, no per-type show/hide filters, no right-click menu, no pop-out
  (Rynth has these; not asked for).
- No change to which objects appear (the retail blip filter stays), only to the range they are drawn
  within.
- The UtilityBelt Dungeon Maps window (`ui/maps/UbMaps.ts`) is left as it is; it shares the model,
  not the window.

## Anti-goals (would be a failure even if it works)

- Any measurable frame-time cost in a big dungeon or a crowded town. Target below.
- Staircase or bulging angled walls (Rynth's 0.5 m grid fill: walls derived from grid-square edges).
- A radar that loses retail behaviour players rely on: colours, shapes, click-to-select (including the
  one-click target modes and the combat refusal in `main.ts:20988-20999`), hover tooltip, coordinate
  strip.

## What exists today (recon 2026-12-04, origin/main)

- Radar: DOM window `#hud-radar` (floaty WindowID 14, `ui/FloatyWindowModel.ts:47`) with the DAT disc as
  CSS background and a 120x120 2D canvas, painted every frame by `drawRadar` (`ui/GameUI.ts:13831-13918`)
  with 1x1 `fillRect`s. Blip list built each frame in `main.ts` from `serverObjectManager.getAllObjects()`;
  rules in `ui/RadarBlips.ts`.
- Persistence: position via the PlayerModule chat-window options under the WindowID (MoveTo
  0x10000086/87); the same mechanism carries size (ResizeTo 0x10000088/89) for other floaty windows
  (`ui/FloatyWindowModel.ts` header). localStorage fallback.
- Dungeon geometry: `ui/maps/dungeonMapModel.ts` (UB port) builds, once per landblock, every EnvCell's
  CellStruct physics polygons placed by the cell's full frame and classified floor / stairs / wall /
  inner / ramped, bucketed into 6 m floor layers. Standing polygons are drawn as the line between their
  two farthest points, so **walls already come out at their true angle**: no grid. `layerTint` gives
  UB's current/above/below floor shading. `isDungeonCell` distinguishes dungeons from buildings.
  The UB window redraws at 10 Hz and measured ~50 ms per redraw on a 4,000-cell dungeon before its
  cell-bounds cull (`ui/maps/UbMaps.ts:565`): proof that the naive draw is too slow for 60 Hz.
- Missile range: `getMaxMissileRange` (`shared/src/combat/MissileRange.ts:42`), from the weapon's
  launch velocity, which the client only has after an appraisal.

## Approaches considered

- **A. Rebuild the existing radar in place on Canvas2D (chosen).** Keep the window, chrome, persistence
  and blip rules; replace the frame art and the draw path. Fewest systems touched; keeps everything
  already verified against retail. With cached geometry and culling the per-frame work is bounded by
  what is on screen.
- **B. WebGL overlay in the 3D renderer.** Fast for huge geometry, but the radar's geometry is small
  once culled; it would put the radar on the renderer's GPU budget and force hit-testing, hover and
  window chrome to be redone.
- **C. Grow the UB Dungeon Maps window into the radar.** It already draws dungeons, but it is an opt-in
  plugin port with its own window kit, timer and settings; merging couples both and blurs each.

Owner asked for a recommendation with performance as the key criterion; A is the orchestrator's call
on that basis.

## Design

### Window and frame

- Square canvas area, default 180x180 design px (bigger than the retail 120 so the map is useful;
  orchestrator's call), resizable from 120 to 480, square kept (resize sets both sides to the larger
  drag axis). The default position is the screen's upper right. The coordinate strip stays underneath, full width.
- The DAT disc background goes. A drawn frame replaces it: a dark translucent fill, a thin gold border
  in the retail HUD gold, the padlock and move icon in the top corners exactly as today, and a resize
  grip in the bottom-left corner of the square (hidden while locked). Dragging it resizes from the
  bottom-left: the window's top-right corner stays fixed.
- Compass letters N/E/S/W stay (they rotate with facing) but sit on the square's edge: each letter is
  placed where the ray from centre in its direction meets the square inset by half a letter.
- The field-of-view wedge (baked into the old art) is drawn as two faint lines from the centre, always
  pointing up.
- Size persists with position through the same PlayerModule options (ResizeTo 0x10000088/89 under
  WindowID 14) with the localStorage fallback, as the other floaty windows do.
- Lock: prevents move and resize. Zoom still works while locked (lock is about layout, not view).

### Zoom and range

- Zoom is a view radius: the distance from centre to the square's edge (not its corner), 10 m to
  200 m, default 75 m (retail's outdoor range). Each wheel notch multiplies it by 1.15; the wheel event
  is consumed so it never zooms the camera. Persisted per account in localStorage.
- Blips are drawn out to the square's corners (radius times sqrt 2), filtered by the square itself,
  not a circle.
- The radar shows only what the client knows about; zooming out past what the server has sent shows
  nothing extra. That is expected, not a bug.
- The indoor 25 m switch is removed **for the radar's view only**: interiors and dungeons use the same
  zoom as outdoors. `radarRangeFor` also drives the 1999 era's speech-hearing cutoff (`main.ts:1835`),
  tell candidates (`main.ts:16080`) and the selected-object watch radius
  (`world/ObjectRangeChecks.ts:74-88`); those keep the retail rule. Split the radar view's radius from
  `radarRangeFor` rather than changing it. (Orchestrator's call: the owner's ask was about the radar
  zooming in.)

### Dots and interaction

- Colours, shapes, the 5 m height dimming and selection highlight are retail's, as ported today.
- Dots are drawn at a fixed screen size (scaled by devicePixelRatio, not by zoom), so zoom changes
  spacing, not dot size.
- Click-to-select and hover keep today's rules and hit radius; hit-testing runs against the same
  projected positions the draw used that frame.
- The player is the centre marker, as today.

### Weapon range ring

- One circle around the player, radius = the range rule below, drawn faint so it never hides dots.
  Off the edge when zoomed in past it; that is fine.
- Range rule: if the wielded weapon is a missile launcher (bow, crossbow, atlatl) or a thrown weapon
  and the server sent its launch velocity, `getMaxMissileRange(velocity)`; otherwise 75 m. The 20 m/s
  stand-in that `appraisedMissileVelocity` substitutes for a missing velocity does **not** count as
  known (it would show about 40 m); the ring falls back to 75 m. (Orchestrator's call.)
- The client asks for an appraisal of the wielded missile weapon on wield if it holds none for it yet
  (one request per weapon guid, cached), silently through the existing quiet-appraisal path
  (`quietAppraisals`, `main.ts:561`): no Examine window opens (orchestrator's call), so the ring turns into the true range within a moment of
  equipping. Until the answer arrives the ring shows 75 m.

### Dungeon map

- Shown when the player's cell is a dungeon cell (`isDungeonCell`); built from `buildDungeonMap` for
  the current landblock, once per landblock entry, off the hot path (same source the UB window uses),
  and dropped when the player leaves the landblock.
- Drawn under the dots: floors and stairs filled, walls stroked at their true angle with widths in
  metres (wall 0.5 m, inner 0.3 m) clamped to at least 1 device pixel. Muted colours so dots stay
  readable. Ramped walls are drawn like inner walls.
- Floors: the player's current 6 m layer at full strength, adjacent layers via `layerTint` (above
  greyed, below darkened, distant hidden), with the draw z = the player's z each frame.
- Angled geometry is drawn from the real polygon vertices and edges. No grid, no axis snapping.

### Performance design

The radar must run every frame (it rotates with facing; skipping frames would be visible, which the
covenant forbids). So the work per frame is made small rather than rare:

1. **Cached geometry.** When the map is built, each cell's polygons are baked into Path2D objects in
   landblock metres, one per (cell, kind). Per frame, the canvas transform (translate, rotate, scale)
   is set once and the cached paths are filled or stroked: no per-vertex JS projection.
2. **Spatial cull.** Cells are bucketed into a coarse grid (for example 24 m squares) at build time;
   each frame only the buckets intersecting the view square are visited, so the work depends on what is
   visible, not on the dungeon's size. Layers outside the tint window are skipped entirely.
3. **Batched state.** Draw by layer, then by kind, so fill/stroke style and line width change only a
   handful of times per frame.
4. **Dots as stamps.** Each colour/shape/dim combination is pre-rendered once into a small offscreen
   sprite; a dot is one `drawImage`. No per-pixel `fillRect`.
5. **No per-frame allocation** in the draw or blip paths (reuse arrays; no closures per dot).
6. **Canvas resized only on window resize or DPR change**, never per frame.

**Budget:** the radar's total CPU per frame (blip list + draw), measured at the 480 px maximum size,
zoomed out to 200 m, in the largest dungeon available locally and at Holtburg at noon, stays under
0.5 ms mean and 1 ms p95 on the perf-lab machine with `--throttle 4`.

**Tooling for the budget (part of the build, not optional):** `tools/perf-profile.ts` only profiles
running and turning outdoors at Holtburg, and `telemetry/MainThreadCost.ts:38` folds the radar into the
generic `hud` bucket. The build adds a `radar` cost bucket to `MainThreadCost` (also useful as in-game
diagnostic visibility) and a dungeon scenario to `perf-profile.ts`, so the budget is a measured gate.

**Verification:**
- Operation-count vitest: Path2D draws per frame are bounded by visible cells (a synthetic 4,000-cell
  map at default zoom draws only the cells in view; mutation-prove by disabling the cull).
- Tier 1 live run: `tools/perf-profile.ts --secs 6 --throttle 4` in a big dungeon and at Holtburg,
  before and after, radar self-time compared.
- Pixel checks: screenshots at night and noon (per the visual-check rule), a dungeon with angled walls
  (owner to name one, or the builder picks one with many non-axis cells), zoomed in and out.

## Left to the builder

- Exact frame colours and the gold tone, the grip glyph, dot sprite sizes per DPR.
- The bucket size for the spatial grid (measure).
- Where the zoom and weapon-range state live in code, and how the ring reads the wielded weapon.
- Whether the old `ui/Minimap.ts` stub (unused) is deleted.
- How to source the largest local dungeon for the perf run.
