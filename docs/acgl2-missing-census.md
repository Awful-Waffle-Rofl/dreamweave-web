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
- **not verified**: three stops drawing it, but this tool has no counter that says acgl2 draws it. Never counted as drawn. Water (no acgl2 water counter; the water in `gfxDebug.info()` is three's Enhanced patch), shadows (no shadow count in the debug world stats) and the sky gradient once `knobs.sky` is on (no gradient counter) land here.
- **not exercised**: a category with no three item in the scene. It is printed as `0 (not exercised)` and is not clean: the tool saw nothing there to compare.

Known limits of the join: the `other` category takes any unnamed `Mesh` full-screen quad as "post chain", because three's post passes are all a `FullScreenQuad` carrying no pass name, so it cannot cheaply be restricted to known post-composite pass names; a different full-screen draw would be ruled "by ruling" wrongly. The statics verdict is an aggregate; when the world reports no block and no cell walked (`blocksDrawn + cellsWalked = 0`), the run prints a caution (dungeon-1, below).

Controls, every run, each fails the run: the instrument's self-test draw was seen in every arm; acgl2 was enabled in the five acgl2 arms; the three arm drew something; three drew NOTHING in the two three-off arms (the leak count); `objectsTotal` is equal across all arms; and the repeated `threeoff-last` arm matches the first `threeoff` arm: `draws` and `partsDrawn` within 5%, `worldParticles` equal, the per-item evidence the same, no feed verdict flipped for an object three showed, and at most 3 other objects going live or not-live (those are printed as a note). The first `threeoff` arm gets four times the warm-up frames, because a first run of this control showed a warm-up effect (Eastham Classic: draws 1007 and partsDrawn 604 in the first arm against 1042 and 624 in the last, and the local player not-live in the first and drawn in the last). That player flip is unexplained and correlated with arm order; it is not attributed to the player's cell or to anything else. The warm-up of the takeover arms (`acgl2-knobs`, `threeoff-knobs`) is NOT isolated: they run once, after the first `threeoff` arm, with the normal warm-up, so a warm-up effect in them is not excluded. All six runs passed (`Controls: ok`). The first pass of these runs, before the repeat-arm control was tightened and the extra warm-up added, passed an older, looser control; re-joined with the tightened control it fails Eastham Classic on the player flip alone (its draws 1007 vs 1042 and partsDrawn 604 vs 624 are 3.4% and 3.2% apart, inside the tolerance). Re-run with the four-times warm-up, Eastham Classic matches exactly (draws 1008 vs 1008, partsDrawn 604 vs 604, worldParticles 284 vs 284, no flip), so the committed data below is that second pass.

## Result

Pixel check (the existing `tools/acgl2-ab-uncapped.ts --frames` proof: one state rendered with `knobs.threeOff` off, then on; 1568x775; `nBig` = pixels more than 8/255 apart). The reference is the acgl2 frame with three still in it, NOT the pure three frame, so the three-off frame is not pixel-measured against pure three:

| scene | tier | three render() calls with three in the frame | pixels differing at all | pixels differing by more than 8/255 | max channel delta | mean abs delta |
|---|---|---|---|---|---|---|
| eastham-square | Classic | 6 | 0 | 0 | 0 | 0 |
| eastham-square | High | 69 | 1213981 | 873954 (71.9%) | 135 | 10.84 |
| inn-a9b4 | Classic | 6 | 0 | 0 | 0 | 0 |
| inn-a9b4 | High | 75 | 1210727 | 799447 (65.8%) | 66 | 10.81 |
| dungeon-1 | High | 24 | 1215167 | 241657 (19.9%) | 115 | 6.69 |

At Classic the three-off frame equals the acgl2 frame with three still in it pixel for pixel (0 pixels differ) in both outdoor scenes. That is a statement about those two frames, not about pure three: it says what the three-off frame loses relative to acgl2-plus-three (including the missing sky gradient, whose absence changes no pixel in those two views), not what it loses relative to three alone, and it holds only for these two views at noon. dungeon-1 was measured at High only (it has no committed Classic scenario; the census runs derive one, the pixel tool does not). At High the frames differ over most of the screen; the census items that explain a High difference are the post chain (bloom, AO, grade: by ruling), the two Eastham objects of item 2 below (Eastham scene only), and whatever the shadow step does. How the difference splits between them is NOT measured (hypothesis: the post chain dominates, because the grade touches every pixel); isolating it needs the same proof with the post effects off, which this task did not run. These runs use the shipped knobs, so the shadow step (`knobs.shadow`, default off) was not on in them.

### What is absent, unexpected, and what is not verified (the next work queue)

Absent, unexpected (measured):

1. **The sky gradient dome, under `?acgl2threeoff=1` alone (every outdoor scene, both tiers: Eastham and the Inn, Classic and High).** With `knobs.sky` at its default (off; `?acgl2sky=1` turns it on) nothing draws the gradient: three's sky pre-pass is gone and the takeover is off (`install.ts:718`, `take = handle.knobs.sky && ...`). The page's own default is the evidence here (`knobs.sky` reads false in the threeoff arm). At Classic the three-off frame equals the acgl2 frame with three in it pixel for pixel in both outdoor scenes, so in those views its absence costs no pixel, but a view with open sky shows the gap; the fix is to make the gradient unconditional under threeOff. The other sky items (sky objects, horizon ring) are drawn on the aggregate `draws` counter.
2. **Two server objects at High in Eastham square: the Eastham building (wcid 475) and a Door (wcid 412).** Three draws them (the object batch, High only); in the threeoff arm (which now gets four times the warm-up frames) and again in the repeated threeoff-last arm the feed declines both as `not-live` (`objectFeed.ts:672`, the host's `placed` / hidden check), yet the `acgl2` and `acgl2-knobs` arms and the `threeoff-knobs` arm draw them. So the decline follows the takeover knobs, not arm order or the first arm's warm-up. Hypothesis, not verified: the interior-cell visibility pass (`ServerObjectManager.updateInteriorVisibility`, `_culledByCell` from `cellDrawn`) answers differently in the three-off frame without the sky / shadow knobs. What it costs on screen is not measured here (the High pixel check cannot separate it).

Not verified (the tool cannot say; none of these is counted as drawn):

3. **Shadows at High (Eastham 218 shadow-map draws in 6 groups, Inn 163).** Three draws none of them in either three-off arm, and #570 has since given the three-off frame a shadow step (`Acgl2ThreeOffDeps.shadow`, `frame.ts:309-310`, called at `frame.ts:399`, installed at `install.ts:740`), gated by `knobs.shadow` (default off, `?acgl2shadow=1`). Whether acgl2 draws the shadow is NOT measurable by this tool: the debug world stats carry no shadow count (partsTested, partsDrawn, cullMs, blocksDrawn, cellsWalked, records, alphaRecords), and the tool-forced `shadow` knob is not evidence. The check that can answer it is the pixel proof with `?acgl2shadow=1` against a three-on shadow frame. Classic has no shadow draws (the effect is off at that tier).
4. **Water**: no three water draw in any of the six views (not exercised), and there is no acgl2 water counter, so a scene with water would also land here (`gfxDebug.info().water` describes three's Enhanced water patch, not an acgl2 draw).
5. **The sky gradient once `knobs.sky` is on**: no acgl2 gradient counter exists. The `unexpected with takeover knobs on` column is 0 because the tool-forced knob makes that verdict not-verified, not because the gradient was seen drawn.

Drawn, with the evidence each rests on: statics on the aggregate `draws` / `partsDrawn` (not per object; dungeon-1 below); server objects per guid by the feed's own stamp (every object three showed in view, except the two in item 2); particles on `acgl2.worldParticles()` above zero (138 to 284 adopted emitters outdoors, 29 in dungeon-1); the post chain is by ruling. Server objects acgl2 did not draw are otherwise `not-live` (the host has them hidden, cell-culled or out of the world), and none of those is one three showed.

dungeon-1: the acgl2 world reports `blocksDrawn 0` and `cellsWalked 0` in both tiers while `draws` and `partsDrawn` are above zero, so "statics drawn" rests on the aggregate counters alone and the run prints a caution. The three side has one `dungeon_stream_*` static group. Treat the dungeon-1 statics verdict as unconfirmed until a per-cell counter backs it (hypothesis: the dungeon draws through a path the world stats do not count).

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

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 1 | 43 | 1 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 1 | 45 | 1 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 13 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |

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
- acgl2 three-off report: stats {"draws":102,"glCalls":329,"programSwitches":2,"textureBinds":22,"triangles":2191,"partsTested":82,"partsDrawn":47,"cullMs":0,"submitMs":0.09999999403953552,"blocksLoaded":66,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":82,"partsDrawn":47,"cullMs":0,"blocksDrawn":0,"cellsWalked":0,"records":88,"alphaRecords":0}
- server objects with a three root (in view or not): 7, acgl2 drew 1, not drawn 6 (item not-live x3, creature not-live x3)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); server_* x7 (144 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- caution: statics are marked drawn on the aggregate acgl2 draws / partsDrawn alone: the acgl2 world reports blocksDrawn + cellsWalked = 0 here, so no terrain block or cell walk backs them
- three-off feed: tracked 2, held 2, drawn 2, refused 0, copies 1, copiesRefused 0, faults 0; declined {"not-live":6}

### dungeon-1 (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 1 | 43 | 1 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 1 | 45 | 1 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 14 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 1 | 4 | 0 | 1 | 0 | 0 | 0 |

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
- acgl2 three-off report: stats {"draws":102,"glCalls":329,"programSwitches":2,"textureBinds":22,"triangles":2155,"partsTested":82,"partsDrawn":47,"cullMs":0.10000000894069672,"submitMs":0.20000000298023224,"blocksLoaded":496,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":82,"partsDrawn":47,"cullMs":0.10000000894069672,"blocksDrawn":0,"cellsWalked":0,"records":88,"alphaRecords":0}
- server objects with a three root (in view or not): 7, acgl2 drew 1, not drawn 6 (creature not-live x3, item not-live x3)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); server_* x7 (144 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- caution: statics are marked drawn on the aggregate acgl2 draws / partsDrawn alone: the acgl2 world reports blocksDrawn + cellsWalked = 0 here, so no terrain block or cell walk backs them
- three-off feed: tracked 2, held 2, drawn 2, refused 0, copies 1, copiesRefused 0, faults 0; declined {"not-live":6}

### eastham-square (classic)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 15 | 296 | 15 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 22 | 93 | 22 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 44 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 2 | 7 | 1 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x5, item: drawn x16, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; staticinst_#_lod1; staticinst_#; sceneryinst_#_lod1. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Door (wcid 412, setup 0x020019ff); Coffer (wcid 145, setup 0x0200007c); Chirurgeon (wcid 639, setup 0x02000290); Food, Garments, Books  (wcid 643, setup 0x02000290); Bowyer  (wcid 638, setup 0x02000290). Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [unexpected: three keeps drawing it with acgl2 on: acgl2 declines it (knobs.sky is false: nothing draws the sky gradient (three's pre-pass is gone and the takeover is off))]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: not exercised (no three draw in this scene), so nothing here is shown clean

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): sky 7 draws / 2 items, statics 296 draws / 15 items, server-objects 111 draws / 8 items, particles 44 draws / 1 items
- acgl2 three-off report: stats {"draws":1008,"glCalls":2338,"programSwitches":9,"textureBinds":153,"triangles":20727,"partsTested":2661,"partsDrawn":604,"cullMs":0.5,"submitMs":0.29999999701976776,"blocksLoaded":121,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":2661,"partsDrawn":604,"cullMs":0.5,"blocksDrawn":43,"cellsWalked":226,"records":938,"alphaRecords":50}
- server objects with a three root (in view or not): 62, acgl2 drew 31, not drawn 31 (item not-live x19, creature not-live x12)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); staticinst_#_lod2 x35 (5 drawables); staticinst_#_lod3 x3 (3 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 32, held 32, drawn 32, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":31}

### eastham-square (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 16 | 479 | 16 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 27 | 109 | 25 | 0 | 2 | 0 | 0 |
| particles and emitters | 1 | 47 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 3 | 27 | 2 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 6 | 218 | 0 | 0 | 0 | 6 | 0 |
| other three-side scene children | 1 | 18 | 0 | 1 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x6, item: absent-unexpected x2, item: drawn x18, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; staticinst_#; sceneryinst_#_lod2; sceneryinst_#. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Door (wcid 412, setup 0x020019ff); Coffer (wcid 145, setup 0x0200007c); Chirurgeon (wcid 639, setup 0x02000290); Food, Garments, Books  (wcid 643, setup 0x02000290); Bowyer  (wcid 638, setup 0x02000290). Not drawn: Eastham (wcid 475, setup 0x020006ed) [unexpected: feed decline: not-live]; Door (wcid 412, setup 0x020019ff) [unexpected: feed decline: not-live]
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects; dw-horizon-ring. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [unexpected: three keeps drawing it with acgl2 on: acgl2 declines it (knobs.sky is false: nothing draws the sky gradient (three's pre-pass is gone and the takeover is off))]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: drawn, e.g. -. Not drawn: shadow-map draws of player [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of wielded [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of server-object [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of cell [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of static [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of other [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]
- other three-side scene children: drawn, e.g. -. Not drawn: post chain full-screen draws (bloom, AO, grade, copy) [ruling: docs/acgl2-dropped-enhanced.md section 1-3: bloom, ambient occlusion and colour grade are dropped (post passes)]

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): shadows 218 draws / 6 items, sky 27 draws / 3 items, statics 479 draws / 16 items, server-objects 117 draws / 8 items, particles 47 draws / 1 items, other 18 draws / 1 items
- acgl2 three-off report: stats {"draws":1997,"glCalls":4374,"programSwitches":12,"textureBinds":184,"triangles":80596,"partsTested":3036,"partsDrawn":1007,"cullMs":1.2999999970197678,"submitMs":0.5,"blocksLoaded":961,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":3036,"partsDrawn":1007,"cullMs":1.2999999970197678,"blocksDrawn":284,"cellsWalked":226,"records":1902,"alphaRecords":52}
- server objects with a three root (in view or not): 62, acgl2 drew 39, not drawn 23 (item not-live x15, creature not-live x8)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); staticinst_#_lod3 x3 (2 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 42, held 42, drawn 40, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":23}

### inn-a9b4 (classic)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 10 | 125 | 10 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 3 | 76 | 3 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 3 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 2 | 7 | 1 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| other three-side scene children | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x1, item: drawn x1, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; staticinst_#; envcell_#; bldginst_#; bldginst_#_lod2. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Chest (wcid 143, setup 0x0200007c); Fispur Ansel the Grocer (wcid 714, setup 0x02000001); the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [unexpected: three keeps drawing it with acgl2 on: acgl2 declines it (knobs.sky is false: nothing draws the sky gradient (three's pre-pass is gone and the takeover is off))]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: not exercised (no three draw in this scene), so nothing here is shown clean
- other three-side scene children: not exercised (no three draw in this scene), so nothing here is shown clean

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): sky 7 draws / 2 items, statics 125 draws / 10 items, particles 3 draws / 1 items, server-objects 76 draws / 4 items
- acgl2 three-off report: stats {"draws":485,"glCalls":1201,"programSwitches":7,"textureBinds":91,"triangles":10129,"partsTested":1484,"partsDrawn":228,"cullMs":0.29999999701976776,"submitMs":0.09999999403953552,"blocksLoaded":121,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":1484,"partsDrawn":228,"cullMs":0.29999999701976776,"blocksDrawn":52,"cellsWalked":173,"records":458,"alphaRecords":12}
- server objects with a three root (in view or not): 79, acgl2 drew 46, not drawn 33 (item not-live x13, creature not-live x20)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); portal_punch x74 (2 drawables); setup_# x163 (48 drawables); staticinst_#_lod1 x77 (9 drawables); staticinst_#_lod2 x50 (11 drawables); bldginst_#_lod1 x90 (11 drawables); sceneryinst_#_lod0 x2 (2 drawables); bldginst_#_lod3 x6 (2 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 47, held 47, drawn 47, refused 0, copies 2, copiesRefused 0, faults 0; declined {"not-live":33}

### inn-a9b4 (high)

Time of day: day (pinned 0.5), three star layer visible nodes 0; the night sky layers are not exercised in this scene.

| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | unexpected with takeover knobs on |
|---|---|---|---|---|---|---|---|
| statics and landblock objects (terrain, cells, buildings, scenery) | 11 | 178 | 11 | 0 | 0 | 0 | 0 |
| server objects (creatures, players, items, held items) | 3 | 76 | 3 | 0 | 0 | 0 | 0 |
| particles and emitters | 1 | 2 | 1 | 0 | 0 | 0 | 0 |
| sky layers | 3 | 14 | 2 | 0 | 1 | 0 | 0 |
| water | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| world markers | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| nameplates and labels | 0 (not exercised) | 0 | 0 | 0 | 0 | 0 | 0 |
| shadows | 6 | 163 | 0 | 0 | 0 | 6 | 0 |
| other three-side scene children | 1 | 18 | 0 | 1 | 0 | 0 | 0 |

Server objects by kind and status: creature: drawn x1, item: drawn x1, player: drawn x1.

- statics and landblock objects (terrain, cells, buildings, scenery): drawn, e.g. terrainpool; portal_punch; sceneryinst_#_lod1; staticinst_#; envcell_#. Not drawn: -
- server objects (creatures, players, items, held items): drawn, e.g. Chest (wcid 143, setup 0x0200007c); Fispur Ansel the Grocer (wcid 714, setup 0x02000001); the local player model. Not drawn: -
- particles and emitters: drawn, e.g. particles_#. Not drawn: -
- sky layers: drawn, e.g. sky_objects; dw-horizon-ring. Not drawn: sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100) [unexpected: three keeps drawing it with acgl2 on: acgl2 declines it (knobs.sky is false: nothing draws the sky gradient (three's pre-pass is gone and the takeover is off))]
- water: not exercised (no three draw in this scene), so nothing here is shown clean
- world markers: not exercised (no three draw in this scene), so nothing here is shown clean
- nameplates and labels: not exercised (no three draw in this scene), so nothing here is shown clean
- shadows: drawn, e.g. -. Not drawn: shadow-map draws of player [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of wielded [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of server-object [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of cell [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of static [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]; shadow-map draws of other [not verified: unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is false; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1)]
- other three-side scene children: drawn, e.g. -. Not drawn: post chain full-screen draws (bloom, AO, grade, copy) [ruling: docs/acgl2-dropped-enhanced.md section 1-3: bloom, ambient occlusion and colour grade are dropped (post passes)]

Three draws counted in the three-off arms (must be 0): threeoff 0, threeoff-knobs 0. Controls: ok.
- three draws by category (frame 0): shadows 163 draws / 6 items, sky 14 draws / 3 items, statics 178 draws / 11 items, particles 2 draws / 1 items, server-objects 76 draws / 4 items, other 18 draws / 1 items
- acgl2 three-off report: stats {"draws":1324,"glCalls":2932,"programSwitches":11,"textureBinds":126,"triangles":61178,"partsTested":1747,"partsDrawn":581,"cullMs":0.6000000089406967,"submitMs":0.29999999701976776,"blocksLoaded":961,"blocksCapacity":2688,"blocksRefused":0,"blocksEvicted":0}; world {"partsTested":1747,"partsDrawn":581,"cullMs":0.6000000089406967,"blocksDrawn":311,"cellsWalked":173,"records":1268,"alphaRecords":20}
- server objects with a three root (in view or not): 79, acgl2 drew 50, not drawn 29 (item not-live x10, creature not-live x19)
- three scene children with visible drawables but no draw this frame (culled, empty or warmup): <Mesh> x1 (1 drawables); quest-marker-warmup x1 (2 drawables); pin-beam-warmup x1 (2 drawables); setup_# x163 (48 drawables); staticinst_#_lod1 x77 (5 drawables); staticinst_#_lod2 x50 (18 drawables); bldginst_#_lod1 x90 (7 drawables); bldginst_#_lod2 x72 (13 drawables); quest-marker x2 (4 drawables)
- special three nodes: Sprite 1 (1 visible; e.g. <Sprite> < pin-beam-warmup)
- three-off feed: tracked 51, held 51, drawn 51, refused 0, copies 3, copiesRefused 0, faults 0; declined {"not-live":29}
