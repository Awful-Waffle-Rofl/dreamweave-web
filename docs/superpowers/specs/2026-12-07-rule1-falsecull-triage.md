# Rule 1 (closed-door, `?doorclose`) census false culls: triage

Date 2026-12-07. Build: origin/main 93b4ab3d (contains #292, aaff2ea8), built as `/home/danie/perf-lab/builds/triage-rule1-93b4ab3d508798c58cd6d8ca69fd8ade1e2d90b3` (`VITE_ACJS_EDITION=dreamweave VITE_ACJS_URL_OVERRIDES=1`, `--param debug=1`). Worktree (detached, untouched source): `/home/danie/repos/dreamweave-web-wt-rule1-triage`. The census gate change that follows from section 3 is branch `perf/rule1-census-allowlist` (draft PR); this file is the evidence its allow-list entries cite (`tools/lib/rule1-residual.ts`).

## Verdict

The 8 false culls are the accepted rule 1 residual class (draws behind a closed opaque door, overdrawn by the door leaf; the only visible pixels are the 1 px rows at the foot of two doors). No room interior becomes visible. Evidence, strongest first:

1. Skipping all the draws rule 1 hides in A reproduces B exactly: 20 of 20 differing pixels, max delta 10/255 (town-40fps). Only two of the 19 hidden draws change any pixel when skipped alone; the other 17, including the cells a9b40143, a9b40168 and a9b40169 and all furniture, change 0 pixels [obs `/home/danie/perf-lab/probes/doorway-cull-ab-2026-12-07T14-26-21-879Z-rule1-diff-town-40fps.json`, key `effects` and `together`].
2. The 20 pixels are two 1 px rows at the bottom of two doors: 15 px at y 167 (top-left origin) x 370-384 at door 7A9B401E (72.4 m), 5 px at y 162 x 512-516 at door 7A9B401A (88.7 m). Same two regions, same counts and same max delta as the owner-accepted record (`/home/danie/perf-lab/probes/rule1-shots/rule1-shots.json`) [obs `/home/danie/perf-lab/probes/rule1-triage-20261207/shots-town-40fps/rule1-shots.json`].
3. Every false draw's footprint at its draw time lies inside the projected box of the door whose gate tagged it (table below) [obs `footprint-town-40fps.json`].

Not verified: the mechanism of the 20 px (sub-pixel gap under the leaf plus MSAA x4 edge blend) is still an inference, as the design doc says (`docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md:133`). Confirming it needs a render with MSAA off or the leaf's world box against the opening's lowest edge. Not done here.

## 1. Sample counts and the cell to door map

**The census has no sample count.** Each draw sits in a `gl.ANY_SAMPLES_PASSED` query (`tools/lib/visibility-census-lib.ts:6`, `:45`) and the record holds only state 1 (a sample passed), 0, -1 or -2 (`:349-353`). A WebGL2 context has no counting query, so "samples per draw" cannot be read from the census, and a per-draw sample-count threshold is not buildable on it. What the census does hold per false draw is "a sample in N of N tagged frames": all 8 were 8 of 8 (`falseFrames` 8, `taggedFrames` 8, `/home/danie/perf-lab/probes/visibility-census-20261207T141952Z.json`, run on this build; the earlier 8f71782d runs give the same set, `...T110225Z.json`, `...T110106Z.json`, `...T110146Z.json`).

As a count proxy I measured the **pixel footprint**: the pixels of the resolved scene target that change when that draw is added to a render truncated after it, rule 1 off (`/home/danie/perf-lab/tmp/triage-rule1/footprint.mts`, a scratch probe, not in the repo). Quantity: changed RGB pixels of the 1256x708 half-float target, 4x MSAA resolved. Not the same as samples.

Census rows are per geometry group (group start in brackets). Gate and door come from `acDebug.doorwayGateDiag()` (`doorBlocked`, `doorRoots`, `cellIds`) at the same pose, `/home/danie/perf-lab/probes/rule1-triage-20261207/map-gates-town-40fps.json`.

| census draw (cell, group start) | frames with a sample | footprint px at draw time, bbox x0-x1 / y0-y1 | gate (dist) and the door that blocks it | door's projected box x / y | pixels changed in the final frame if this draw is skipped |
|---|---|---|---|---|---|
| a9b40143 (0) | 8/8 | 132, 858-873 / 141-151 | gate 12 (108 m), 7A9B4016 (a second, unblocked gate 13 at 110.6 m also lists the cell) | 858-874 / 141-160 | 0 |
| a9b40163 (90) | 8/8 | 25, 508-520 / 161-162 | gate 14 (88.6 m), 7A9B401A | 507-522 / 141-162 | 5 (y 162, x 512-516) |
| a9b40168 (18) | 8/8 | 4, 512-519 / 161 | gate 14, 7A9B401A | same | 0 |
| a9b40169 (18) | 8/8 | 183, 508-520 / 141-159 | gate 14, 7A9B401A | same | 0 |
| a9b40169 (48) | 8/8 | 15, 511-520 / 160-161 | gate 14, 7A9B401A | same | 0 |
| a9b4016a (0) | 8/8 | 519, 361-384 / 140-164 | gates 15 (72.3 m) 7A9B401E and 16 (75.9 m) 7A9B401F, both blocked | 360-387 / 140-168 (401E) | 15 total for the cell mesh (y 167, x 370-384) |
| a9b4016a (90) | 8/8 | 70, 363-384 / 164-167 | same | same | (in the 15) |
| a9b4016a (123) | 8/8 | 41, 363-384 / 165-166 | same | same | (in the 15) |

The skip counts are per cell mesh (the probe hides the whole mesh, all groups): a9b4016a 15, a9b40163 5, a9b40143/40168/40169 0 each. Door 7A9B401F's box (x 410-435) does not contain 4016a's footprint; 7A9B401E's does.

## 2. Door-bottom edge class or room interior

- **Edge class (the 20 px).** The only differing pixels are the single bottom rows: y 167 for 4016a (the footprints of its groups 90 and 123 reach y 164-167, the door box ends at y 168) and y 162 for 40163 (footprint y 161-162, door box ends at y 162). Colours are dark, deltas 4-10/255 (rows in `rule1-shots.json`, `regions[].pixels`). Pictures below.
- **Overdrawn class (the other 17 hidden draws, and the large footprints).** 40143 grp 0 (132 px), 40169 grp 18 (183 px) and 4016a grp 0 (519 px) sit in the body of the door box. They sample at draw time because the cell walls are drawn before the door (a server object clipped to the punch) and before the object batch, so the depth and stencil tests pass at that moment. The door then overdraws them: skipping them changes 0 pixels. Inference from the 0-pixel skip results; I did not read the door's draw index against them.
- **No room interior.** `together.diffPixelsReproducedExactly` is 20 of 20, so no pixel outside the two rows changes with every hidden draw removed. All eight footprints are inside a closed door's projected box.
- **town-noon** gives the same two regions, 15 and 5 px, max delta 8 (`shots-town-noon/rule1-shots.json`). Its rule1-diff run shows 28 px and 118 hidden objects; 8 pixels are the particle noise floor that the design doc already records (line 134), and the scene target's 20 reproduced pixels match. **The noon footprint file is not usable:** consecutive renders differ by about 39,000 px there (shadow cascades or particles change between renders even with the clocks frozen), so footprints and survivors are polluted. Use the 40fps footprint only.

Images (all under `/home/danie/perf-lab/probes/rule1-triage-20261207/`):

- town-40fps: `shots-town-40fps/3-diffmap.png` (A darkened, diff pixels magenta, cyan boxes), `1-A-full.png`, `2-B-full.png`, `4-region-1-crop-12x.png` and `4-region-2-crop-12x.png` (A | B | amplified x20 diff at 12x), `5-region-1-context-3x.png` and `5-region-2-context-3x.png` (200x120 window at 3x, yellow box = the 12x crop). Region 1 = door 7A9B401E, region 2 = door 7A9B401A.
- town-noon: the same file names under `shots-town-noon/`.

## 3. How the census classifies it (applied in `tools/lib/rule1-residual.ts`)

Facts that constrain the design:

- Rule 1 can never pass a draw-time sample oracle: it culls draws behind an opaque door that is drawn later, so every one of them samples. The strict gate (`tools/visibility-census.ts`, exit 5 on any tagged draw with a sample) failed every night while rule 1 was on, whatever the pose. (By construction of rule 1, not a measured claim about other poses.)
- The census already isolates rule 1: the `close` run (`doorclosedry=1` only) holds the rule 1 set; the `query` run (rule 2 only) has 0 false culls (`...T110303Z.json`). A `both` run cannot say which rule tagged a draw.
- A sample-count threshold is not possible (section 1).

What was built:

1. **Pixel A/B bound** (`rule1PixelBound`, run by `tools/probe-doorway-rule1-shots.ts`, which now exits 5 and writes `rule1Bound` into its JSON when it fails): at most 32 differing pixels, max channel delta 12/255, every differing pixel in the bottom rows of a closed door's projected box (GL rows y0-2 to y0+1, within 2 px of its x range; the measured rows are y0 for door 7A9B401E and y0-1 for 7A9B401A). Today: 20 px / 10 at town-40fps, 20 px / 8 at town-noon.
2. **Census allow-list**, scoped to the run where only rule 1 is dry. The scope is read from the live page (the census calls `acDebug.setDoorClose()`, `setDoorwayQuery()` and `setDoorwayFlood()` with no argument, which only report, and records the answer in the census file as `ruleState`): rule 1 on and dry, rule 2 and the flood not dry. The `--param` list is checked as an additional AND (`doorclosedry=1`, `doorwayquerydry` and `doorwayflooddry` not on; the last value of a repeated key wins, as in the URL), so an `AC_URL` that carries its own switches or a repeated key can only tighten the scope. A page that reports nothing is strict. Matching is by (scenario, cell): the `door` column of the allow-list is documentation only, because the draw tag carries no door (a follow-up would write the blocking door into `userData` when tagging): a main-pass env-cell false cull whose (scenario, cell) is listed is excused and printed under its own heading in the log, the summary and the JSON (`falseCullGate`). Listed: a9b40143, a9b40163, a9b40168, a9b40169, a9b4016a for town-40fps and town-noon (town-noon is INFERRED from the 8f71782d `both` run and unconfirmed until a live close-only noon census runs; the night script now runs one). Every other run (any run with rule 2 or the flood dry, so the `both` night run stays strict), scenario, subsystem (server-object parts) and pass (shadow samples) still fails.
3. Not done: making rule 1 keep the cells with a footprint at the door bottom (it would give back savings for 20 px the owner already accepted), and a pixel-survivor test (`footprint` "survives to final" was 0 for all 8, including the two that change 15 and 5 px after skipping, because MSAA edge pixels are re-blended by the later draw; it under-detects).
4. Still to do outside this change: the design doc's safety-oracle section (`2026-12-06-doorway-occlusion-design.md`, line 68 says rule 1 "fails the oracle's own bar", lines 135 and 167 give 36 to 50 draws including NPC parts; this build shows 8 and no NPC parts) should be refreshed, and the night script's census steps are now close-only and query-only at town-40fps and town-noon (the `both` steps are gone), preceded by the pixel A/B probe, whose exit 5 fails the night.

Side observation, unverified beyond this pose: a9b40143 is listed by gate 12 (blocked by 7A9B4016) and by gate 13 (open, no door, 110.6 m). The rule hid the cell anyway and 0 pixels changed, so this pose shows no loss; I did not check other poses where gate 13 is the visible doorway. If rule 1 is hardened further, that is the one place to look (a cell reached by any unblocked gate should be kept; whether `roomRectsFor` at `doorwayFlood.ts:448` already unions that is a read I did not do).

## Method and commands

- Census: `npx tsx tools/visibility-census.ts --scenario town-40fps --frames 8 --fail-on-false-cull --attended --label triage-close-93b4ab3d --param doorclosedry=1 --param debug=1` (exit 5, 31 tagged distinct, 8 false culls) via `/home/danie/perf-lab/tmp/triage-rule1/live.sh` and `chain.sh` (server 3232, Edge profile dw-triage port 9359, takes `flock /tmp/dw-live-stack.lock` itself).
- Pixel probes (`tools/probe-doorway-rule1-shots.ts`, `tools/probe-doorway-rule1-diff.ts`) plus my two scratch probes `map-gates.mts` and `footprint.mts`, run under `flock /tmp/dw-live-stack.lock` after the same preflight.
- Preflight (the `perf-preflight` library, run before the probes): `acclientProcesses` 0, no other bridge session, ports clear. The owner was at the machine (idle 0.3 s, Windows CPU 23-100%), so the default idle minimum (1200 s) skipped; I used idle minimum 0, which is what `--attended` and `PERF_IDLE_MIN_SECS=0` do (acclient, session and port checks all stayed on). If you did not want an owner-present run, say so: it used the GPU for about 12 minutes in total.
- Windows CPU was 96-100% during the first preflight; these are pixel and draw-list measurements, not timings.
- Edge (profile dw-triage) and the 3232 server were stopped by the wrapper's trap (server by PID, Edge by profile name); checked afterwards: ports 3232/9359 free, no dw-triage Edge.
