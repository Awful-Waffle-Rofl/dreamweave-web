# acgl2 missing-content census (M6 step 10)

What the three.js frame shows that the three-off frame (`?acgl2threeoff=1`, acgl2 alone) does not, by category, for Eastham square, the Inn (inn-a9b4) and dungeon-1 at the Classic and High tiers. The census of three DRAWS (`tools/acgl2-three-census.ts`) proves three draws nothing in a three-off frame; this one says what that costs.

Tool: `tools/acgl2-missing-census.ts` (page tasks, one scene and tier per run) with the pure join in `tools/lib/acgl2-missing-census-lib.ts` and `tools/acgl2-missing-census-report.ts` (re-reports saved runs without a browser). Tests: `tests/verify-acgl2-missing-census.ts` (fakes, a positive control per verdict, no source reads). The run data behind every table here is committed, trimmed and redacted, under `docs/acgl2-missing-census-data/`; a test re-joins it with the current rules and checks that each table below is its output.

## Method

One page per run and one game state: the clock, `Math.random` and the camera are held within each arm (like the three census), and the arms run back to back. The server's own state can still move between arms, so the controls check it (below) instead of assuming it does not. Six arms:

| arm | acgl2 | `knobs.threeOff` | takeover knobs forced on | what it is |
|---|---|---|---|---|
| three | off | - | - | the reference: everything three draws |
| acgl2 | on | off | no | acgl2 with three still in the frame: what three KEEPS (the residue, i.e. what acgl2 declines) |
| threeoff | on | on | no | the three-off frame as `?acgl2threeoff=1` gives it, other knobs as shipped |
| acgl2-knobs | on | off | yes | as acgl2, with `knobs.sky`, `skyClouds`, `skyDetail`, `skyVeil` and `shadow` forced on |
| threeoff-knobs | on | on | yes | as threeoff, with those knobs forced on: shows what an item does when the page default is changed. A knob the TOOL forced on is never evidence that acgl2 draws something |
| threeoff-last | on | on | no | the threeoff arm again, last: its drawn set must equal the first threeoff's, or arm order (warm-up) biased the result |

`knobs.threeOff` is read every frame and is the switch `?acgl2threeoff=1` sets (`switch.ts`), so flipping it inside the page gives the same frame as loading the page with the parameter, on one object set; two page loads would not share one (the server objects differ per login). Deviation from the brief, on purpose.

