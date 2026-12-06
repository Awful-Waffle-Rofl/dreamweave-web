# Doorway occlusion (perf-lab candidate doorway-occlusion)

Stacked on the doorway flood (PR #278, branch `perf/doorway-flood`). Two rules, both OFF by default, each with a dry mode. They only ever remove draws that the doorway
cull already considers: every existing safety stays (first-draw guard, one-draw hides restored in `afterRender`, `cullHiddenCasters`, release on indoor frames, lights untouched).

| rule | page switch | dry | acDebug |
|---|---|---|---|
| 1. a closed, opaque door blocks its doorway | `?doorclose=1` | `?doorclosedry=1` | `setDoorClose(on?, dry?)` |
| 2. a doorway the camera cannot see opens nothing | `?doorwayquery=1` | `?doorwayquerydry=1` | `setDoorwayQuery(on?, dry?, proxy?)` |
| (experimental) late proxy draw for rule 2 | `?doorwayqueryproxy=1` | | third argument above |

Dry mode computes everything and tags `userData.dwWouldCull` on what the rule would hide; nothing is hidden. A tagged shadow caster also carries `dwWouldCullCasterKept`
(the real cull hands it to the shadow pass), which the census excuses its shadow-pass samples for, never its main-pass ones.

## Rule 2: why 12 punch marks read zero (town-40fps)

Measured with `tools/probe-doorway-gate-diag.ts` (`acDebug.doorwayGateDiag()` + `acDebug.terrainBlocksLine()`), town-40fps and town-noon, identical:

- 18 visible doorway punches, all 18 on screen (NDC rectangle inside [-1,1]) and in front of the camera, view depth 65 to 185 m, far plane 4000. So the zeros are NOT off-screen, NOT behind the eye, NOT beyond the far plane.
- A ray march of the terrain heights from the camera to each doorway centre (1 m steps) finds terrain blocking 12 of the 18 at 24 to 56 percent of the way (11 of them also with the point raised 1.5 m; #4 clears at +1.5 m). The 6 that read nonzero all have a clear line.
- The 12 zero doorways are exactly the 12 the mark draw reads zero (2 consecutive zeros after the first frames; thousands in a row afterwards). The mark pass is the first draw after the terrain, so its depth test sees only terrain: a doorway behind a hill reads zero.

So an occlusion query on the existing mark draw (no extra draw) catches those 12. It is `ANY_SAMPLES_PASSED_CONSERVATIVE`, a ring of 3 per mark mesh, read one or more frames late.

Hysteresis: hidden after 2 consecutive zero results, reopened on the first nonzero one. A mark mesh three did not draw (frustum) counts as zero only when another hooked mesh drew that frame (two updates with no render between them are not evidence; a first version without this check hid every doorway when a debug toggle re-ran the cull twice per render). Every result carries the camera epoch; a cut (3 m or 25 degrees between two updates, a teleport, the rule switching off) clears every state and drops results in flight. Results older than 6 updates are dropped. Only main-camera draws are queried.

Hidden doorway: the erase draw is hidden for that render (restored in `afterRender`), the gate leaves the union and gets no flood seed, so its walls, furniture and parts are culled. The mark draw keeps drawing so the query keeps answering.

### Late proxy (doorways hidden behind buildings), cost against benefit

The mark pass cannot see buildings (they draw later). A late proxy (the doorway polygon redrawn at renderOrder 10000, no colour or depth write, in its own query) also catches a doorway behind a building or fence. Measured at town-40fps (high preset, flood on both sides, `AB=doorquery`, `QUERY_PROXY=0|1`):

| | draw calls A | draw calls B | hidden doorways | pixel diff |
|---|---|---|---|---|
| flood only (no rule) | 741 | | | |
| rule 2, mark query only | 746 | 654 (-92 from its A, -87 from flood only) | 12 | 0 |
| rule 2 + proxy | 759 | 630 (-129 from its A, -111 from flood only) | 14 | 0 |

The proxy costs 18 draws (one per candidate doorway; A 759 vs 741) and hides 2 more doorways worth 42 draws, so the frame ends 24 draw calls below the mark-query-only frame (630 vs 654): 3 percent of the frame's calls, for 18 extra draws and 18 more queries per frame. Marginal; it stays behind `?doorwayqueryproxy=1`, default off, as an experiment. The mark query alone takes 78 percent of what the proxy gets (87 of 111 calls).

Visible pop: none seen in the A/B (diff 0 at the pose), but the reopen is one frame late by construction (the first nonzero result is read a frame after the draw): a doorway that comes out from behind a hill shows its interior one frame late. That frame is a pop in the doorway only, the same kind of lag the flood has after a camera cut. The camera-cut reset removes the long-lived stale hide (the dangerous kind).

## Rule 1: closed doors

A door is paired with the gate whose doorway polygon it stands in: its origin within 0.75 m of the polygon's plane and 1.0 m of its in-plane bounds, and its box (the door's drawn parts, in the root's frame) must cover every polygon vertex (within 0.3 m; measured gap on the Holtburg doors: 0.026 m). Unpaired gates are unchanged. Door state is the motion substate (low 16 bits of the stance: On 0x000b, Off 0x000c) with nothing pending or moving and not Ethereal. Hysteresis: open at the first frame of On or of any swing, closed only after 2 consecutive updates at rest in Off. See-through doors never block: any drawn part material transparent, opacity below 1, alphaTest above 0, alpha-to-coverage, a clip list, or a setup id in `DOOR_SEE_THROUGH_SETUP_IDS` (empty today).

Live swing check (`tools/probe-doorway-door-swing.ts`, door 0x7A9B4003 at Holtburg, every animation frame): blocked before the Use, not blocked from the first frame the animation moved, blocked again 2 frames after the last animation-frame change of the swing shut.

### Deviation from the brief, and what it cost

The brief said a closed door "draws no punch". The punch cannot go: the door is a server object clipped to the punch (stencil Equal), so killing the punch hides the door. The first build kept the punch and the door and culled everything else behind the doorway; a pixel A/B showed 31 to 92 changed pixels (max channel delta up to 51) where the last writer in A is the door's own cell wall: the doorway's reveal and jambs are seen past the leaf's edge at an oblique angle. So the rule now acts through the flood and keeps the cells that open onto the doorway (entry cells: seeded, no portal walked beyond them, `entryOnly`); the rooms beyond are unreached. It is inert without the flood.

Result: 741 to 661 draw calls at town-40fps (-80), pixel diff 20 px, max delta 10, all in dark pixels on the door's own rows. NOT diff 0, and the census finds main-pass draws with samples (below). It therefore stays default off and is not recommended on until that is understood.

## Safety oracle (census, `visibility-census.ts --fail-on-false-cull`, flood on and real, the rule dry, 8 frames)

| scenario | rule | tagged | false culls (main pass / shadow pass) | exit |
|---|---|---|---|---|
| town-40fps | 1 | 80 | 8 / 0 | 5 |
| town-40fps | 2 | 80 | 0 / 0 | 4 (36 census queries never answered) |
| town-40fps | both | 160 | 38 / 0 | 4 |
| town-noon | 1 | 87 | 37 / 7 | 5 |
| town-noon | 2 | 103 | 0 / 22 | 4 |
| town-noon | both | 190 | 48 / 29 | 4 |

- Rule 2 has no main-pass false cull. The 22 shadow-pass samples at town-noon are furniture of terrain-hidden buildings that the real cull hands to the shadow pass (`cullHiddenCasters`); the run predates the `dwWouldCullCasterKept` tag added here, so the census could not excuse them.
- Exit 4 in the query modes: the census wraps every draw in an `ANY_SAMPLES_PASSED` query and my mark draw holds an `ANY_SAMPLES_PASSED_CONSERVATIVE` one; browsers' ANGLE treats the two targets as one occlusion slot (hypothesis, not confirmed), so the census's own queries for those draws never answer. The tagged draws themselves all answered (80 of 80 zero). Pixel A/B is the independent evidence for rule 2 (diff 0).
- Rule 1 main-pass samples (env-cell walls of rooms behind closed doors): a sample count is taken at draw time, not final visibility; the pixel A/B (20 px) says most are overdrawn by the door. Hypothesis, not confirmed. Either way the rule fails the oracle's own bar (every removed draw had 0 samples).

## Pixel A/B (`tools/probe-doorway-cull-ab.ts`, `AB=doorclose|doorquery|occlusion`, `QUERY_PROXY=1`)

Flood on both sides; A = rule off (the query rule runs dry on A so its answers are as old as on B), B = rule on. `QUERY_SETTLE_MS` lets live frames run after each turn so the query answers settle. Results at town-40fps and town-noon (high preset): rule 2 diff 0 (a 2 px max-delta-1 row equals its own repeat noise); rule 1 20 px; both 20 to 28 px, draws 741 to 569 (-172).

Not done: a pixel A/B of the swing frames themselves (the probe cannot trigger a door Use inside its synchronous render loop); the swing is checked at the cull-state level only.
