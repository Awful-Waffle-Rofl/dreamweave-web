# Doorway occlusion (perf-lab candidate doorway-occlusion)

Stacked on the doorway flood (PR #278, branch `perf/doorway-flood`). Two rules, both ON by default in the DreamWeave edition since 2026-12-06 (owner ruling after the night timing, see "Default flip" below; `=0` turns each off on every build), each with a dry mode. They only ever remove draws that the doorway
cull already considers: every existing safety stays (first-draw guard, one-draw hides restored in `afterRender`, `cullHiddenCasters`, release on indoor frames, lights untouched).

| rule | page switch | dry | acDebug |
|---|---|---|---|
| 1. a closed, opaque door blocks its doorway | `?doorclose=0` turns it off | `?doorclosedry=1` | `setDoorClose(on?, dry?)` |
| 2. a doorway the camera cannot see opens nothing | `?doorwayquery=0` turns it off | `?doorwayquerydry=1` | `setDoorwayQuery(on?, dry?, proxy?)` |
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

Result: 741 to 661 draw calls at town-40fps (-80), pixel diff 20 px, max delta 10, all in dark pixels on the door's own rows. NOT diff 0, and the census finds main-pass draws with samples (below). At the time it stayed default off; the owner then accepted this 20 pixel class (see "Rule 1: what is visible past a closed door") and turned it on by default on 2026-12-06.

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

## Review of rule 2 (F1-F9) and what changed

An independent review (head 2e5d45f1) found rule 2 unsafe to rely on because every failure it found is a STALE HIDE, which the static pixel A/B cannot see (it settles the answers at each pose). The rule is now "unknown means open": every way the evidence can be missing, stale or about another view leaves the doorway open. Each row has a test that fails without the fix (mutation-proved by backup copy; `tests/verify-perf-doorway-query.ts`, `-occlusion.ts`).

| finding | fix |
|---|---|
| F1 off-screen doorway keeps its hidden state | `note()` after a gap of one or more updates clears the state; results issued before the gap are dropped (`droppedGap`) |
| F2 answers are 1+ frames old | each query carries the camera pose it was issued at; a zero counts only within 0.5 m and 3 degrees of it (`droppedMoved`), a hidden doorway reopens when the camera leaves the pose of its latest zero (`reopenedMoved`); a latency histogram is in `stats.latency` |
| F3 hidden is sticky when answers stop | a doorway with no answer for MAX_AGE_FRAMES updates reopens (`expired`); a watchdog latches the manager off when 12 queries issued and none answered in 60 updates |
| F4 `release()` left queries on | `release()` turns the manager off; the manager is off while the cull is stood down, so the first update starts clean (the separate first-update reset was redundant and is gone) |
| F5 query slots never freed | the cull forgets the slots (and proxy meshes) of gates that left the registry; the sweep frees what leaves; the unused `DoorwayRectCull.dispose()` was deleted (N4) |
| F6 foreign-query guard | both occlusion targets are checked before a begin, and the begin is confirmed current after it (`skippedForeign`); a begin that did not take is never counted |
| F7 undrawn counted as zero | undrawn is unknown (open) |
| F8 view change | resize, pixel ratio (dynamic resolution), projection (fov or aspect) and a preset change reset every state |
| F9 | an open query left by a draw that threw is ended at the next update; a mesh re-attached to a second key re-points its hooks |
| suspend | entering or leaving a suspension resets the states (a live hide is never frozen across it); a DRY rule keeps its states through entry (`freezeOnSuspend`), because the census reads the dry tags and a dry rule hides nothing |

Every row above now has a test that fails without it (mutation runner `/home/danie/perf-lab/tmp/mut/run.py`), with one stated limit: the two main.ts lines are pinned through the helpers they call (`wireQueryResets`, `applyQuerySuspension`, exported from `doorwayQuery.ts`), not through `main.ts` itself, because a source-scan test is banned by the suite hygiene rule. That `main.ts` calls the helpers is therefore not test-pinned.

### Re-review of 1d2aceeb (N1-N4)

| # | Defect | Fix | Test that fails without it |
|---|---|---|---|
| N1 | the watchdog counted updates since the rule went on, so a quiet field first and a slow first answer latched the manager off for the session | counts updates since the first query was issued | cold entry: 80 empty updates, 12 draws, one unanswered poll, `watchdog` stays false |
| N2 | a dry rule frozen through a suspension, then switched on, kept hidden states nothing polled | `freezeOnSuspend` is a setter; true to false while suspended resets | manager level and cull level |
| N3 | wiring with no failing test | cull `noteProjection` (fov change), cull `freezeOnSuspend` (dry tags survive a suspension), `wireQueryResets`, `applyQuerySuspension` | one each |
| N4 | `DoorwayRectCull.dispose()` had no caller | deleted | not applicable |

### Emerge path (the live evidence for F1-F3), `tools/probe-doorway-moving-ab.ts` `MODE=emerge`, town-40fps

Path: start at S, 166.8 m from a terrain-hidden doorway group (12 of 18 hidden by rule 2), turn 100 degrees away so the punch is off screen (109 frames), turn back, move 9 m up so the line over the terrain is clear, and hold. 246 frames, frozen clocks, reseeded `Math.random`, frame-lockstep passes (rule off, rule on, noise, positive control). Three runs per build.

| build | STALE-HIDE frames | MISSING-INTERIOR frames (limit 8) | first frame back |
|---|---|---|---|
| wip7 (old manager), 3 runs | 2, 2, 2 | 1, 1, 1 | hidden, 93 zeros, line clear |
| wip9 (new manager), 3 runs | 0, 0, 0 | 0, 0, 0 | open, 0 zeros |

Evidence: `/home/danie/perf-lab/probes/doorway-cull-ab-2026-12-06T20-40-42-116Z-emerge-town-40fps.json` (old), `...T20-41-44-517Z...` (new), then old `T20-43-20-127Z`, `T20-45-25-518Z` and new `T20-44-22-124Z`, `T20-46-28-061Z`; logs `/home/danie/perf-lab/tmp/dooroccl-chain13.log` and `dooroccl-chain14.log`. So the path does exercise the old manager's stale hide: the doorway stays hidden on 2 frames with a clear line.

Caveat: the pixel evidence is weak. The doorway is 167 m away, so the interior is a few samples (the positive control differs by 8-10 samples per frame and is detected in 1 frame, and the missing-interior frame on the old manager is 10 samples against a limit of 8). The stale-hide frame count and the `hidden=true` state on the first frame back are the stronger evidence, and they are state observations, not pixels. On the old manager the stale hide lasted 2 frames, which is the latency of the first answer after the doorway returns; that bounds the damage of this particular path, it does not make the defect smaller (a slower first answer would stretch it).

The queries are suspended while another tool wraps the renderer's draw call (the census does), automatically; `?doorwayquerysuspend=1` and `acDebug.setDoorwayQuerySuspend(on)` do it by hand.

### Live evidence for the review follow-up (2026-12-06, build dooroccl-wip9, town-40fps and town-noon)

- Slot hypothesis CONFIRMED on this browser (`tools/probe-occlusion-slot.ts`): a lone begin on either target raises no error and is current on its own target; a begin on the other target while one is active raises INVALID_OPERATION and does not become current, both orders. The two targets are one occlusion slot.
- Census, query rule dry, the manager suspended while the census wraps the renderer: town-40fps 80 tagged draws, 0 false culls, 0 in a main pass, exit 0; town-noon 103 tagged, 0 false culls, 0 in a main pass, 22 kept shadow casters excused, exit 0. No unanswered queries (before: exit 4, 36 never answered).
- Moving-camera per-frame A/B (`tools/probe-doorway-moving-ab.ts`, the game's own frame loop, camera sweeping 70 degrees round trip at 0.4 and 2.5 degrees per frame, query rule on against off, diff masked to the doorway rectangles): 0 missing-interior frames at both speeds, on the old manager (wip7) and the new one (wip9). The rule hid doorways in every frame (up to 12). The positive control (cell geometry skipped) is detected in 168 of 352 frames on the first run and 352 of 352 on the second (max masked diff 33 and 26 samples against limits 24 and 15), so the comparison sees a missing interior but is not strongly sensitive. It did NOT reproduce the review's stale hide on the old manager: the sweep never makes a hidden doorway emerge, so a clean result here is no evidence for that failure; the unit tests carry it.
- Result latency (`stats.latency`, whole session): 10584 results read 1 update after their draw, 18 at 2, none later. The review's guess of 2 or more was wrong for this browser at this frame rate.

## Rule 1: what is visible past a closed door (town-40fps, `tools/probe-doorway-rule1-diff.ts`)

Facts, measured with the rule's hidden draws skipped by draw in A (hiding by `.visible` does not work: the cull rewrites it at every update):

- A-vs-B differs in 20 pixels (scene target and default framebuffer alike). Skipping all 68 draws the rule hides, in A, reproduces B's 20 pixels exactly. Two draws account for all of them: cell wall mesh `envcell_a9b4016a` 15 pixels, `envcell_a9b40163` 5 pixels. The other 66 hidden draws change no pixel when skipped alone, including the other census false-cull cells (a9b40143, a9b40168, a9b40169) and every NPC part: their census samples were overdrawn.
- Last writer in A at those pixels: on the default framebuffer always the full-screen grade pass (a ShaderMaterial), so it says nothing. On the scene target (MSAA x4): the cell wall (a9b4016a, then a9b4016c) writes first, then `dw-objbatch` (an object batch) writes last in both A and B. The batch is the same draw in A and B and only the colour behind its edge samples differs.
- Where: the 15 pixels are one row, y 540, x 370 to 384, inside the screen box of door `server_7a9b401e_Door` (box x 360 to 387, y 540 to 568), on its BOTTOM row (the door's lowest world y). The 5 pixels are y 545, x 512 to 516, one row below the bottom row of door `server_7a9b401a_Door` (box x 507 to 522, y 546 to 568; the box is the projected world box, not the drawn leaf). Nothing at the jambs or the top of any door. The deltas are 4 to 10 of 255, dark.
- Reading, inference not measurement: the interior floor or wall shows through a sub-pixel gap under the leaf at the threshold, at pixels where the MSAA resolve mixes the exterior batch with what lies behind it. It is not a frame gap beside the leaf, a leaf narrower than the opening, or a transom or window (no differing pixel there). Confirming it would take a render with MSAA off, or the leaf's world box against the opening's lowest edge.
- At town-noon the same 20 pixels differ; skipping the hidden draws reproduces them, but hiding any single draw changes 8 default-framebuffer pixels (57 on the scene target), the noise floor of that scene (particles), so only `envcell_a9b4016a` (15 and 16) stands out of it.
- The 50 main-pass false culls of the latest census (wip7, town-40fps) are the 8 cell walls above plus 42 NPC parts of Alfrin and Worcer; the earlier 8-draw figure did not list the NPC parts as false (their sample counts differed between runs). Only the two cell walls above change a pixel.

## Night timing A/B (rule 2 on top of the flood)

`tools/lib/ablations.ts` row `doorway.query`: `perf-ablate --ablate doorway.query`, which opens the page with `?doorwayquery=0` itself (the row's `baseParams`: both rules are on by default, so the base arm must lack the rule it measures) and leaves the flood on in both arms, so the delta is rule 2's own. Apply refuses when the rule is already on in the page, the flood is off or dry, or the watchdog already latched. The control reads the cull's own counts (clipped meshes not hidden) because a `renderBufferDirect` wrapper would suspend the queries and read as no effect. Revert answers `queryStats` (`watchdog`, `suspendedDraws`, `skippedForeign`), which land in each slice's `revertInfo` in `records.json`; the night script (`/home/danie/perf-lab/tmp/queue-candidate-doorquery-ab.sh`, not placed in a queue folder) marks a run invalid when `watchdog` is true or `suspendedDraws` is above 0, and renames its `ablate.json` to `ablate.json.invalid`. Savings read low when the camera moves faster than 0.5 m and 3 degrees per update (every zero is dropped by design).

## Default flip (2026-12-06)

Owner ruling after the night timing (rule 2 -0.60 / -0.50 ms improved, rule 1 -0.40 / -0.50 ms improved, the doorway walk neutral, every run VALID): the doorway flood, rule 1 and rule 2 are ON by default in the DreamWeave edition. `?doorwayflood=0`, `?doorclose=0` and `?doorwayquery=0` turn each off on every build (pinned by `tests/verify-perf-doorway-occlusion.ts`, which reads the three switches the way main.ts does: no URL, each `=0`, the upstream edition). The dry modes, the late proxy (`?doorwayqueryproxy=1`, still off), the acDebug toggles, rule 2's watchdog and the automatic suspension while another tool wraps `renderBufferDirect` are unchanged.

What changed with the default:

- **Ablation rows.** Each of `doorway.flood`, `doorway.query`, `doorway.doorclose` measures the rule against its absence, and every row's base arm holds the OTHER rules it is not measuring off too (review F1: with only `?doorwayflood=0`, rule 2 stayed live in the base arm and turning the flood on turned rule 1 on with it, so the flood row priced three rules). `Ablation.baseParams` names the page switches: `doorway.flood` = `doorwayflood=0&doorwayquery=0&doorclose=0` (the flood alone changes), `doorway.query` = `doorwayquery=0&doorclose=0` and `doorway.doorclose` = `doorclose=0&doorwayquery=0` (the flood stays on in both arms; the other rule is off in both). `perf-ablate` adds them to the session URL (`ablateGameUrl`), and apply REFUSES a base arm where the row's own rule is on ("already on in the base arm") or where a rule it is not measuring is on ("rule N is on in the base arm"). A caller's own `--param` for a key wins. Two rows that need different values of one key cannot share a session (parse error). The fake world of `tests/_harness/perfAblateWorld.ts` now defaults all three rules ON (the shipped page), with rule 2 live without the flood as in `queryRule`, so a row that leaks a rule is visible to the tests; `pageFlagsFor(ablationBaseParams([row]))` builds the page a row opens. The committed night scripts pin old shas and are unaffected.
- **Probes hold what they do not test off (review F3, F4).** `AB=cull`, `AB=casters`, `CONTROL=nulls` (union and flood), `CONTROL=inplace`, `probe-doorway-rule1-diff`, `-rule1-shots`, `-moving-ab` and `-door-swing` hold the flood and the rules that are not the toggle explicitly off (`holdOcclusionOffScript`, `RULE1_SWITCH_JS`, `RULE2_SWITCH_JS`, `DOOR_SWING_SETUP_SCRIPT`), and give every override back at the end; call-log tests pin each, with a source pin that the probe files use the shared fragments.
- **Kill switches (review F5).** `?doorwaycull=0` is the master: the cull stands down (`doorwayCullEnabled`: the page switch AND the acDebug toggle), and with it the doorway walk, rule 1 and rule 2, whatever their own switches or acDebug overrides say; `doorwayFloodOn/doorCloseOn/doorwayQueryOn` also answer false under it. config.json `"doorwayCull": false` (DreamWeave edition only, present only when false; written by `entrypoint.sh` and `tools/lib/web-release.mjs` from an env file that says so, never from an ambient variable) does the same for a whole deployment with no rebuild: `main.ts` hands the loaded config to `setDoorwayCullConfig` right after `setEdition`. Pinned by `tests/verify-perf-doorway-occlusion.ts` and `tests/verify-doorway-cull-config-key.ts`. Per rule, with the master left on: `?doorwayflood=0&doorclose=0&doorwayquery=0` turns the three off but leaves the union cull on; all three are needed, because rule 1 is inert without the flood and rule 2 does not need it. acDebug overrides still beat the per-rule switches by design (the tools rely on it; acDebug is absent on production builds).
- **Draw census.** `tools/draw-census.ts` runs the flood by default; `--no-doorway-flood` is the explicit-off path. `tests/fixtures/draw-census/baseline-a9b4.json` is re-recorded with the flood on (classic@ldd8 430.6 -> 416.3 mean draws) and the previous flood-off numbers live on as `baseline-a9b4-floodoff.json`, checked by `--no-doorway-flood --check` (identical). The two occlusion rules are not modeled in Node (rule 2 needs a GPU query, rule 1 the live door state), so the census baseline is the default as far as Node can run it. `--calibrate` keeps the flood off unless `--doorway-flood` is given: the committed live recording predates the default.
- **Probes.** `AB=defaults` (new): B = the page as it ships (no override anywhere), A = flood and rule 1 explicitly off and rule 2 dry (its queries keep running, hiding nothing); every switch logs the three rules' state and a B that is not the defaults fails. `AB=doorclose|doorquery|flood` now hold the rule(s) not under test off on both sides (otherwise the other default-on rule contaminates the A/B: a first run of these modes after the flip reported "12 gates were dead on side A"). `tools/probe-doorway-defaults.ts` reads the three rules' reported state on a page opened with no doorway switch.

**Merge of #278's fix round (review F2).** `perf/doorway-occlusion` was branched from `perf/doorway-flood` at e289c245, before #278's review fixes, so the first flip shipped the default-on flood WITHOUT the through-hall extension, the facade-hugging guard, the iteration-cap fallback, the `'gate'` scope for object parts and the dry-run caster-kept tag. `origin/perf/doorway-flood` (b942343e) is now merged in (a normal merge commit, c4e65dcf). Conflicts were resolved so both sides stay: rule 1's `entryOnly` seeding in `floodGateCells` stops the walk at the entry cells BEFORE the through-hall leak (a closed door must not leak through a rear portal), `verdict()` takes the same `boolean | 'gate'` scope as `floodMisses()`, so object parts are tested against every room of the gate in both the real and the would-cull pass. #278's dat-backed ray probe (65 gates, 2269 poses, 217k rays) still finds 0 same-gate tagged hits with the rules ON (the test now also runs it with the door and hidden-doorway rules switched on; the census world has no door objects and no query manager, so that variant pins that switching them on adds no tag, and rule 1's and rule 2's effect on real doors and queries is the live census's) and 38 with the F1 rules off. After the merge the census draws one more envcell mesh at heading 6 in every preset (envcell_# 62 -> 63, +1 draw). The flood walk is the only census-visible code that changed, so I take it to be #278's fixes keeping a room the old walk culled (inferred; not traced draw by draw). The flood-on baseline `baseline-a9b4.json` is re-recorded with it, the flood-off baseline's counts are unchanged.

Live check on the merged head, build `dooroccl-flip2` (a production-shaped build from 3d64adbe, no doorway switch in the URL; evidence under `~/perf-lab/probes/`; the flip1 run below is of the head BEFORE the merge and is kept for comparison):

- Sanity (`probe-doorway-defaults`, `doorway-cull-ab-2026-12-07T01-44-47-501Z-defaults-flip2.json`): town-40fps, town-noon and dungeon-1 report flood, rule 1 and rule 2 on, override null, not dry; at the town poses `floodCulled` 48 (flip1: 99), `culled` 75, 7 gates blocked by closed doors, 12 query-hidden, queries answered (watchdog clear); dungeon-1 hides nothing. The merged walk hides about half of what the unfixed one did at these poses: the through-hall extension and the facade guard keep rooms the old walk culled. The night timing behind the flip was taken on a head without #278's fix round (not verified against the night run's recorded sha), so if that holds, the flood's share of the saving is now smaller and has not been re-timed.
- Pixel A/B `AB=defaults`, defaults against flood off, rule 1 off, rule 2 dry (`...T01-48-12-517Z-flip2-defaults.json`): town-40fps 803 -> 715 draw calls (flip1 661) and town-noon 807 -> 719; park yaws 150 to 270 Classic 542 -> 507 ... 486 -> 448; indoor poses identical. The differing pixels with a delta above 1 are rule 1's door-bottom class and nothing else: town 20 px (max delta 10 at 40fps, 8 at noon; y 540 x 370 to 383 and the second row), park yaw 270 15 px at y 531, x 614 to 637 (max delta 14 Classic, 7 High). The park yaw 240 row of flip1 (13 px at y 527) no longer differs. The Classic yaw 180 row fails only on a 3 px same-mode repeat (its A/B diff is 0).
- Through-hall pose (`@teleloc 0xA9B4001F [72.4 157.58 66.1]`, yaws 69.95 and 84.27; `...T01-49-16-342Z-flip2-hall.json`): 481 -> 441 and 435 -> 405 draw calls; the 17 and 3 differing pixels are all a delta of 1, and the 17 at yaw 69.95 sit in the clusters the same-mode repeat (7 px) also differs in (a scene that is not still); nothing missing. Facade-hugging pose (`@teleloc 0xA9B40026 [116.47 137.04 66.1]`, yaw 99.95; `...T01-50-11-640Z-flip2-guard.json`): 716 -> 564, diff 0.
- Census oracle (flood real, rules dry, `visibility-census.ts --fail-on-false-cull`, both towns): NOT RUN on this head. Its preflight skipped every attempt for 40 minutes (`acclient.exe is running (2 processes)`: a retail client was up the whole time, and the preflight has no override on purpose); the run is queued (`/home/danie/perf-lab/tmp/dooroccl-flip2-census.sh`, build `dooroccl-flip2`). The flip1 census numbers below are of the pre-merge walk.

Live check on build `dooroccl-flip1` (production build, no doorway switch in the URL; evidence under `~/perf-lab/probes/`):

- Sanity (`probe-doorway-defaults`, `...T00-44-13-158Z-defaults-flip1.json`): town-40fps, town-noon and dungeon-1 all report flood, rule 1 and rule 2 on, override null, not dry; at the town poses the flood hides 99 meshes, rule 2 has issued and read answers (watchdog clear), 7 gates are blocked by closed doors and 12 are query-hidden; dungeon-1 stands the cull down (nothing hidden).
- Pixel A/B `AB=defaults` (`...T00-47-41-039Z-flip1-defaults.json`): town-40fps 803 -> 661 draw calls and town-noon 807 -> 665; indoor poses identical. The only differing pixels with a delta above 1 are rule 1's: town 20 px (max delta 10 at 40fps, 8 at noon), the same two door-bottom regions as the rule 1 pictures (y 540 x 370 to 383, y 545 x 512 to 516), and at the park poses yaw 240 (13 px, one row at y 527, x 1003 to 1018 and 1025 to 1030) and yaw 270 (15 px, one row at y 531, x 614 to 637; max delta 17 / 14 Classic, 7 High). Attribution by single-rule runs with the other rules held off: `AB=doorclose` (`...T01-04-44-009Z-flip1-doorclose.json`) reproduces exactly those pixels; `AB=doorquery` (`...T01-08-03-758Z-flip1-doorquery.json`) is diff 0 on High and at both town poses; `AB=flood` (`...T01-11-14-774Z-flip1-flood.json`) differs only at a delta of 1, and only on Classic outdoors and at town-noon, where the same-mode repeat differs too (scene noise). The Classic outdoor rows of every run show 1 to 16 px deltas of 1 that move between yaws from run to run (the noise documented 2026-12-03).
- Census oracle with the defaults on and the occlusion rules dry (flood real; `...T004824Z`, `...T004907Z`, `...T004949Z`, `...T005032Z`): rule 2 alone 0 false culls (exit 0). Rule 1 37 main-pass false culls at town-40fps and 36 at town-noon, the known set: 8 env-cell walls (cells a9b40143, a9b40163, a9b40168, a9b40169, a9b4016a) and 28 or 29 NPC parts of Alfrin and Worcer, and no shadow-pass false culls. The false-cull set is the one already analysed under "Rule 1: what is visible past a closed door" (only cells a9b40163 and a9b4016a change a pixel, measured there by skipping each draw); that the other draws are overdrawn here too is inferred from this run's pixel A/B showing no changed pixel beyond the door-bottom rows, not re-measured draw by draw.