Sources, per item:
- the three side: every three draw of the three arm (`renderBufferDirect`, as the three census), grouped into items by category and root name; server objects are joined by guid from `__ac.serverObjectManager` (the object batch's shown roots included, held items through their holder);
- the acgl2 side: the object feed's own verdict per server object (the `acgl2DrawnFrame` stamp on the root, `whyOf` with the why-trace on), `feed.counts`, acgl2's stats and world stats from `debugInstance()`, `acgl2.worldParticles()` (adopted emitters), and a walk of three's scene graph (visible drawables, Sprite / Points / Line / CSS nodes).

Status of an item:
- **drawn by acgl2**: server objects: the feed posed the root this frame (judged per guid). Other items: three stops drawing it when acgl2 is on (not in the `acgl2` arm's residue) AND a counter says acgl2 draws it: statics: `draws` and `partsDrawn` above zero (an aggregate, not per object); sky objects and the horizon ring: `draws` above zero (aggregate); particles: `acgl2.worldParticles()` above zero.
- **absent by ruling**: covered by `docs/acgl2-dropped-enhanced.md` (the post chain: bloom, AO, grade; the water mirror and sky capture; the haze probe).
- **absent, unexpected**: three draws it and a counter says acgl2 does not (the feed declines it; `worldParticles()` is 0; the sky gradient with `knobs.sky` off), or three keeps drawing it with acgl2 on, and no ruling covers it.
- **held offscreen**: a server object three draws that the feed declines as `not-live` because the host's offscreen-objects decision holds its root outside the frustum (the inventory reads the suppression mark). The classing needs an outside-frustum cause (see the section below); a pixel proof found no visible loss in the one view it covers.
- **not verified**: three stops drawing it, but this tool has no counter that says acgl2 draws it. Never counted as drawn. Shadows (no shadow count in the debug world stats) land here. Water and the sky gradient have world counters now (`waterCellsDrawn`: water-typed terrain cells of the listed blocks; `skyGradientDrawn`: 1 when the gradient sphere drew): above 0 / 1 is `drawn`, 0 is `absent-unexpected`, and only a run saved before the counters existed (no key) stays `not-verified`. An absence that a ruling covers (`absent-by-ruling`, docs/acgl2-dropped-enhanced.md) is the expected absence; there is no separate status. Dungeons: `envCellsDrawn` and `envStaticsDrawn` (the cell walk's cells and in-view stabs) back the statics verdict where `blocksDrawn` and `cellsWalked` are 0.
- **not exercised**: a category with no three item in the scene. It is printed as `0 (not exercised)` and is not clean: the tool saw nothing there to compare.

Known limits of the join: the `other` category takes any unnamed `Mesh` full-screen quad as "post chain", because three's post passes are all a `FullScreenQuad` carrying no pass name, so it cannot cheaply be restricted to known post-composite pass names; a different full-screen draw would be ruled "by ruling" wrongly. The statics verdict is an aggregate; when the world reports no block and no cell walked (`blocksDrawn + cellsWalked = 0`), the run prints a caution (dungeon-1, below).

Controls, every run, each fails the run: the instrument's self-test draw was seen in every arm; acgl2 was enabled in the five acgl2 arms; the three arm drew something; three drew NOTHING in the two three-off arms (the leak count); `objectsTotal` is equal across all arms; and the repeated `threeoff-last` arm matches the first `threeoff` arm: `draws` and `partsDrawn` within 5%, `worldParticles` equal, the per-item evidence the same, no feed verdict flipped for an object three showed, and at most 3 other objects going live or not-live (those are printed as a note). The first `threeoff` arm gets four times the warm-up frames, because a first run of this control showed a warm-up effect (Eastham Classic: draws 1007 and partsDrawn 604 in the first arm against 1042 and 624 in the last, and the local player not-live in the first and drawn in the last). That player flip is unexplained and correlated with arm order; it is not attributed to the player's cell or to anything else. The warm-up of the takeover arms (`acgl2-knobs`, `threeoff-knobs`) is NOT isolated: they run once, after the first `threeoff` arm, with the normal warm-up, so a warm-up effect in them is not excluded. All six runs passed (`Controls: ok`) in the committed pass. Earlier passes: the first, before the repeat-arm control was tightened and the extra warm-up added, passed an older, looser control; re-joined with the tightened control it failed Eastham Classic on the player flip alone (draws 1007 vs 1042 and partsDrawn 604 vs 624 are 3.4% and 3.2% apart, inside the tolerance). The second pass, with the four-times warm-up, matched exactly. The committed pass is the sixth, on the acgl2 that includes the sky-layers-default-on change, with the offscreen mark, cell, counters and the local player's guids in the inventory. The committed copies replace every player guid with a placeholder.

## Result

Pixel check (the existing `tools/acgl2-ab-uncapped.ts --frames` proof: one state rendered with `knobs.threeOff` off, then on; 1568x775; `nBig` = pixels more than 8/255 apart). The reference is the acgl2 frame with three still in it, NOT the pure three frame, so the three-off frame is not pixel-measured against pure three:

| scene | tier | three render() calls with three in the frame | pixels differing at all | pixels differing by more than 8/255 | max channel delta | mean abs delta |
|---|---|---|---|---|---|---|
| eastham-square | Classic | 6 | 0 | 0 | 0 | 0 |
| eastham-square | High | 69 | 1214014 | 875736 (72.1%) | 134 | 10.80 |
| inn-a9b4 | Classic | 6 | 0 | 0 | 0 | 0 |
| inn-a9b4 | High | 69 | 1210725 | 798955 (65.7%) | 66 | 10.81 |
| dungeon-1 | High | 24 | 1215200 | 315814 (26.0%) | 42 | 7.61 |

At Classic the three-off frame equals the acgl2 frame with three still in it pixel for pixel (0 pixels differ) in both outdoor scenes. That is a statement about those two frames, not about pure three: it says what the three-off frame loses relative to acgl2-plus-three, not what it loses relative to three alone, and it holds only for these two views at noon. dungeon-1 was measured at High only (it has no committed Classic scenario; the census runs derive one, the pixel tool does not). At High the frames differ over most of the screen; the census items that explain a High difference are the post chain (bloom, AO, grade: by ruling), whatever the shadow step does (the two Eastham objects below are held outside the frustum and cost no pixel). How the difference splits between them is NOT measured (hypothesis: the post chain dominates, because the grade touches every pixel); isolating it needs the same proof with the post effects off, which this task did not run. These runs use the shipped knobs (sky layers on by default, `knobs.shadow` default off), so the shadow step was not on in them.

### What is absent, unexpected, held offscreen, and not verified (the next work queue)

Absent, unexpected (measured): none, in these six views, on the acgl2 merged here (sky layers default on and forced on under three-off). The two earlier passes (before that change) listed the sky gradient dome as absent under `?acgl2threeoff=1` because `knobs.sky` then defaulted off; with the knob on there was no gradient counter, so it was listed as not verified, not as drawn. `skyGradientDrawn` now exists; no run has been re-measured with it yet, so the six views above are unchanged until one is.

Held offscreen (not a gap; was reported here as absent, unexpected in the first two passes): at High in Eastham square, the Eastham building (wcid 475) and one Door (wcid 412, guid 2095665154) are server objects three draws and the feed declines as `not-live`. A per-object trace at the feed's visit (`tools/acgl2-notlive-probe.ts`, `mesh.visible` wrapped, on all 10 objects with those wcids) showed: `_culledByCell`, `lostCell` and `outOfWorld` false and the PhysicsState unchanged in every arm; `mesh.visible` false at the visit with the root marked suppressed and hidden by the offscreen-objects decision (`dreamweave/perf/offscreenObjects.ts`: the root is outside the frustum, hidden for the draw with a quiet write, so there is no writer stack to catch) in the `threeoff` arm; visible with the takeover knobs on (the sun-shadow pass is expected, so the decision exempts every non-creature) and visible with the page's offscreen-objects feature forced off. The other 8 matching objects were never suppressed. Three drew these two only because that same exemption keeps every non-creature while a shadow pass is expected (High); at Classic no pass is expected and three does not draw them either. So under `?acgl2threeoff=1` they are held outside the frustum and cost no pixel; they are a census artifact, not a draw gap. They are classed `held offscreen` (the inventory reads the suppression mark, the root's cell and the decision's counters). The decision uses `acgl2Shadow.drawn` under three-off (`offscreenWiring.ts`), so with `?acgl2shadow=1` they are exempt and fed. Two conditions keep the class honest, because the offscreen decision also suppresses an in-frustum root whose env cell the cell flood does not reach, and the per-object mark cannot tell the two apart: an object is classed held offscreen only when the same guid carries no mark on the three arm, and either stands in a land cell (the flood never judges one) or the arm's counter of in-frustum unreached suppressions is 0 with the decision having run (`on`, `tested` above 0; it was 0 in the Eastham arms). A held item takes its holder's class. Residual: a root held in a LAND cell rests on the host's own sphere-against-frustum test alone, and that test is checked here by pixels in one view only (below). Runs saved before the cell, counter and mark fields existed stay absent, unexpected.

**Pixel proof (eastham-square High, three-off, `tools/acgl2-offscreen-pixel.ts`, offscreen-objects on against forced off, game-loop frames, clock and `Math.random` held; the PNG frames are not committed, about 3 MB each; rerun `bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-offscreen-pixel.ts --scenario eastham-square --wcids 475,412 --rounds 5` to regenerate them and the numbers below):** 6 roots held in the on frame, 475 and one 412 among them. In three runs the on and off frames differed by 7, 0 and 0 pixels of 1,215,200 (the third run repeated the pair five more times: 14, 6, 2, 0 and 3), largest channel delta 67, all in a horizontal band at the horizon (rows 567 to 597 counted from the bottom; one run also had a stray pixel at the left), none clustered at either object. The control, the same on frame rendered twice, differed by 0 pixels in two runs and by 10 pixels (largest delta 54, same band) in the third, so the band is horizon noise of the same size as the on-versus-off difference. Reading: the held roots, 475 and 412 included, change at most a handful of pixels at the noise floor; the Eastham building is not a visible gap in this view. Limits: one scene and one camera pose; the target-only variant (hide just the two roots) was tried and discarded, because locking `visible` changes their lights as well.

Not verified (the tool cannot say; none of these is counted as drawn):

1. **Shadows at High (Eastham 548 shadow-map draws in 6 groups, Inn 163).** Three draws none of them in either three-off arm, and #570 has since given the three-off frame a shadow step (`Acgl2ThreeOffDeps.shadow`, `frame.ts:309-310`, called at `frame.ts:399`, installed at `install.ts:740`), gated by `knobs.shadow` (default off, `?acgl2shadow=1`). Whether acgl2 draws the shadow is NOT measurable by this tool: the debug world stats carry no shadow count (partsTested, partsDrawn, cullMs, blocksDrawn, cellsWalked, records, alphaRecords), and the tool-forced `shadow` knob is not evidence. The check that can answer it is the pixel proof with `?acgl2shadow=1` against a three-on shadow frame. Classic has no shadow draws (the effect is off at that tier).
2. **Water**: no three water draw in any of the six views (not exercised). `waterCellsDrawn` now counts the water-typed terrain cells of the listed blocks (per block, not per cell frustum), so a scene with water gets a verdict from it; none of the six saved runs carries the key.
3. **The sky gradient dome (every outdoor scene, both tiers)**: `knobs.sky` is on by default and forced on under three-off now; `skyGradientDrawn` (1 when `Acgl2.drawSky` drew the sphere) now says whether it drew, and none of the six saved runs carries it. The earlier passes' pixel diff at Classic was exactly 0 for it.

Drawn, with the evidence each rests on: statics on the aggregate `draws` / `partsDrawn` (not per object; dungeon-1 below); server objects per guid by the feed's own stamp (every object three showed in view, except the two held offscreen above); particles on `acgl2.worldParticles()` above zero (138 to 284 adopted emitters outdoors, 29 in dungeon-1); the post chain is by ruling. Server objects acgl2 did not draw are otherwise `not-live` (the host has them hidden, cell-culled or out of the world), and none of those is one three showed.

dungeon-1: the acgl2 world reports `blocksDrawn 0` and `cellsWalked 0` in both tiers while `draws` and `partsDrawn` are above zero, so "statics drawn" rests on the aggregate counters alone and the run prints a caution (a run with `envCellsDrawn` above 0 prints the env cell and static counts instead). The three side has one `dungeon_stream_*` static group. Treat the dungeon-1 statics verdict as unconfirmed until a per-cell counter backs it (hypothesis: the dungeon draws through a path the world stats do not count).

Not exercised, so not clean: water (no three water draw in any of the six views), world markers and nameplates (no three draw: the only Sprite in the scene graph is the pin-beam warmup, and creature nameplates are not three scene nodes in these runs), the night sky layers (the scenarios pin noon; the star layer has no visible node in any scene), and the Enhanced effects that are not draws (hemisphere tint, lamp lights, haze tint, per-pixel lighting), which `docs/acgl2-dropped-enhanced.md` lists. `quest-marker-warmup` and `pin-beam-warmup` groups sit in the scene graph with visible drawables but three drew nothing for them in the sampled frame. The markers and creature nameplates that #569 and #568 moved under acgl2 are not exercised by these scenarios (no marker or nameplate is on screen), so this census says nothing about them.

Reproduce one run:

```
sim submit --class batch --no-page --budget 25m --account <free simb account> --source commit:<sha> --repo dreamweave-web \
  --label missing-eastham-classic --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-missing-census.ts \
  --scenario eastham-square --preset classic --label missing-eastham-square-classic
npx tsx tools/acgl2-missing-census-report.ts runs-acgl2 missing- --trim docs/acgl2-missing-census-data   # the tables below, and the committed data
npx tsx tools/acgl2-missing-census-report.ts docs/acgl2-missing-census-data                              # the tables below, from the committed data alone
```

`--preset classic|high` puts a scenario at that tier (the committed `-classic` pairs for Eastham and the Inn; dungeon-1 gets the same tier rows in memory, so no scenario file is added). Numbers below are one state per scene, two measured frames (frame 0 is tabulated), noon pins.

## Tables per scene

### dungeon-1 (classic)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 1 | 43 | 1 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 1 | 45 | 1 | 0 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 13 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Server objects by kind and status: player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. dungeon_stream_8602. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: not exercised (no three draw in this scene), so nothing here is shown clean
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: not exercised (no three draw in this scene), so nothing here is shown clean

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): server-objects 45 draws / 2 items, statics 43 draws / 1 items, particles 13 draws / 1 items
- acgl2 three-off report: stats {"draws":102,"glCalls":329,"programSwitches":2,"textureBinds":22,"triangles":2175,"partsTested":82,"partsDrawn":47,"cullMs":0.09999999403953552,"submitMs":0.10000000894069672,"blocksLoaded":66,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":82,"partsDrawn":47,"cullMs":0.09999999403953552,"blocksDrawn":0,"cellsWalked":0,"records":88,"alphaRecords":0}
- server objects with a three root (in view or not): 7, acgl2 drew 1, not drawn 6 (item not-live x3, creature not-live x3)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); server_* x7 (144 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- caution: statics are marked drawn on the aggregate acgl2 draws / partsDrawn alone: the acgl2 world reports blocksDrawn + cellsWalked = 0 here, so no terrain block or cell walk backs them
- three-off feed: tracked 2, held 2, drawn 2, refused 0, copies 1, copiesRefused 0, faults 0; declined {"not-live":6}

### dungeon-1 (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 1 | 43 | 1 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 1 | 45 | 1 | 0 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 14 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 1 | 4 | 0 | 1 | 0 | 0 | 0 | 0 |

Server objects by kind and status: player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. dungeon_stream_8602. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: not exercised (no three draw in this scene), so nothing here is shown clean
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: drawn, e.g. -. Not drawn: post chain full-screen draws (bloom, AO, grade, copy) [ruling: docs/acgl2-dropped-enhanced.md section 1-3: bloom, ambient occlusion and colour grade are dropped (post passes)]

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): statics 43 draws / 1 items, server-objects 45 draws / 2 items, particles 14 draws / 1 items, other 4 draws / 1 items
- acgl2 three-off report: stats {"draws":101,"glCalls":321,"programSwitches":2,"textureBinds":22,"triangles":2167,"partsTested":82,"partsDrawn":47,"cullMs":0.10000000894069672,"submitMs":0.09999999403953552,"blocksLoaded":496,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":82,"partsDrawn":47,"cullMs":0.10000000894069672,"blocksDrawn":0,"cellsWalked":0,"records":88,"alphaRecords":0}
- server objects with a three root (in view or not): 7, acgl2 drew 1, not drawn 6 (creature not-live x3, item not-live x3)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); server_* x7 (144 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- caution: statics are marked drawn on the aggregate acgl2 draws / partsDrawn alone: the acgl2 world reports blocksDrawn + cellsWalked = 0 here, so no terrain block or cell walk backs them
- three-off feed: tracked 2, held 2, drawn 2, refused 0, copies 1, copiesRefused 0, faults 0; declined {"not-live":6}

### eastham-square (classic)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 15 | 296 | 15 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 22 | 93 | 22 | 0 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 44 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 2 | 7 | 1 | 0 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x5, item: drawn x16, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; staticinst_#_lod1; staticinst_#; sceneryinst_#_lod1. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Door (wcid 412, setup 0x020019ff); Coffer (wcid 145, setup 0x0200007c); Chirurgeon (wcid 639, setup 0x02000290); Food, Garments, Books  (wcid 643, setup 0x02000290); Bowyer  (wcid 638, setup 0x02000290). Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [not verified: three stops drawing it with acgl2 on, but knobs.sky is on; the page reports no world skyGradientDrawn counter (a knob is not evidence)]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: not exercised (no three draw in this scene), so nothing here is shown clean

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): sky 7 draws / 2 items, statics 296 draws / 15 items, server-objects 114 draws / 8 items, particles 44 draws / 1 items
- acgl2 three-off report: stats {"draws":1009,"glCalls":2347,"programSwitches":10,"textureBinds":153,"triangles":21953,"partsTested":2661,"partsDrawn":604,"cullMs":0.7000000029802322,"submitMs":0.30000001192092896,"blocksLoaded":121,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":2661,"partsDrawn":604,"cullMs":0.7000000029802322,"blocksDrawn":43,"cellsWalked":226,"records":937,"alphaRecords":50}
- server objects with a three root (in view or not): 63, acgl2 drew 31, not drawn 32 (item not-live x19, creature not-live x13)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); staticinst_#_lod2 x35 (5 drawables); staticinst_#_lod3 x3 (3 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 32, held 32, drawn 32, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":32}

### eastham-square (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 16 | 479 | 16 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 27 | 116 | 25 | 0 | 0 | 0 | 2 | 0 |
| particles and emitters | 1 | 47 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 3 | 27 | 2 | 0 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 6 | 218 | 0 | 0 | 0 | 6 | 0 | 0 |
| other three-side scene children | 1 | 18 | 0 | 1 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x6, item: drawn x18, item: offscreen-held x2, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; staticinst_#; sceneryinst_#_lod2; sceneryinst_#. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Door (wcid 412, setup 0x020019ff); Coffer (wcid 145, setup 0x0200007c); Chirurgeon (wcid 639, setup 0x02000290); Food, Garments, Books  (wcid 643, setup 0x02000290); Bowyer  (wcid 638, setup 0x02000290). Not drawn: Eastham (wcid 475, setup 0x020006ed) [held offscreen: feed decline not-live: the offscreen-objects decision holds the root outside the frustum (no pixel; land cell); three draws it only for the sun-shadow exemption]; Door (wcid 412, setup 0x020019ff) [held offscreen: feed decline not-live: the offscreen-objects decision holds the root outside the frustum (no pixel; land cell); three draws it only for the sun-shadow exemption]
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects; dw-horizon-ring. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [not verified: three stops drawing it with acgl2 on, but knobs.sky is on; the page reports no world skyGradientDrawn counter (a knob is not evidence)]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: drawn, e.g. -. Not drawn: shadow-map draws of player [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of wielded [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of server-object [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of cell [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of static [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of other [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]
- other three-side scene children: drawn, e.g. -. Not drawn: post chain full-screen draws (bloom, AO, grade, copy) [ruling: docs/acgl2-dropped-enhanced.md section 1-3: bloom, ambient occlusion and colour grade are dropped (post passes)]

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): shadows 218 draws / 6 items, sky 27 draws / 3 items, statics 479 draws / 16 items, server-objects 127 draws / 8 items, particles 47 draws / 1 items, other 18 draws / 1 items
- acgl2 three-off report: stats {"draws":1997,"glCalls":4383,"programSwitches":13,"textureBinds":185,"triangles":81459,"partsTested":3036,"partsDrawn":1007,"cullMs":0.800000011920929,"submitMs":0.29999999701976776,"blocksLoaded":961,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":3036,"partsDrawn":1007,"cullMs":0.800000011920929,"blocksDrawn":284,"cellsWalked":225,"records":1900,"alphaRecords":52}
- server objects with a three root (in view or not): 63, acgl2 drew 39, not drawn 24 (item not-live x15, creature not-live x9)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); staticinst_#_lod3 x3 (2 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 42, held 42, drawn 40, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":24}

### inn-a9b4 (classic)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 10 | 125 | 10 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 3 | 76 | 3 | 0 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 2 | 7 | 1 | 0 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x1, item: drawn x1, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; staticinst_#; envcell_#; bldginst_#; bldginst_#_lod2. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Chest (wcid 143, setup 0x0200007c); Fispur Ansel the Grocer (wcid 714, setup 0x02000001); the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [not verified: three stops drawing it with acgl2 on, but knobs.sky is on; the page reports no world skyGradientDrawn counter (a knob is not evidence)]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: not exercised (no three draw in this scene), so nothing here is shown clean

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): sky 7 draws / 2 items, statics 125 draws / 10 items, particles 3 draws / 1 items, server-objects 76 draws / 4 items
- acgl2 three-off report: stats {"draws":487,"glCalls":1212,"programSwitches":8,"textureBinds":93,"triangles":11339,"partsTested":1484,"partsDrawn":228,"cullMs":0.29999999701976776,"submitMs":0.09999999403953552,"blocksLoaded":121,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":1484,"partsDrawn":228,"cullMs":0.29999999701976776,"blocksDrawn":52,"cellsWalked":173,"records":459,"alphaRecords":12}
- server objects with a three root (in view or not): 79, acgl2 drew 46, not drawn 33 (item not-live x13, creature not-live x20)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); portal_punch x74 (2 drawables); setup_# x163 (48 drawables); staticinst_#_lod1 x77 (9 drawables); staticinst_#_lod2 x50 (11 drawables); bldginst_#_lod1 x90 (11 drawables); sceneryinst_#_lod0 x2 (2 drawables); bldginst_#_lod3 x6 (2 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 47, held 47, drawn 47, refused 0, copies 2, copiesRefused 0, faults 0; declined {"not-live":33}

### inn-a9b4 (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 11 | 178 | 11 | 0 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 3 | 76 | 3 | 0 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 2 | 1 | 0 | 0 | 0 | 0 | 0 |
| sky layers | 3 | 14 | 2 | 0 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 6 | 163 | 0 | 0 | 0 | 6 | 0 | 0 |
| other three-side scene children | 1 | 18 | 0 | 1 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x1, item: drawn x1, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; sceneryinst_#_lod1; staticinst_#; envcell_#. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Chest (wcid 143, setup 0x0200007c); Fispur Ansel the Grocer (wcid 714, setup 0x02000001); the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects; dw-horizon-ring. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [not verified: three stops drawing it with acgl2 on, but knobs.sky is on; the page reports no world skyGradientDrawn counter (a knob is not evidence)]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: drawn, e.g. -. Not drawn: shadow-map draws of player [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of wielded [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of server-object [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of cell [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of static [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of other [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]
- other three-side scene children: drawn, e.g. -. Not drawn: post chain full-screen draws (bloom, AO, grade, copy) [ruling: docs/acgl2-dropped-enhanced.md section 1-3: bloom, ambient occlusion and colour grade are dropped (post passes)]

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): shadows 163 draws / 6 items, sky 14 draws / 3 items, statics 178 draws / 11 items, particles 2 draws / 1 items, server-objects 76 draws / 4 items, other 18 draws / 1 items
- acgl2 three-off report: stats {"draws":1327,"glCalls":2943,"programSwitches":12,"textureBinds":125,"triangles":62724,"partsTested":1747,"partsDrawn":581,"cullMs":0.5,"submitMs":0.30000001192092896,"blocksLoaded":961,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":1747,"partsDrawn":581,"cullMs":0.5,"blocksDrawn":311,"cellsWalked":173,"records":1270,"alphaRecords":20}
- server objects with a three root (in view or not): 79, acgl2 drew 50, not drawn 29 (item not-live x10, creature not-live x19)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); setup_# x163 (48 drawables); staticinst_#_lod1 x77 (5 drawables); staticinst_#_lod2 x50 (18 drawables); bldginst_#_lod1 x90 (7 drawables); bldginst_#_lod2 x72 (13 drawables); quest-marker x2 (4 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 51, held 51, drawn 51, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":29}
