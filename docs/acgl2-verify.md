# acgl2 verification without three.js

Owner ruling 2026-12-13: three.js is going away, so nothing that verifies acgl2 may use three as its reference. The older tools did (the missing census compared acgl2 with what three draws, and the perf verdict compared it with the three arm); both were removed with the hybrid frame (C0). Two tools here replace those references.

| tool | question | reference |
|---|---|---|
| `tools/acgl2-verify-ab.ts` (`--mode perf`) | is the candidate commit not slower than its parent commit, on CPU, CPU+sync and GPU? | the parent build, measured in the same job |
| `tools/acgl2-verify-ab.ts` (`--mode pixels`) | a GALLERY, not a verdict: the parent's, the candidate's and a diff image of the same frames. It sets the exit code only when its positive control is blind (exit 3); the shares themselves never do unless `--max-share` is given (an A/A run of identical trees differs on every view) | the parent build's frames |
| `tools/acgl2-object-census.ts` | does acgl2 draw every object the host says is live, in range and in the frustum? | the host's own object records and a plain frustum test |

Both run acgl2 alone: it is the only renderer and three renders nothing, so there is no switch to set and no three arm in either.

## 1. Parent against candidate (`acgl2-verify-ab`)

### How two builds run in one job

Two Vite dev servers on two ports, one per tree. The wrapper `tools/acgl2-verify-ab.sh` serves THIS tree (the candidate, the sim job's own source) and a second tree of the parent commit, and exports `AC_BASE_PARENT` / `AC_BASE_CANDIDATE`. The parent tree is unpacked into a fresh `mktemp` directory (never into the repo) and gets its own `npm ci`: `node_modules` is never shared between trees, because the `@ac/*` workspaces would resolve to the wrong tree. Two prebuilt bundles were the other option and are not simpler: a production bundle needs the same `npm ci` plus a `vite build`, and the dev server is the build every other acgl2 tool measures.

The parent tree, first match wins: `--parent-dir <dir>`; a staged `ab-parent.tgz`; `--parent <rev>` through `git archive` of this tree's `.git`. A job on another PC has no `.git` (the sim sync sends only files), so stage the parent first. `ab-parent.tgz` and `ab-parent.sha` are gitignored and a `--source worktree:` sync does not carry them (sim job 20261214065132-10a2d2 exited 2, "need --parent"), so the job's source is a scratch commit that force-adds both files, never pushed:

```
bash tools/acgl2-verify-stage.sh origin/acgl2          # writes ab-parent.tgz and ab-parent.sha into the worktree root
export GIT_INDEX_FILE=$(mktemp -u); git read-tree HEAD; git add -f ab-parent.tgz ab-parent.sha
SCRATCH=$(git commit-tree "$(git write-tree)" -p HEAD -m "scratch: staged parent (never pushed)"); unset GIT_INDEX_FILE
sim submit --class batch --no-page --account simb01 --account simb02 --mem 5 --budget 60m \
  --source commit:$SCRATCH --repo dreamweave-web --pull runs-acgl2 --label verify-eastham \
  -- bash tools/acgl2-verify-ab.sh --parent "$(cat ab-parent.sha)" -- --mode perf --scenario eastham-square --label verify-eastham
rm ab-parent.tgz ab-parent.sha                         # after the job ended
```

When both are present and `--parent` is given, the wrapper checks that `--parent` resolves to the sha in `ab-parent.sha` and exits 2 when it does not (with no `.git` on the job's PC, pass `--parent` as the full sha: a name cannot be resolved there). `--mode` defaults to `perf`; `--mode both` or `pixels` adds the gallery.

`--machine midrange1` is allowed for this perf A/B and for nothing else. The job's `--budget` is the hard ceiling; the tool's own `--budget-min` (default 50) is checked between chunks and the run ends exit 3 when it passes.

### Perf: interleaved, paired, crossed over

Perf needs TWO accounts (`--account` twice: `AC_ACCOUNT` and `AC_ACCOUNT_2`). One page logs in per build, in one browser, and the chunks alternate between the pages: each rep measures the parent chunk and the candidate chunk back to back, the order alternating by rep (the Williams square for two arms, `repOrder`). The measured page is brought to the front before each chunk (`front()`). Whether the page left behind then stops running its own game loop is NOT confirmed: the first A/A demo logged neither page's visibility state, so treat the idle page as possibly still running and rely on the crossover and the paired deltas, not on that isolation.

A chunk is the existing one (`chunkTaskJs`, arm `acgl2-threeoff`): `warm` unmeasured frames, then `chunk` frames of the game loop's own frame back to back in one synchronous page task, with the clock, `Math.random` and the camera held, timing each frame twice: CPU (the loop returned) and total (after a 1x1 `readPixels`, which cannot return before the frame is finished). The same page-task string runs in both builds, so the measurement code is identical; only the build under it differs.

Two pages are never identical (two logins, and each character stands in the other's view), so a one-round run folds that difference into the delta. `--rounds 2` (the default) swaps which page hosts which build after the first half, and the page difference cancels in the mean over all reps. The unit test `a page that is 0.4 ms slower fails a one-round run of identical builds ... and passes the two-round crossover` pins this.

The estimator is crossover-aware (`crossoverEstimate`): the reps are grouped by round, the estimate is the mean of the round means (the page offset enters the two rounds with opposite signs and cancels), and its standard error comes from the WITHIN-round variances only: `se^2 = (se0^2 + se1^2) / 4` with Welch-Satterthwaite degrees of freedom. Pooling every rep into one sample (the earlier estimator) counted the page offset as noise.

The two-round estimate ASSUMES the page offset is the same in both rounds. Each round is a fresh login, so the offsets are really `e0` and `e1`, and the bias `(e0 - e1) / 2` stays in the mean unmodelled. The tool therefore prints the round means (`m0 / m1 ...`) per column and saves them in `verify-perf.json` (`verdict.columns[].roundMeans`): round means that differ from each other by more than the offset you expect, or any doubt, say the offset moved between logins: use `--rounds` 8 or more (4 and 6 are refused). `--rounds N` (1, 2, or an even N from 8 to 12; default 2; 4 and 6 are refused, see the false-FAIL table in section 1) runs N rounds, a fresh login per round, the builds swapping pages every round. From N = 4 (the tool allows 8 and up) the rounds of one parity carry the offset with the same sign, so the between-round variance inside each parity class measures the offset's login-to-login spread, and the standard error becomes `(v_even / n_even + v_odd / n_odd) / 4` with Welch df whenever that is wider than the within-round one (`seBasis` in the table says which was used). The cost is two more logins per extra round; the seeded false-FAIL numbers below are for the two-round estimate.

Columns, each the paired per-rep delta `candidate - parent` of the chunk means:

| column | what it is |
|---|---|
| cpu | the game loop returned |
| total | CPU+sync: the frame finished on the GPU |
| gpu | `total - cpu` per frame: the time the frame still ran after the CPU was done. A proxy (there is no timer query), good for a GPU-side regression, blind to one that hides inside the CPU time |

Verdict: a column passes when its one-sided 95% upper bound `mean + t95(df) * se` (the crossover estimate above, `t95` from the acgl2 verdict's own `tCritical95`) is at most its tolerance (`--tolerance-ms`, default 0.3 ms; `--tolerance-cpu-ms`, `--tolerance-total-ms`, `--tolerance-gpu-ms` override one). The three-vs-acgl2 rule asks "strictly faster"; this one asks "not slower beyond a tolerance". Fewer than 6 paired reps, a round with fewer than 2, a missing arm or a non-finite timing is NOT JUDGED (exit 3), never a pass. Output: `<runs-dir>/<label>/verify-perf.json` (every chunk) and the table on stdout.

#### False-FAIL rate of identical builds, and how the defaults were sized

The first A/A demo (identical trees) measured per-rep delta sds, pooled over both rounds, of 0.326 ms cpu, 0.733 total and 0.458 gpu. The pooled sd includes the page offset, so each is an upper bound on the within-round sd the estimator uses. With a mean of 0 an identical pair fails a column when `t * se > tolerance - mean`, i.e. with probability about `P(Z > tolerance / se - t)`, where `se = sd / sqrt(reps)` (normal approximation, t95 = 1.66 at 96 reps and 1.68 at 48; a family of three columns fails when any does, about the sum of the three):

| reps | tolerance | cpu se / false-FAIL | total se / false-FAIL | gpu se / false-FAIL |
|---|---|---|---|---|
| 48 (the old default), pooled | 0.2 | 0.047 / 0.5% | 0.106 / 42% | 0.066 / 9% |
| 96 | 0.2 | 0.033 / under 0.1% | 0.075 / 16% | 0.047 / 0.4% |
| 96 (default) | 0.3 | 0.033 / under 0.1% | 0.075 / 1% | 0.047 / under 0.1% |

The 48-rep row is the first demo's rule (the `total` column's 42% is the "about 40%" the review measured). The default is 96 reps at 0.3 ms, which puts the noisiest column at about 1%, under the 5% target. `tests/verify-acgl2-verify-ab.ts` simulates 2000 seeded trials of identical builds with exactly those sds (plus a 0.4 ms page offset between the rounds) and asserts a false-FAIL rate of at most 10% (measured well under 5%), and a control that the old rule fails over a quarter of the trials. The price is resolution: a column cannot see a regression much under 0.3 ms, and 96 reps is about twice the run time (`--budget-min` default 50). Re-measured: the second A/A demo (96 reps, defaults, identical trees, same machine) PASSED with within-round sds of 0.390 cpu, 0.623 total and 0.323 gpu (means -0.066 / -0.151 / -0.085, upper95 +0.000 / -0.046 / -0.031 against 0.3). With those sds the normal approximation puts the total column's false-FAIL at about 0.1% (se 0.064, `0.3 / 0.064 - 1.66 = 3.1` standard errors), so the defaults hold; one pass is not a rate, the seeded test is the rate.

False-FAIL of identical builds at more rounds (seeded, 2000 trials per cell, 96 reps split over the rounds, tolerance 0.3 ms, the demo's per-rep spreads, a 0.4 ms page offset that changes sign each round; `tests/verify-acgl2-verify-ab.ts`, "the false-FAIL rate of identical builds at --rounds"). "Login spread" is a per-login change of the page offset with sd 0.2 ms, so the offsets of two logins are not equal; gpu carries none of the offset.

| rounds | no login spread | login spread sd 0.2 ms |
|---|---|---|
| 2 (default) | 1.2% | 13.8% |
| 4 | 42.8% | 88.7% |
| 6 | 11.9% | 41.0% |
| 8 | 4.9% | 24.0% |
| 12 (probe, not pinned) | 2.3% | 10.8% |

Reading: the between-round variance of one parity class rests on the round means of 2 (at 4 rounds) or 3 (at 6) logins, so its estimate is very noisy and the wider-of-two rule takes the noisy high values. `--rounds 4` and `--rounds 6` therefore FAIL identical builds far more often than the target 5% even when the offset is the same in every login, and the tool REFUSES them (`--rounds` is 1, 2, or an even number from 8 to 12; owner ruling 2026-12-14, no estimator rewrite). 8 is the smallest count whose false-FAIL is near 5% when the offset is stable. When the offset really moves by 0.2 ms between logins, no count up to 12 gets under 10% at 0.3 ms: a bound that wide cannot be had with this budget, and the tolerance or the reps per round must grow. A real +0.5 ms regression still fails every one of 100 trials at 6 and 8 rounds with the login spread.


### Pixels: identical frames (superseded: see section 3)

Section 3 replaces the byte compare below with a per-pixel threshold, a share and a gallery; the text here describes the controls it kept.

One account, one build after the other (two characters at one spot would see each other). For each scene and each of `--views` yaw angles (`acDebug.setPlayerYaw`, `--hold-ms` for the camera to settle) the page task renders ONE frozen frame of the `acgl2-threeoff` frame (clock and `Math.random` pinned, camera pinned; `chunkTaskJs` with `capture: true`) and reads the whole drawing buffer back. Before the first capture of every page the tool pins the world look (`pinWorldLook`: `freezeTimeOfDay(0.5)` twice, weather off, day group `Sunny`). Without the pin the first A/A demo (the same tree against itself) differed on 4 of 4 views, on the whole ground and on the lit player, because two logins get different times of day and weather. The tool compares parent and candidate byte for byte (any of the four bytes of a pixel counts it). Controls:

- determinism: the page renders the frozen state twice and the two reads must be byte-identical (`same`), or the view is untrusted;
- positive control: the parent's first view is captured again a fixed 0.2 rad round (not a view step: with `--views 1` the step is a whole sweep); it must differ from the first, or the gallery is marked blind. (Section 3: the control is thresholded and needs a share above a floor, not any byte difference.)

Section 3 replaces the byte compare with a per-pixel threshold, a share and an always-written gallery (`pixels-<scene>-view<N>-{parent,candidate,diff}.png` and `index.html`). A cross-renderer pair is a gallery and sets no exit code, except a blind positive control (exit 3); a same-renderer pair is judged only when `--max-share` is given (section 3; the calibrated default gate is off), and only that gate can set exit 4 from pixels. A blind positive control sets exit 3 whatever the share setting. Output: `verify-pixels.json` (counts only, no pixel data).

### Limits

- The crossover assumes equal offsets in both rounds at the default `--rounds 2` (see the round means above); use more rounds when the printed round means differ from each other by more than the offset you expect, or when in any doubt (two rounds cannot separate the delta from the offset). `--rounds 4` and `--rounds 6` are refused (their identical-build false-FAIL rate is 42.8% and 11.9%, section 1); `--rounds 8` is the first count near the target.

- A/A demo (the same tree against `origin/acgl2` at 95ea11c5, one machine, two accounts, eastham-square frozen). Perf at 24 reps (default then) FAILED an identical pair: cpu mean +0.121 ms, sd 0.340, upper95 +0.240 against the 0.2 tolerance; total upper95 +0.458; gpu +0.237. At 48 reps it passed: cpu +0.009 (sd 0.326, upper95 +0.088), total -0.043 (sd 0.733, upper95 +0.135), gpu -0.052 (sd 0.458, upper95 +0.059). The 48-rep pass was one lucky draw, not a rule: the review measured that the pooled estimator false-FAILs an identical pair about 40% of the time at 48 reps (the table under Perf). The defaults now come from that sizing, not from this one pass.
- The first A/A pixel runs (the same tree against itself, two logins) differed on every view by byte equality: 89k to 152k pixels, max channel delta 149 to 176. Section 3 finds the sources and replaces byte equality with a threshold; read it before trusting any pixel verdict.
- The two builds log in separately, so server-driven state (a wandering creature) can differ between them. The within-page determinism control cannot see that. An identical-build A/A run is the control for it: run parent against the same tree once on a scene before trusting a "differs" on that scene.
- The pixel twin proves identical frames only for scenes and yaws that were captured; it is not a proof for every state.
- The GPU column is a proxy. The cross-job drift on the shared sim machines (up to 27%, `docs/acgl2-frame-cost.md`) is why both builds run in ONE job, interleaved; nothing here makes two separate jobs comparable.
- `chunkTaskJs` comes from THIS tree and runs in both pages, so a parent page that has no game-loop hook is not measured silently: the chunk fails (`no game loop hook`). There is no enabled-acgl2 proof any more: the chunk sets no switch and reads no acgl2 state, it times the page's own frame.

## 2. The acgl2-only object census (`acgl2-object-census`)

```
bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-object-census.ts --scenario eastham-square --preset high --label census-eastham
```

The page task runs `warm` frames with acgl2 on and the feed's why-trace on, then reads, per server object from `__ac.serverObjectManager`: the record's position in render axes, `physicsState`, `setupId`, holder, the host's liveness (`lostCell` / `outOfWorld`), the feed's verdict (the object record's `drawnFrame` stamp and `whyOf`), and the world camera's view and projection matrices. The node side tests each position against the camera (a plain clip-space test: x and y within the NDC box, depth within near..far; `edge` = within `--edge-margin`, default 0.1, of a side, not judged because the object's box may straddle it) and judges, in order:

1. drawn stamp: `drawn`;
2. expected reasons: `NoDraw` (physics state 0x20), no setup model, not live, held item (judged by its holder, see below), outside the frustum (`outside`, `behind`, `beyond-far`, optionally `--range-m`), on the frustum edge, culled by an INTERIOR cell (env cell 0x100 and above: the feed declines it as `cell-not-held` / `cell-unknown`, or the offscreen decision holds an interior-cell root). A cell decline on an exterior object (a land cell, or no cell on the record) excuses nothing: it is MISSING;
3. anything else is `MISSING`, with the feed's decline name.

An in-frustum land-cell root that the offscreen decision holds is MISSING, not excused: the plain test says it is on screen. A held item whose holder is drawn is drawn only with its OWN drawn stamp (or its own NoDraw / no-setup / not-live excuse); the holder alone does not draw it. `judged` counts only drawn or MISSING objects in the frustum (not the own character); objects an interior cell explains are reported on their own `culled by an interior cell` line. Exit 0 pass, 4 a MISSING object, 3 a control failed: acgl2 not enabled, camera unreadable or not finite, feed silent, fewer than `--min-judged` (default 1) objects judged, no object other than the own character with a drawn stamp, or `feed.drawn` 0: a feed that drew nothing never passes. Output `object-census.json`.

Exterior scenes only: when the own player's env cell is 0x100 or above the census exits 3 ("interior scene: not judged", never 4), whatever it found, because a MISSING row there is a finding about the test and not about the feed (`tests/verify-acgl2-object-census.ts`). The frustum test is geometric and knows nothing about walls, so an object in another room of the building the player stands in can be in the frustum and still be correctly absent (the feed declines it, `not-live`, because the cell flood does not reach it). Live, inside the Holtburg inn (`inn-a9b4`, interior cell 0xA9B4016A): 82 objects, 50 drawn, 24 expected-absent, 8 MISSING, every one of the 8 an interior-cell object (cells 0x121 to 0x12e, one with no cell) in the frustum, declined `not-live` with the offscreen hold off: false MISSINGs, exit 4. The census reads each object's cell from the host record (`objCellId`), so the cell is present for these and `cell-unknown` declines are judged by it; the interior excuse is not extended to `not-live`, because telling a wall-occluded object from a lost one needs the player's own cell flood, which the census does not have. A dungeon scenario (`dungeon-1`, 7 objects, none in the frustum) exits 3 (nothing judged), as designed. Run the census on exterior scenes (eastham-square: 65 objects, 0 MISSING); a MISSING row prints its cell and offscreen hold so an interior false positive can be recognised. Held items on eastham: no row reads "held: the feed posed the item's own root" (two in-frustum held items were excused as `not live`, one was outside the frustum), so the own-stamp rule produced no drawn held row there.

Three-coupled reads. The census is three-free in what it asks (host records and a plain frustum test), but the page task still reads three-owned shapes, and each is a seam to retarget when three leaves: the object's env cell for the interior test (read from the host record's own `objCellId` first, which is three-free, and only then from `root.userData.objCellId`, a three Object3D field) and `sceneManager.camera.matrixWorldInverse` / `projectionMatrix` (the world camera's matrices). The drawn stamp is the record's `drawnFrame` (the highest one over the object records and the self record is the frame the feed last posed), not a three field. The census breaks loudly if one goes (no stamp: nothing drawn, exit 3; no matrices: exit 3), it does not pass silently.

The camera matrices are read from the host camera (`sceneManager.camera`), which `@ac/world-geom` `cameraMatrices` builds bit for bit (`SceneManager.ts` uses `worldCameraLens`); the unit tests build theirs with `cameraProjectionInto` / `cameraViewMatrixInto`. When the three camera object goes away the page task reads the same matrices from wherever the host keeps them.

Redaction (anything written to disk): a player object's guid and name become `player#N` / `<player N>` (numbered by guid order), the own character `<own-player>`; no account name, no URL, no credential. `tests/verify-acgl2-object-census.ts` pins that none of those strings reach the saved JSON.

Limits: the frustum test uses the record's origin, not the object's box, so an object whose origin is just off screen is `outside` although part of it shows (the missed-draw case is judged only for origins inside the NDC box less the edge margin: never a false MISSING, possibly a missed one). The census says whether acgl2 posed the root, not that the pixels are right; the pixel twin and the pixel checks of `acgl2-missing-census.md` cover that.

## 3. Milestone comparison against the pinned three.js client (`--parent-driver three`)

Regressions between cutover PRs are caught at milestones, by comparing an acgl2 build with the last three-rendered client: dreamweave-web `fdf0e334`, the last main commit merged into `acgl2` (same game code, three draws). The reference is a build, so it is served like any parent: `bash tools/acgl2-verify-stage.sh fdf0e334` writes `ab-parent.tgz` (it is a `git archive`, no three.js code of acgl2's is involved), and the job gets its own `npm ci` there.

```
sim submit --class batch --no-page --account simb01 --account simb02 --machine midrange1 --mem 5 --budget 80m \
  --source worktree:<abs worktree path> --repo dreamweave-web --pull runs-acgl2 --label ref-eastham \
  -- bash -c 'timeout -k 30 4800 bash tools/acgl2-verify-ab.sh -- --mode both --pin-clock --parent-driver three --scenario eastham-square --budget-min 55 --label ref-eastham; r=$?; echo V_EXIT=$r; exit $r'
```

A sim job on `--source worktree:` needs `node_modules` in that worktree (`npm ci` there first), and the worktree is synced when the job is granted: do not edit it while the job runs. `ACGL2_VERIFY_CANDIDATE_SHA=<sha>` in the command names the candidate commit in the output when the tree has no `.git`.

### The per-build driver

`--parent-driver three|acgl2` and `--candidate-driver` (default acgl2 for both) say which renderer family each build is. They are LABELS: every build is timed and captured through the same plain page frame (the one `acgl2-threeoff` arm of `chunkTaskJs`, which sets no switch and asks for no acgl2 handle), so the pre-acgl2 reference build (`fdf0e334`, three-rendered, no acgl2 at all) runs the same chunk as an acgl2 build. A label is also a claim about the page, and the tool checks it twice. At page open (`driverReadiness`): an acgl2 build must have built acgl2, and a build labelled `three` must have none (`prebuildAcgl2` must say `skipped`), else the run is refused ("labelled three but the page has acgl2"). After every perf chunk of an acgl2-labelled build the page's `acDebug.acgl2Info()` is read, and a failure, an unbuilt or a disabled acgl2 stops the run ("acgl2 failed during sampling"): a failed acgl2 leaves a blank world whose frames are cheap clears, and timing it would certify a blank candidate as fast. A page without `acgl2Info` is not asked. The labels decide what the output is: drivers that differ make perf a milestone reference and pixels a gallery. The page-open step still waits for an acgl2 build to finish building acgl2 (`prebuildAcgl2` must say `built`, a readiness wait and not a proof of the frame); the reference build has nothing to build. `tests/verify-acgl2-reference.ts` runs the real chunk string over a fake page in `node:vm` (with and without an acgl2 handle, and with the retired switch present on the page) to pin that nothing is switched.

### Perf: a milestone reference, not a verdict

When the two drivers differ the perf output is a **milestone reference** table, never pass or fail: candidate minus reference per rep for CPU, CPU+sync and GPU (CPU+sync - CPU), the two arm means, and the two-sided 95% Student-t interval of the mean paired delta (`referenceReport`). Exit 0 when judged (6 or more paired reps, both arms present, finite timings), 3 otherwise. The crossover (builds swap pages after the first half) and the interleaving are unchanged. The perf gate is CPU AND GPU: read both columns. Read the deltas with the gallery: they include features the candidate does not yet draw (character shadow, cloud differences), so they are not a like-for-like cost of the same picture (the tool prints this under the table, `REFERENCE_CAVEAT`). Two builds of one driver keep the not-worse verdict of section 1.

### Pixels: a per-pixel threshold, a share, a gallery

Byte equality is replaced for every pixel comparison. A pixel counts when its largest RGBA channel delta exceeds `--pixel-threshold` (default 16 of 255). Per view the output has the share of pixels over it, their count, the box, the largest delta and a count curve over 0, 4, 8, 16, 32, 64. A gallery is ALWAYS written to `<runs-dir>/<label>/`: for every view `pixels-<scene>-view<N>-{parent,candidate,diff}.png` (parent = the reference side; diff: red over the threshold, dim yellow for a smaller nonzero delta, the dimmed candidate elsewhere) and `index.html` with the three images and the numbers per view (relative links only; open it from the pulled artifacts). The positive control stays, but thresholded: the reference's first view captured again a fixed 0.2 rad round is diffed at `--pixel-threshold`, and its share over the threshold must be at least `CONTROL_FLOOR_SHARE` (10%, its own pinned constant; the live control read 68.3%), or the comparison is blind: exit 3, whatever the share setting (with no `--max-share` and for a cross-renderer pair too; `pixelFold`). A byte-level control cannot fail: two captures of one login already differ in tens of thousands of pixels by a few counts, so any nudge looked "observed" (`tests/verify-acgl2-reference.ts` pins it with a yaw that does nothing plus sub-threshold noise).

`--max-share F` turns the share into a verdict (a trusted view over F is exit 4, decided before untrusted views, which give 3) for a SAME-renderer pair. There is NO default share gate (`DEFAULT_SHARE_GATE` is false): without `--max-share` the pixel step writes the gallery and the shares as report-only and the exit code is unchanged except for a blind positive control (exit 3); the default share gate returns once the sky is pinned; C4 (sky record) owns that. The calibrated constants `CALIBRATED_MAX_SHARE` (PROVISIONAL, see below), `CALIBRATION_SCOPE` (the scene `eastham-square`, `--pixel-threshold 16`, `--settle-s` of at least 30, `--pin-clock` on, a 1568x775 frame) and the scope check stay in code, unused by default; `--max-share F` is the only way to a verdict meanwhile (the positive control has its own pinned floor, `CONTROL_FLOOR_SHARE`). A cross-renderer pair (acgl2 and three do not shade identically) has no gate: the share is reported, the exit code is unchanged (a blind positive control still exits 3), and `--max-share` is ignored. A view is untrusted when its determinism control fails: the two consecutive renders of one frozen state differ over the threshold in more than `--repeat-share` (default 0.05%) of the frame, counted in the page.

### Where the A/A pixel noise comes from, and what is pinned

`--mode noise` runs one login per build and reports pixel differences between captures of the SAME login (so no login difference is in them): in one task, the same frozen state rendered with the clock shifted by two minutes and with a different `Math.random` seed, and across captures at fixed gaps. Measured (sim, eastham-square, 1568x775, threshold 16):

| comparison | three reference | acgl2 candidate |
|---|---|---|
| clock shifted, same task | 0 px | 0 px |
| Math.random reseeded, same task | 0 px | 0 px |
| first pair after login, 5 s apart (default pins) | 4677 over 16 (398914 differ at all, box = the whole frame) | 2381 (302328) |
| settled pair, 5 s apart (35 s after the first) | 3550 (50284) | 1507 (16873) |
| settled pair, clock and Date pinned | 3073 (49356) | 669 (10021) |

So: (1) nothing is read from the clock or `Math.random` during `sm.render()` (a shifted clock and a reseeded `Math.random` change 0 px in both builds), so those pins change little; `--pin-clock` stays available (it pins `performance.now` and `Date.now` to constants in the capture task) and was used for the runs below. (2) The first captures after login differ over the whole frame, the signature of streaming (textures and models still arriving): the pixel path now waits `--settle-s` (default 30) after the world look is pinned and visits every yaw once (2 s each) before capturing. (3) What remains in the settled pairs is the player character: its skin shows as speckle with red outlines on the arms and the held item (the pose differs between captures; the ground, buildings and sky are static), plus, in the three reference only, a ground patch round the character's feet. The diff images of the probe show this (`noise-<build>-*-diff.png`). The pose is not pinned: no debug call freezes the player's animation, and hiding the player would drop the most important object from the comparison. The residual is measured instead.

A/A residual with the pins (settle 30 s, yaw preload, `--pin-clock`, threshold 16, two logins of the same tree, six yaws, player in the frame). acgl2 against itself, four login pairs (24 views), share of the frame over the threshold per view: pair 1 0.144, 0.174, 0.214, 0.207, 0.232, 0.187%; pair 2 0.236, 0.304, 0.353, 0.047, 0.364, 0.088%; pair 3 0.113, 0.329, 0.183, 0.065, 0.187, 0.196%; pair 4 0.354, 0.199, 0.300, 0.116, 0.046, 0.093%; 0 untrusted views, pooled max 0.364%. The first pair alone (max 0.232%) had suggested 0.3%, and the next three pairs crossed it in 5 views, one or more in each of the three: one login pair is not a calibration, which is why the constant is provisional. The three reference against itself, ONE pair: 0.212, 0.276, 0.232, 0.344, 0.042, 0.430% (the run predates the threshold-based determinism control, so 2 views were marked untrusted; the shares are valid). The allowed shares are `CALIBRATED_MAX_SHARE` in `tools/lib/acgl2-reference-lib.ts`: 0.5% for two acgl2 builds (the pooled max of 4 pairs, 0.364%, with a margin of about a third), 0.6% for two three builds (ONE pair behind it, max 0.430%: treat as a placeholder). BOTH ARE PROVISIONAL (`CALIBRATION_RUNS` records how many pairs back each; the tool prints it with the gate). They hold only inside `CALIBRATION_SCOPE` (scene, threshold, settle, `--pin-clock`, frame size, a character standing in view); outside it the run is gallery only. Recalibrate with more A/A runs (`--parent-is-candidate` or `--candidate-is-parent`) when any of those change.

**The acgl2 constant was measured on acgl2 `95ea11c5` and does NOT hold on current origin/acgl2, which is why the default share gate is off (the default share gate returns once the sky is pinned; C4 owns that).** A fifth A/A pair (sim job 20261214030149-7b150d, this tool at the head that contains `origin/acgl2` `1b81586b`, same settings) put 1.29, 6.36, 9.17, 9.76, 10.44 and 12.70% of the frame over the threshold, every view over the 0.5% gate (exit 4), 0 untrusted, positive control observed at 68.3% (floor 10%). The diff images show the whole SKY differing between the two logins (the cloud and sky dome, in broad bands, plus the usual character outline); ground, buildings and the player are as before. Nothing in the pins covered whatever the newer sky reads; the cause, traced afterwards, is the sky particle layers (next paragraph), which `--pin-clock` now hides. Without `--pin-clock` a same-renderer share gate on current acgl2 would still report a false FAIL on identical trees: read the gallery, or pass `--max-share` explicitly.


**Cause found, and fixed in the tool (C4-cl).** The sky's weather emitters (acgl2 `skyParticles`, the layers before and after the world) step in real time and roll `Math.random` at birth, and the clock and seed pins reach only the capture task, so each login freezes them in its own state: with both layers' `draw` replaced by a no-op the same pair fell from 4.7 to 17% of the frame to 0.18 to 1.09% (sim jobs 20261214035118-bb67ae and -fbefd3). Under `--pin-clock` the pixel run now hides both layers on each acgl2 page after the world look is pinned and logs `sky particles hidden for determinism`. A/A with it, ONE login pair, six views (sim job 20261214044320-e38f34, `--parent-is-candidate --mode pixels --pin-clock --scenario eastham-square --views 6 --max-share 0.005`): 0.305, 0.424, 0.119, 0.219, 0.278, 0.184%, none over 0.5%, 0 untrusted, positive control 67.6%. What is left in a view is the player's pose (the diff mask is the body and the sword), not an emitter. One pair is not a calibration (the earlier calibration needed four pairs to see its own spread): the default share gate stays off until a calibration on this build is committed. A hide that fails (no acgl2 instance or no `skyParticles` on a page) or a one-sided hide marks the run untrusted (exit 3); `skyParticlesHidden` and `hideProblem` are in `verify-pixels.json`.

### Sky probes (`--probe-parent|--probe-candidate <name>`, pixels)

A named probe acts on one build's page, so a night view can be compared with and without one layer, or the page can be asked what it holds. Names (`SKY_PROBES` in `tools/lib/acgl2-verify-run.ts`; an unknown name is refused while the arguments are parsed):

| probe | what it does |
|---|---|
| `gradient`, `veil`, `objects` | hide that layer (three: the gradient mesh, the `dw_veil` root, the sky object group; acgl2: the gradient, the Veil, the Veil plus the cloud and detail layers). The two `veil` hides differ: the three one leaves the retail star dome hidden by the sky feature, the acgl2 one makes `SkyPass` draw the retail dome, so the two frames show different things |
| `veilonly` | acgl2: gradient, cloud and detail hidden, the Veil left. On three it is the gradient hide |
| `veildump` | logs per view the Veil's `rot`, opacity, star count and the mean colour of each cube face (three: the `dw_veil` uniforms and images; acgl2: the `SkyVeil`'s data) |
| `skystate` | logs the SkyboxRenderer's day group, pins, frozen time, cloud time, absolute day, weather switch, key slot, gradient colours and every sky object's sticky material state |
| `skyemitters` | hides the sky particle emitters on both families: three, every live emitter of `window.__ac.physicsScriptPlayer.skyEmitters`, with the set's `add` hooked so a later emitter is hidden at birth, and re-applied before EVERY capture; an answer of false or `hidden:0` is a failed hide (untrusted, exit 3); acgl2, the sky particle layer hide (what `--pin-clock` does). With `--pin-clock` it is applied to BOTH builds by default (a three-driven page before every capture; a failed or one-sided hide makes the run untrusted, exit 3); `--keep-three-sky-emitters` opts the three page out (the old behaviour: only acgl2's layers hidden). Without `--pin-clock`, name it with `--probe-parent` and `--probe-candidate` |

**The night sky's green band tracks the sky emitters (2026-12-14, C4-vl-n).** At `--time-of-day 0.9533 --day-group Sunny --absolute-day 1000` the three reference showed a different sky in each of five logins (teal over the upper sky, a green band top right, teal left with blue right, and so on), while `skystate` and `veildump` were identical in every login (day group, pins, time, cloud time, every sky object's state; the Veil's rot, opacity, cube means and star count) and the sky was stable within one login. At that pose, with `skyemitters` on BOTH builds, two logins of each build gave the same sky twice by eye: a dark starry sky with no green in either, and the Veil dump equal in both (post-fix tree `92f95b34`; the sim jobs 20261214115036-f4f28c and -3f72a1). So the Veil is not shown to be a renderer difference at that pose; the likely source of the green is the always-on sky particle spawner (Setup 0x02000714, three emitters on the three page), whose emitters emit on real time with random spawns even under a frozen clock (the same cause gfx-ab found on 2026-12-02, `HIDE_SKY_EMITTERS_JS`). That is an inference from the with-and-without comparison, not a trace of the emitter code. `--pin-clock` now hides the emitters on both builds, so a pinned night pair no longer differs for this reason. Without it or `skyemitters`, a night comparison pair differs in the sky by the emitters' state. What acgl2's own sky particles look like against the reference's needs the emitters SEEDED, not hidden: not done, and on the milestone A/B watch list.

**The calibration and first-reference numbers predate the three-side emitter hide.** The A/A shares in this section and the first reference run below were measured before `--pin-clock` hid the sky emitters on a three-driven page (that hide is now the default; the acgl2 side was already hidden). `--keep-three-sky-emitters` reproduces the old one-sided setup those numbers were taken under; a run without it is a different pin and its share is not comparable with them until the calibration is redone.

## First reference run (eastham-square)

Sim job 20261214012916-623f64 on midrange1: the three reference `fdf0e334` against `acgl2` at `95ea11c5` (the candidate tree's `packages/` is byte-identical to origin/acgl2 at that commit), 48 paired reps x 100 frames, two rounds, frozen time, 1568x775, `--pin-clock`.

| column | reference (three) ms | candidate (acgl2) ms | delta candidate - reference | 95% interval |
|---|---|---|---|---|
| cpu | 20.190 | 7.270 | -12.921 | [-13.539, -12.302] |
| total (CPU+sync) | 27.263 | 14.693 | -12.569 | [-13.028, -12.110] |
| gpu (total - cpu, proxy) | 7.072 | 7.424 | +0.351 | [+0.099, +0.604] |

Caveat: deltas include features the candidate does not yet draw (character shadow, cloud differences); read with the gallery. The CPU and the finished-frame time are far lower on acgl2. The GPU proxy is slightly higher (+0.35 ms, interval above 0): a plausible reading (a hypothesis, not tested here) is that with the CPU time that much shorter, more of the frame is still finishing when the CPU returns, so the proxy is not a clean GPU measurement; read it with the other two columns. A GPU timer query would settle it.

Pixels, same job, six yaws, threshold 16: 11.9 to 17.1% of the frame over the threshold per view (145k to 207k px), 0 untrusted, positive control observed. That is 50 to 100 times the A/A residual, as expected for two renderers; it is a gallery for a human, not a gate. In view 0 the gallery shows (a) the clouds differ by more than the threshold over most of the sky, (b) tree, palm and tent edges differ, (c) the reference draws the character's shadow on the ground at its feet and the acgl2 candidate does not (`pixels-eastham-square-view0-diff.png`: the red patch round the feet). The gallery is `<runs-dir>/v-ref-eastham/index.html` with the 18 PNGs beside it.

## Tests

`tests/verify-acgl2-verify-ab.ts` (verdict statistics with both controls, the crossover, the drivers over fake pages, pixel controls, page strings, wrapper refusals) and `tests/verify-acgl2-object-census.ts` (zones, every expected reason with its not-excuse, the interior-only cell rule, held items, zero drawnd twin, redaction). The live demo of both is in the PR description.
