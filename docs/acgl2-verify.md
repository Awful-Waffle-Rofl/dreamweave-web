# acgl2 verification without three.js

Owner ruling 2026-12-13: three.js is going away, so nothing that verifies acgl2 may use three as its reference. The older tools did (the missing census compared acgl2 with what three draws, and the perf verdict compared it with the three arm); both were removed with the hybrid frame (C0). Two tools here replace those references.

| tool | question | reference |
|---|---|---|
| `tools/acgl2-verify-ab.ts` (`--mode perf`) | is the candidate commit not slower than its parent commit, on CPU, CPU+sync and GPU? | the parent build, measured in the same job |
| `tools/acgl2-verify-ab.ts` (`--mode pixels`) | a GALLERY, not a verdict: the parent's, the candidate's and a diff image of the same frames. It never sets the exit code (an A/A run of identical trees differs on every view) | the parent build's frames |
| `tools/acgl2-object-census.ts` | does acgl2 draw every object the host says is live, in range and in the frustum? | the host's own object records and a plain frustum test |

Both run acgl2 alone: it is the only renderer and three renders nothing, so there is no switch to set and no three arm in either.

## 1. Parent against candidate (`acgl2-verify-ab`)

### How two builds run in one job

Two Vite dev servers on two ports, one per tree. The wrapper `tools/acgl2-verify-ab.sh` serves THIS tree (the candidate, the sim job's own source) and a second tree of the parent commit, and exports `AC_BASE_PARENT` / `AC_BASE_CANDIDATE`. The parent tree is unpacked into a fresh `mktemp` directory (never into the repo) and gets its own `npm ci`: `node_modules` is never shared between trees, because the `@ac/*` workspaces would resolve to the wrong tree. Two prebuilt bundles were the other option and are not simpler: a production bundle needs the same `npm ci` plus a `vite build`, and the dev server is the build every other acgl2 tool measures.

The parent tree, first match wins: `--parent-dir <dir>`; a staged `ab-parent.tgz`; `--parent <rev>` through `git archive` of this tree's `.git`. A job on another PC has no `.git` (the sim sync sends only files), so stage the parent first and delete the files after the job:

```
bash tools/acgl2-verify-stage.sh origin/acgl2          # writes ab-parent.tgz and ab-parent.sha into the worktree root
sim submit --class batch --no-page --account simb01 --account simb02 --mem 5 --budget 60m \
  --source worktree:<abs worktree path> --repo dreamweave-web --pull runs-acgl2 --label verify-eastham \
  -- bash tools/acgl2-verify-ab.sh --parent "$(cat ab-parent.sha)" -- --mode perf --scenario eastham-square --label verify-eastham
rm ab-parent.tgz ab-parent.sha                         # after the job ended (the sync happens when the job is granted)
```

`ab-parent.tgz` and `ab-parent.sha` are in `.gitignore`. When both are present and `--parent` is given, the wrapper checks that `--parent` resolves to the sha in `ab-parent.sha` and exits 2 when it does not (with no `.git` on the job's PC, pass `--parent` as the full sha: a name cannot be resolved there). `--mode` defaults to `perf`; `--mode both` or `pixels` adds the gallery.

`--machine midrange1` is allowed for this perf A/B and for nothing else. The job's `--budget` is the hard ceiling; the tool's own `--budget-min` (default 50) is checked between chunks and the run ends exit 3 when it passes.

### Perf: interleaved, paired, crossed over

Perf needs TWO accounts (`--account` twice: `AC_ACCOUNT` and `AC_ACCOUNT_2`). One page logs in per build, in one browser, and the chunks alternate between the pages: each rep measures the parent chunk and the candidate chunk back to back, the order alternating by rep (the Williams square for two arms, `repOrder`). The measured page is brought to the front before each chunk (`front()`). Whether the page left behind then stops running its own game loop is NOT confirmed: the first A/A demo logged neither page's visibility state, so treat the idle page as possibly still running and rely on the crossover and the paired deltas, not on that isolation.

A chunk is the existing one (`chunkTaskJs`, arm `acgl2-threeoff`): `warm` unmeasured frames, then `chunk` frames of the game loop's own frame back to back in one synchronous page task, with the clock, `Math.random` and the camera held, timing each frame twice: CPU (the loop returned) and total (after a 1x1 `readPixels`, which cannot return before the frame is finished). The same page-task string runs in both builds, so the measurement code is identical; only the build under it differs.

Two pages are never identical (two logins, and each character stands in the other's view), so a one-round run folds that difference into the delta. `--rounds 2` (the default) swaps which page hosts which build after the first half, and the page difference cancels in the mean over all reps. The unit test `a page that is 0.4 ms slower fails a one-round run of identical builds ... and passes the two-round crossover` pins this.

The estimator is crossover-aware (`crossoverEstimate`): the reps are grouped by round, the estimate is the mean of the round means (the page offset enters the two rounds with opposite signs and cancels), and its standard error comes from the WITHIN-round variances only: `se^2 = (se0^2 + se1^2) / 4` with Welch-Satterthwaite degrees of freedom. Pooling every rep into one sample (the earlier estimator) counted the page offset as noise.

The two-round estimate ASSUMES the page offset is the same in both rounds. Each round is a fresh login, so the offsets are really `e0` and `e1`, and the bias `(e0 - e1) / 2` stays in the mean unmodelled. The tool therefore prints the round means (`m0 / m1 ...`) per column and saves them in `verify-perf.json` (`verdict.columns[].roundMeans`): two round means that are not equal and opposite say the offset moved between logins. `--rounds N` (1, or an even N up to 12; default 2) runs N rounds, a fresh login per round, the builds swapping pages every round. From N = 4 the rounds of one parity carry the offset with the same sign, so the between-round variance inside each parity class measures the offset's login-to-login spread, and the standard error becomes `(v_even / n_even + v_odd / n_odd) / 4` with Welch df whenever that is wider than the within-round one (`seBasis` in the table says which was used). The cost is two more logins per extra round; the seeded false-FAIL numbers below are for the two-round estimate.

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


### Pixels: identical frames

One account, one build after the other (two characters at one spot would see each other). For each scene and each of `--views` yaw angles (`acDebug.setPlayerYaw`, `--hold-ms` for the camera to settle) the page task renders ONE frozen frame of the `acgl2-threeoff` frame (clock and `Math.random` pinned, camera pinned; `chunkTaskJs` with `capture: true`) and reads the whole drawing buffer back. Before the first capture of every page the tool pins the world look (`pinWorldLook`: `freezeTimeOfDay(0.5)` twice, weather off, day group `Sunny`). Without the pin the first A/A demo (the same tree against itself) differed on 4 of 4 views, on the whole ground and on the lit player, because two logins get different times of day and weather. The tool compares parent and candidate byte for byte (any of the four bytes of a pixel counts it). Controls:

- determinism: the page renders the frozen state twice and the two reads must be byte-identical (`same`), or the view is untrusted;
- positive control: the parent's first view is captured again a fixed 0.2 rad round (not a view step: with `--views 1` the step is a whole sweep); it must differ from the first, or the gallery is marked blind.

The result is a GALLERY, never a verdict: the output says `GALLERY (not a verdict)`, and no pixel result sets the exit code (an A/A run of two identical trees differs on every view, see Limits). `--max-diff-px` (default 0) only decides which views write images. A view above it writes `pixels-<scene>-view<N>-{parent,candidate,diff}.png` (diff: red = a differing pixel). Output: `verify-pixels.json` (counts only, no pixel data).

### Limits

- The crossover assumes equal offsets in both rounds at the default `--rounds 2` (see the round means above); use `--rounds 4` when the printed round means are not equal and opposite.

- A/A demo (the same tree against `origin/acgl2` at 95ea11c5, one machine, two accounts, eastham-square frozen). Perf at 24 reps (default then) FAILED an identical pair: cpu mean +0.121 ms, sd 0.340, upper95 +0.240 against the 0.2 tolerance; total upper95 +0.458; gpu +0.237. At 48 reps it passed: cpu +0.009 (sd 0.326, upper95 +0.088), total -0.043 (sd 0.733, upper95 +0.135), gpu -0.052 (sd 0.458, upper95 +0.059). The 48-rep pass was one lucky draw, not a rule: the review measured that the pooled estimator false-FAILs an identical pair about 40% of the time at 48 reps (the table under Perf). The defaults now come from that sizing, not from this one pass.
- The pixel twin is NOT usable as byte equality across two logins. The same A/A differed on every view, before the world-look pin (4 of 4 views, 50k to 155k px) and after it (6 of 6 views, 89k to 152k px, max channel delta 149 to 176): speckle over every lit surface, the player's skin and the torch flames. The pin removed no difference the diff image shows. Cause not found (not time of day, weather or day group; candidates: texture mip or streaming state, shadow sampling, particle seeds). Until a cross-login-deterministic capture exists, `--mode pixels` is a gallery (the parent, candidate and diff PNGs) and sets no exit code.

- The two builds log in separately, so server-driven state (a wandering creature) can differ between them. The within-page determinism control cannot see that. An identical-build A/A run is the control for it: run parent against the same tree once on a scene before trusting a "differs" on that scene.
- The pixel twin proves identical frames only for scenes and yaws that were captured; it is not a proof for every state.
- The GPU column is a proxy. The cross-job drift on the shared sim machines (up to 27%, `docs/acgl2-frame-cost.md`) is why both builds run in ONE job, interleaved; nothing here makes two separate jobs comparable.
- `chunkTaskJs` comes from THIS tree and runs in both pages, so a parent page that has no game-loop hook or no enabled acgl2 handle is not measured silently: the chunk fails (`no game loop hook`) or the run refuses it (`acgl2 was not enabled after the chunk`).

## 2. The acgl2-only object census (`acgl2-object-census`)

```
bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-object-census.ts --scenario eastham-square --preset high --label census-eastham
```

The page task runs `warm` frames with acgl2 on and the feed's why-trace on, then reads, per server object from `__ac.serverObjectManager`: the record's position in render axes, `physicsState`, `setupId`, holder, the host's liveness (`lostCell` / `outOfWorld`), the feed's verdict (`acgl2DrawnFrame` stamp on the root and `whyOf`), and the world camera's view and projection matrices. The node side tests each position against the camera (a plain clip-space test: x and y within the NDC box, depth within near..far; `edge` = within `--edge-margin`, default 0.1, of a side, not judged because the object's box may straddle it) and judges, in order:

1. drawn stamp: `drawn`;
2. expected reasons: `NoDraw` (physics state 0x20), no setup model, not live, held item (judged by its holder, see below), outside the frustum (`outside`, `behind`, `beyond-far`, optionally `--range-m`), on the frustum edge, culled by an INTERIOR cell (env cell 0x100 and above: the feed declines it as `cell-not-held` / `cell-unknown`, or the offscreen decision holds an interior-cell root). A cell decline on an exterior object (a land cell, or no cell on the record) excuses nothing: it is MISSING;
3. anything else is `MISSING`, with the feed's decline name.

An in-frustum land-cell root that the offscreen decision holds is MISSING, not excused: the plain test says it is on screen. A held item whose holder is drawn is drawn only with its OWN drawn stamp (or its own NoDraw / no-setup / not-live excuse); the holder alone does not draw it. `judged` counts only drawn or MISSING objects in the frustum (not the own character); objects an interior cell explains are reported on their own `culled by an interior cell` line. Exit 0 pass, 4 a MISSING object, 3 a control failed: acgl2 not enabled, `knobs.threeOff` not on, camera unreadable or not finite, feed silent, fewer than `--min-judged` (default 1) objects judged, no object other than the own character with a drawn stamp, or `feed.drawn` 0: a feed that drew nothing never passes. Output `object-census.json`.

Exterior scenes only. The frustum test is geometric and knows nothing about walls, so an object in another room of the building the player stands in can be in the frustum and still be correctly absent (the feed declines it, `not-live`, because the cell flood does not reach it). Live, inside the Holtburg inn (`inn-a9b4`, interior cell 0xA9B4016A): 82 objects, 50 drawn, 24 expected-absent, 8 MISSING, every one of the 8 an interior-cell object (cells 0x121 to 0x12e, one with no cell) in the frustum, declined `not-live` with the offscreen hold off: false MISSINGs, exit 4. The census reads each object's cell from the host record (`objCellId`), so the cell is present for these and `cell-unknown` declines are judged by it; the interior excuse is not extended to `not-live`, because telling a wall-occluded object from a lost one needs the player's own cell flood, which the census does not have. A dungeon scenario (`dungeon-1`, 7 objects, none in the frustum) exits 3 (nothing judged), as designed. Run the census on exterior scenes (eastham-square: 65 objects, 0 MISSING); a MISSING row prints its cell and offscreen hold so an interior false positive can be recognised. Held items on eastham: no row reads "held: the feed posed the item's own root" (two in-frustum held items were excused as `not live`, one was outside the frustum), so the own-stamp rule produced no drawn held row there.

Three-coupled reads. The census is three-free in what it asks (host records and a plain frustum test), but the page task still reads three-owned shapes, and each is a seam to retarget when three leaves: `sceneManager.scene.children` (to find the highest `acgl2DrawnFrame` stamp among the roots), the object's env cell for the interior test (read from the host record's own `objCellId` first, which is three-free, and only then from `root.userData.objCellId`, a three Object3D field) and `sceneManager.camera.matrixWorldInverse` / `projectionMatrix` (the world camera's matrices). The census breaks loudly if one goes (no stamp: nothing drawn, exit 3; no matrices: exit 3), it does not pass silently.

The camera matrices are read from the host camera (`sceneManager.camera`), which `@ac/world-geom` `cameraMatrices` builds bit for bit (`SceneManager.ts` uses `worldCameraLens`); the unit tests build theirs with `cameraProjectionInto` / `cameraViewMatrixInto`. When the three camera object goes away the page task reads the same matrices from wherever the host keeps them.

Redaction (anything written to disk): a player object's guid and name become `player#N` / `<player N>` (numbered by guid order), the own character `<own-player>`; no account name, no URL, no credential. `tests/verify-acgl2-object-census.ts` pins that none of those strings reach the saved JSON.

Limits: the frustum test uses the record's origin, not the object's box, so an object whose origin is just off screen is `outside` although part of it shows (the missed-draw case is judged only for origins inside the NDC box less the edge margin: never a false MISSING, possibly a missed one). The census says whether acgl2 posed the root, not that the pixels are right; the pixel twin and the pixel checks of `acgl2-missing-census.md` cover that.

## Tests

`tests/verify-acgl2-verify-ab.ts` (verdict statistics with both controls, the crossover, the drivers over fake pages, pixel controls, page strings, wrapper refusals) and `tests/verify-acgl2-object-census.ts` (zones, every expected reason with its not-excuse, the interior-only cell rule, held items, zero drawnd twin, redaction). The live demo of both is in the PR description.
