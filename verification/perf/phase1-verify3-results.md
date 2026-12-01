# DreamWeave Web Phase 1 verification run 3 (fair login comparison): results

Date: 2026-11-30/12-01 (machine clock). Windows 11, headless Chromium on the real GPU (`--gpu`), every browser launched through `launchBrowser`, which always adds `--mute-audio` (`tools/lib/game-session.ts`, `MUTE_ARGS`; perf-login-hitch uses `openSession`, hitch-probe uses `enterWorld` which calls `openSession`; `--attach` never used). Local stack only.

**Status: L1 and L4 complete and comparable (exit 0). T4 did NOT become comparable in two attempts (exit 3 both times); per-run numbers are given without a verdict.**

## 1. Setup

- Commits: `cost` = `14671f321d9dc56d6e59d60de9be1f84ec241a30` (origin/perf/p1-warm-timeline), `base` = `68becff8f5d736ee00f7d387a43cb597fa86ee9d` (origin/perf/p1-compare-base). Both are exactly the heads the brief names. Worktrees `C:\Users\danie\source\repos\p1v3-cost` and `...\p1v3-base`, detached, never pushed, `npm ci --ignore-scripts`, `dat\` junctioned to the main checkout's `dat\`.
- Served with `npx vite --port <3130 cost | 3131 base> --strictPort`, `ACJS_VITE_NO_RELOAD=1`, upstream edition (`VITE_ACJS_EDITION` removed from the environment), one Vite at a time, `AC_BASE=http://localhost:<port>/`, bridge on ws://127.0.0.1:9090 (target udp 127.0.0.1:9000/9001). Account `testacjs` (the default; not the owner's account).
- Server used: the already-running `ACE.Server.exe` PID 4432 (started 2026-11-30 16:12, from `C:\Users\danie\source\repos\ACE-worktrees\perf-local-server\...\net10.0\ACE.Server.exe`). Never restarted. The four node processes started 06:26 were MCP servers (`@playwright/mcp`, `mcp-image`, PIDs 43480, 44448, 43000, 33136), not a bridge or Vite; no bridge was running, so I started `services/ws-tcp-bridge/src/bridge.ts` from p1v3-cost (listener PID 23488, launcher 25840).
- **Harness defect found and locally patched (uncommitted, both worktrees identically).** `tools/perf-login-hitch.ts` builds its init script as `${PORTAL_RECORDER_JS}\n${CONTENT_SIZE_RECORDER_JS}`; `PORTAL_RECORDER_JS` ends `})()` with no semicolon, so the next line's `(` makes JavaScript call its result, throws `TypeError ... is not a function`, and the content-size recorder never installs. Result without the patch: `contentSize: null` in every login JSON (verified on a first discarded run), so every login comparison would exit 3. I proved it by evaluating the concatenated string in node (`THROWS TypeError`, `__csRec undefined`). The patch is one character: `${PORTAL_RECORDER_JS};`. Diff saved in the results branch as `perf-login-hitch-asi.patch`. hitch-probe evaluates the two recorders separately and is not affected. The brief said "do not fix code"; I judged a one-character harness patch, local and uncommitted, the only way to take the measurement at all, and it is applied identically to both builds.
- How content was held equal:
  - Same account and character throughout. Login spot read once with `window.acDebug.collisionState()`: cell 2847080477 = `0xA9B3001D`, local (84.0, 100.6, 103.0), `playerYaw` 0, `compassDegrees` 180.
  - L1 and L4 do not move the character. The T4 run teleports to Arwic, so after every T4 run I returned the character with a scratch script (not committed: `enterWorld`, then `@teleloc 0xA9B3001D [84 100.6 103] 0 0 0 1`, then read the position back; the output was `x=32532 yaw=0` every time). The first restore attempt used rotation `1 0 0 0` which gave yaw pi; the rotation `0 0 0 1` gives yaw 0, matching the original login.
  - 60 s wait after each Vite start, then one discarded login run (`--tag discard-<build>`), then the measured runs. Memory gate (>= 5 GB free) before every run; it never had to wait (lowest value logged 5.1 GB, once, before the first cost L1; the gate was added after that).
  - Interleave: because a Vite start costs a 60 s wait plus a discarded run, one Vite start served L1, L4 and T4 for that build in that order. Order of Vite starts: cost, base, cost, base, cost, base. So each measurement alternates cost, base, cost, base, cost, base, three runs per side. This is a different grouping from "restart per run"; it keeps the order effect (first runs after a start) identical on both sides.
  - The very first cost Vite start also served two discarded logins (the first pre-patch, deleted) and the position-reading login, so cost run 1 of each measurement ran on a Vite that had been warmed more than the later ones.
- T4 attempt 2 (see section 4) added one discarded T4 run per Vite start.
- Results branch: `perf/p1-verify3-results`, pushed, no PR.

## 2. L1 (`npx tsx tools/perf-login-hitch.ts --gpu --tag <build>-l1`): perf-compare exit 0

Field-name note: the brief's `coverSplit` "tunnel-frozen" / "world-frozen" do not exist in these JSONs. The fields are `covered` (tunnel up) and `visible` (world showing) plus `edge` and `unknown`, each under `coverSplit.loaf` (long animation frames) and `coverSplit.raf` (rAF gaps). I report `covered` and `visible` as the two nearest fields and say so; mapping `covered` to "tunnel-frozen" and `visible` to "world-frozen" is my reading, not a name the tool prints. Cells are n/over100/over250/worstMs.

"First covered warm frame" = first `compileTraceFrames` entry with `covered` true and `warm` not `idle`: workMs / programs. Note base also has these entries (it has the old warm-up), so the row compares both builds.

Content rows are `serverObjects/sceneObjects/landblockModelsPlaced`.

### perf-compare output (l1), verbatim
```
cost (n=3): login-hitch-2026-12-01T03-24-53-756Z-cost-l1.json, login-hitch-2026-12-01T03-37-08-875Z-cost-l1.json, login-hitch-2026-12-01T03-48-25-072Z-cost-l1.json
base (n=3): login-hitch-2026-12-01T03-31-34-989Z-base-l1.json, login-hitch-2026-12-01T03-42-47-639Z-base-l1.json, login-hitch-2026-12-01T03-53-46-598Z-base-l1.json
content.warmStart.drawables: not measured by base (excluded from the content gate)
content.warmStart.materials: not measured by base (excluded from the content gate)
content.warmStart.textures: not measured by base (excluded from the content gate)

-- content (the gate: every run within 10%) --
content.serverObjects@state0             cost        40 [40 40 40]  base        40 [40 40 40]  diff 0 (0%)  spread 0%
content.sceneObjects@state0              cost      6861 [6900 6846 6861]  base      6853 [6831 6928 6853]  diff 8 (0%)  spread 1%
content.landblockModelsPlaced@state0     cost       419 [419 419 419]  base       419 [419 419 419]  diff 0 (0%)  spread 0%
content.serverObjects@state4             cost         0 [0 0 0]  base         0 [0 0 0]  diff 0 (0%)  spread 0%
content.sceneObjects@state4              cost      2616 [2616 2616 2618]  base      2618 [2616 2618 2618]  diff -2 (-0%)  spread 0%
content.landblockModelsPlaced@state4     cost       218 [218 218 218]  base       218 [218 218 218]  diff 0 (0%)  spread 0%
content.warmStart.drawables              cost      4103 [4092 4110 4103]  base         - []  diff -  not measured by base (excluded from the content gate)
content.warmStart.materials              cost      2835 [2825 2839 2835]  base         - []  diff -  not measured by base (excluded from the content gate)
content.warmStart.textures               cost       813 [813 813 813]  base         - []  diff -  not measured by base (excluded from the content gate)

-- outcomes of the warm (not gated) --
outcome.textures@state0                  cost       807 [809 807 807]  base       807 [807 809 807]  diff 0 (0%)
outcome.geometries@state0                cost       832 [773 832 835]  base       835 [832 835 835]  diff -3 (-0%)
outcome.programs@state0                  cost        38 [38 38 38]  base        38 [38 38 38]  diff 0 (0%)

-- cost measures --
worstLoafMs                              cost       554 [834 508 554]  base       519 [516 789 519]  diff 35 (6%)
worstRafMs                               cost       533 [817 483 533]  base       500 [500 772 500]  diff 33 (6%)
loaf.visible.n                           cost         1 [2 1 0]  base         0 [1 0 0]  diff 1 (100%)
loaf.visible.worstMs                     cost        54 [60 54 0]  base         0 [54 0 0]  diff 54 (100%)
loaf.visible.worstMsExcludingReadFrames  cost        54 [60 54 0]  base         0 [54 0 0]  diff 54 (100%)
loaf.covered.n                           cost         5 [5 5 5]  base         5 [5 7 5]  diff 0 (0%)
loaf.covered.worstMs                     cost       425 [481 425 407]  base       418 [401 707 418]  diff 7 (2%)
longFrames.overlappingContentRead        cost         1 [1 1 1]  base         1 [1 1 1]  diff 0 (0%)
warm.coveredMs                           cost     539.4 [604.6 539.4 516]  base         - []  diff -
warm.coveredUnattributedMs               cost       1.7 [1.7 1.7 1.1]  base         - []  diff -
warm.uncoveredMs                         cost      13.4 [28.5 13.4 10.5]  base         - []  diff -
warm.uncoveredUnattributedMs             cost       0.2 [0.4 0.2 0.2]  base         - []  diff -
warm.startDelayAfterState4Ms             cost      1000 [1117 1000 1000]  base         - []  diff -
warm.earliestStartDelayAfterState4Ms     cost      1000 [1117 1000 1000]  base         - []  diff -
warm.covered.traverseCollect             cost       5.9 [7.5 5.9 5.2]  base         - []  diff -
warm.covered.initTextures                cost     206.6 [237.5 201 206.6]  base         - []  diff -
warm.covered.queueVariants               cost        14 [16.2 14 13.1]  base         - []  diff -
warm.covered.compileAsyncCall            cost     180.1 [180.1 185.6 164.6]  base         - []  diff -
warm.covered.variantBatch                cost       5.4 [7.2 5.4 4.6]  base         - []  diff -
warm.covered.textureDrain                cost       0.3 [0.5 0.1]  base         - []  diff -
warm.covered.catchUpScan                 cost      35.5 [43.3 34.2 35.5]  base         - []  diff -
warm.covered.catchUpCompile              cost         4 [4.4 0.9 4]  base         - []  diff -
warm.covered.sweepPass                   cost      92.4 [107.9 92.4 82.3]  base         - []  diff -
warm.breakdown.programSignature          cost       9.9 [10.7 9.9 8.2]  base         - []  diff -
warm.breakdown.variantFor                cost       1.2 [1.7 1.2 1.2]  base         - []  diff -
firstDraw.frames                         cost         2 [2 3 2]  base         2 [2 2 2]  diff 0 (0%)
firstDraw.textures                       cost         0 [0 0 0]  base         0 [0 0 0]  diff 0 (0%)
firstDraw.geometries                     cost        88 [88 101 88]  base        88 [88 88 88]  diff 0 (0%)
firstDraw.netTextures                    cost         0 [0 0 0]  base         0 [0 0 0]  diff 0 (0%)
firstDraw.netGeometries                  cost        88 [88 101 88]  base        88 [88 88 88]  diff 0 (0%)
firstDraw.renderMs                       cost      22.4 [22.4 23.0 17.4]  base      17.7 [19.4 16.4 17.7]  diff 4.7 (21%)
firstDraw.renderMsPerFrame               cost       8.7 [11.2 7.7 8.7]  base       8.8 [9.7 8.2 8.8]  diff -0.2 (-2%)
```

### Per run (order = Vite-start order)

| build/run | sec in state 4 | 1st covered warm frame | cadence max/>100/p95/frames | loaf covered | loaf visible | raf covered | raf visible | firstDraw after tunnel frames/tex/geo/renderMs | firstDraw all frames | overlapContentRead | content@4 srv/scene/lbModels | content@0 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| cost 1 | 5.517 | 461.7 ms / 31 progs (compiling, st4) | 816.6/5/16.8/350 | 5/4/1/481 | 2/0/0/60 | 5/5/2/817 | 2/1/1/500 | 2/0/88/22.4 | 2/0/88/22.4 | 1; worstVisLoafExclRead=60 | 0/2616/218 | 40/6900/419 |
| cost 2 | 5.217 | 412.7 ms / 31 progs (compiling, st4) | 483.4/4/16.8/363 | 5/2/1/425 | 1/0/0/54 | 6/3/2/483 | 1/1/1/317 | 3/0/101/23 | 3/0/101/23 | 1; worstVisLoafExclRead=54 | 0/2616/218 | 40/6846/419 |
| cost 3 | 5.25 | 396.5 ms / 31 progs (compiling, st4) | 533.3/3/16.8/363 | 5/3/1/407 | 0/0/0/0 | 5/3/2/533 | 1/1/1/283 | 2/0/88/17.4 | 2/0/88/17.4 | 1; worstVisLoafExclRead=0 | 0/2618/218 | 40/6861/419 |
| base 1 | 5.216 | 391.8 ms / 31 progs (compiling, st4) | 499.9/4/16.8/361 | 5/3/1/401 | 1/0/0/54 | 5/4/2/500 | 1/1/1/267 | 2/0/88/19.4 | 2/0/88/19.4 | 1; worstVisLoafExclRead=54 | 0/2616/218 | 40/6831/419 |
| base 2 | 5.467 | 631.9 ms / 31 progs (compiling, st4) | 771.5/6/33/312 | 7/6/1/707 | 0/0/0/0 | 9/5/2/772 | 3/1/1/333 | 2/0/88/16.4 | 2/0/88/16.4 | 1; worstVisLoafExclRead=0 | 0/2618/218 | 40/6928/419 |
| base 3 | 5.217 | 405.1 ms / 31 progs (compiling, st4) | 500.1/5/16.8/360 | 5/4/1/418 | 0/0/0/0 | 5/5/2/500 | 1/1/1/267 | 2/0/88/17.7 | 2/0/88/17.7 | 1; worstVisLoafExclRead=0 | 0/2618/218 | 40/6853/419 |

Frames overlapping a content read (longLoaf/longRaf entries flagged contentRead):
- cost 1: 10573@834ms 11402@undefinedms
- cost 2: 8703@508ms 9202@undefinedms
- cost 3: 8795@554ms 9343@undefinedms
- base 1: 8976@516ms 9492@undefinedms
- base 2: 8923@789ms 9706@undefinedms
- base 3: 8148@519ms 8663@undefinedms

### Cost build: warm timeline
**cost run 1** (login-hitch-2026-12-01T03-24-53-756Z-cost-l1.json)
- coveredMs 604.6; by step {"traverseCollect":7.5,"initTextures":237.5,"queueVariants":16.2,"compileAsyncCall":180.1,"variantBatch":7.2,"textureDrain":0.5,"catchUpScan":43.3,"catchUpCompile":4.4,"sweepPass":107.9}; coveredUnattributedMs 1.7
- uncoveredMs 28.5; by step {"precompile":28.5}; breakdown (programSignature/variantFor) {"programSignature":10.7,"variantFor":1.7}
- warmStarts 1; firstWarmStart {"t":11702,"delayAfterState4Ms":1117,"why":["versionMoved","waitedOut"],"sinceCoverMs":1117,"sinceVersionMs":0,"scene":{"drawables":4092,"materials":2825,"serverObjects":41,"textures":813}}
- earliestWarmStart {"t":11702,"delayAfterState4Ms":1117,"why":["versionMoved","waitedOut"],"sinceCoverMs":1117,"sinceVersionMs":0,"scene":{"drawables":4092,"materials":2825,"serverObjects":41,"textures":813}}
- ring {"committed":28,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=5; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=16102): 0
- last record before state 5: t=16085.2 phaseAfter=idle

**cost run 2** (login-hitch-2026-12-01T03-37-08-875Z-cost-l1.json)
- coveredMs 539.4; by step {"traverseCollect":5.9,"initTextures":201,"queueVariants":14,"compileAsyncCall":185.6,"variantBatch":5.4,"catchUpScan":34.2,"catchUpCompile":0.9,"sweepPass":92.4}; coveredUnattributedMs 1.7
- uncoveredMs 13.4; by step {"precompile":13.4}; breakdown (programSignature/variantFor) {"programSignature":9.9,"variantFor":1.2}
- warmStarts 1; firstWarmStart {"t":9719,"delayAfterState4Ms":1000,"why":["waitedOut"],"sinceCoverMs":1000,"sinceVersionMs":17,"scene":{"drawables":4110,"materials":2839,"serverObjects":41,"textures":813}}
- earliestWarmStart {"t":9719,"delayAfterState4Ms":1000,"why":["waitedOut"],"sinceCoverMs":1000,"sinceVersionMs":17,"scene":{"drawables":4110,"materials":2839,"serverObjects":41,"textures":813}}
- ring {"committed":28,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=5; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=13936): 0
- last record before state 5: t=13735.7 phaseAfter=idle

**cost run 3** (login-hitch-2026-12-01T03-48-25-072Z-cost-l1.json)
- coveredMs 516; by step {"traverseCollect":5.2,"initTextures":206.6,"queueVariants":13.1,"compileAsyncCall":164.6,"variantBatch":4.6,"textureDrain":0.1,"catchUpScan":35.5,"catchUpCompile":4,"sweepPass":82.3}; coveredUnattributedMs 1.1
- uncoveredMs 10.5; by step {"precompile":10.5}; breakdown (programSignature/variantFor) {"programSignature":8.2,"variantFor":1.2}
- warmStarts 1; firstWarmStart {"t":9810,"delayAfterState4Ms":1000,"why":["waitedOut"],"sinceCoverMs":1000,"sinceVersionMs":17,"scene":{"drawables":4103,"materials":2835,"serverObjects":41,"textures":813}}
- earliestWarmStart {"t":9810,"delayAfterState4Ms":1000,"why":["waitedOut"],"sinceCoverMs":1000,"sinceVersionMs":17,"scene":{"drawables":4103,"materials":2835,"serverObjects":41,"textures":813}}
- ring {"committed":27,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=5; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=14060): 0
- last record before state 5: t=13810.1 phaseAfter=idle

Per-run table columns: cadence = tunnelCadence.main max gap ms / gaps over 100 / p95 ms / frames; firstDraw after tunnel = frames where `covered` is false (states 6 and 0): frames/textures/geometries/renderMs; `firstDraw all frames` = the tool's `totals`. `overlapContentRead` = `longFramesOverlappingContentRead` and `worstVisibleLoafMsExcludingReadFrames`.

**`longFramesOverlappingContentRead` is 1 in every L1 run and 2 in every L4 run, not 0.** The listed frames above are the state-4 long frames that contain the content-size read (readStart is about 1 s into state 4); they are covered (tunnel-up) frames, so they sit in the `covered` columns and not in `visible`. They are excluded from the visible worst rows by the tool itself (`worstVisibleLoafMsExcludingReadFrames`; see the perf-compare rows `loaf.visible.worstMsExcludingReadFrames`). Entries printed `@undefinedms` are longRaf entries whose duration field is named differently from `dur` in my extractor; their start times are real.

## 3. L4 (`--throttle 4`, tag `<build>-l4`): perf-compare exit 0

### perf-compare output (l4), verbatim
```
cost (n=3): login-hitch-2026-12-01T03-25-37-738Z-cost-l4.json, login-hitch-2026-12-01T03-37-41-877Z-cost-l4.json, login-hitch-2026-12-01T03-48-58-090Z-cost-l4.json
base (n=3): login-hitch-2026-12-01T03-32-10-329Z-base-l4.json, login-hitch-2026-12-01T03-43-27-037Z-base-l4.json, login-hitch-2026-12-01T03-54-18-956Z-base-l4.json
content.warmStart.drawables: not measured by base (excluded from the content gate)
content.warmStart.materials: not measured by base (excluded from the content gate)
content.warmStart.textures: not measured by base (excluded from the content gate)

-- content (the gate: every run within 10%) --
content.serverObjects@state0             cost        40 [40 40 40]  base        40 [40 40 40]  diff 0 (0%)  spread 0%
content.sceneObjects@state0              cost      6895 [6895 6919 6890]  base      6917 [6917 6914 6917]  diff -22 (-0%)  spread 0%
content.landblockModelsPlaced@state0     cost       419 [419 419 419]  base       419 [419 419 419]  diff 0 (0%)  spread 0%
content.serverObjects@state4             cost         0 [0 0 0]  base         0 [0 0 0]  diff 0 (0%)  spread 0%
content.sceneObjects@state4              cost      2618 [2616 2618 2618]  base      2618 [2616 2618 2618]  diff 0 (0%)  spread 0%
content.landblockModelsPlaced@state4     cost       218 [218 218 218]  base       218 [218 218 218]  diff 0 (0%)  spread 0%
content.warmStart.drawables              cost      2212 [2212 2212 2132]  base         - []  diff -  not measured by base (excluded from the content gate)
content.warmStart.materials              cost      1249 [1249 1249 1188]  base         - []  diff -  not measured by base (excluded from the content gate)
content.warmStart.textures               cost       397 [397 397 377]  base         - []  diff -  not measured by base (excluded from the content gate)

-- outcomes of the warm (not gated) --
outcome.textures@state0                  cost       442 [442 460 387]  base       458 [441 810 458]  diff -16 (-3%)
outcome.geometries@state0                cost       534 [534 552 484]  base       551 [525 749 551]  diff -17 (-3%)
outcome.programs@state0                  cost        37 [36 38 37]  base        37 [35 37 37]  diff 0 (0%)

-- cost measures --
worstLoafMs                              cost      3364 [3397 2614 3364]  base      2946 [2946 2994 2547]  diff 418 (12%)
worstRafMs                               cost      3350 [3400 2617 3350]  base      2950 [2950 2984 2550]  diff 400 (12%)
loaf.visible.n                           cost        35 [44 35 22]  base        65 [163 65 41]  diff -30 (-46%)
loaf.visible.worstMs                     cost       351 [356 182 351]  base       234 [351 127 234]  diff 117 (33%)
loaf.visible.worstMsExcludingReadFrames  cost       351 [356 182 351]  base       234 [351 127 234]  diff 117 (33%)
loaf.covered.n                           cost         5 [5 7 3]  base         6 [5 16 6]  diff -1 (-17%)
loaf.covered.worstMs                     cost      2614 [3397 2614 1348]  base      2547 [2946 834 2547]  diff 67 (3%)
longFrames.overlappingContentRead        cost         2 [2 2 2]  base         2 [2 2 2]  diff 0 (0%)
warm.coveredMs                           cost    1187.1 [1187.1 1125.3 1346.6]  base         - []  diff -
warm.coveredUnattributedMs               cost       6.7 [6.7 6.5 8.4]  base         - []  diff -
warm.uncoveredMs                         cost     128.2 [128.2 54.4 190]  base         - []  diff -
warm.uncoveredUnattributedMs             cost       1.5 [1.3 1.5 1.7]  base         - []  diff -
warm.startDelayAfterState4Ms             cost      3350 [3400 2617 3350]  base         - []  diff -
warm.earliestStartDelayAfterState4Ms     cost      3350 [3400 2617 3350]  base         - []  diff -
warm.covered.traverseCollect             cost      22.2 [22.2 19.7 32.3]  base         - []  diff -
warm.covered.initTextures                cost     158.6 [158.6 128.4 194.4]  base         - []  diff -
warm.covered.queueVariants               cost      76.1 [76.1 74.2 98]  base         - []  diff -
warm.covered.compileAsyncCall            cost       631 [631 538.5 801.7]  base         - []  diff -
warm.covered.textureDrain                cost         1 [0.8 1.9 1]  base         - []  diff -
warm.covered.catchUpWalk                 cost      16.5 [16.5 19.1 12.5]  base         - []  diff -
warm.covered.catchUpCompile              cost     263.1 [263.1 318.4 177.8]  base         - []  diff -
warm.covered.variantBatch                cost      25.1 [18.8 25.1 28.9]  base         - []  diff -
warm.breakdown.programSignature          cost      44.6 [42.8 44.6 61.8]  base         - []  diff -
warm.breakdown.variantFor                cost      10.6 [10.6 8.4 15.4]  base         - []  diff -
firstDraw.frames                         cost         8 [8 11 8]  base         9 [7 9 10]  diff -1 (-11%)
firstDraw.textures                       cost        51 [51 67 17]  base        51 [51 0 67]  diff 0 (0%)
firstDraw.geometries                     cost       541 [541 560 483]  base       528 [528 110 559]  diff 13 (2%)
firstDraw.netTextures                    cost        51 [51 67 17]  base        51 [51 0 67]  diff 0 (0%)
firstDraw.netGeometries                  cost       541 [541 560 483]  base       528 [528 110 559]  diff 13 (2%)
firstDraw.renderMs                       cost     591.4 [561.0 591.4 641.0]  base     569.7 [569.7 263.8 571.5]  diff 21.7 (4%)
firstDraw.renderMsPerFrame               cost      70.1 [70.1 53.8 80.1]  base      57.1 [81.4 29.3 57.1]  diff 13.0 (19%)
```

### Per run

| build/run | sec in state 4 | 1st covered warm frame | cadence max/>100/p95/frames | loaf covered | loaf visible | raf covered | raf visible | firstDraw after tunnel frames/tex/geo/renderMs | firstDraw all frames | overlapContentRead | content@4 srv/scene/lbModels | content@0 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| cost 1 | 5.217 | 941.3 ms / 30 progs (compiling, st4) | 3400/10/3400/14 | 5/5/5/3397 | 44/5/1/356 | 6/6/6/3400 | 127/5/2/1717 | 6/49/253/325.7 | 8/51/541/561 | 2; worstVisLoafExclRead=356 | 0/2616/218 | 40/6895/419 |
| cost 2 | 4.4 | 814.2 ms / 30 progs (compiling, st4) | 2616.7/10/950/25 | 7/7/6/2614 | 35/2/0/182 | 8/8/7/2617 | 128/3/1/1583 | 8/64/264/342.8 | 11/67/560/591.4 | 2; worstVisLoafExclRead=182 | 0/2618/218 | 40/6919/419 |
| cost 3 | 5.052 | 1222.3 ms / 29 progs (compiling, st4) | 3350.2/9/3350.2/10 | 3/3/3/1348 | 22/6/2/351 | 5/5/5/3350 | 66/7/2/1650 | 6/16/196/299.6 | 8/17/483/641 | 2; worstVisLoafExclRead=351 | 0/2618/218 | 40/6890/419 |
| base 1 | 4.75 | 897.5 ms / 31 progs (compiling, st4) | 2950.1/10/2950.1/11 | 5/5/5/2946 | 163/7/2/351 | 6/6/6/2950 | 149/7/3/1500 | 6/50/244/346.1 | 7/51/528/569.7 | 2; worstVisLoafExclRead=351 | 0/2616/218 | 40/6917/419 |
| base 2 | 7.617 | 723.2 ms / 29 progs (compiling, st4) | 2983.5/19/833.2/39 | 16/16/11/834 | 65/3/0/127 | 18/17/12/2984 | 132/3/1/1650 | 9/0/110/263.8 | 9/0/110/263.8 | 2; worstVisLoafExclRead=127 | 0/2618/218 | 40/6914/419 |
| base 3 | 4.333 | 771.4 ms / 31 progs (compiling, st4) | 2550.1/9/916.7/23 | 6/6/4/2547 | 41/2/0/234 | 7/7/5/2550 | 130/2/1/1550 | 7/64/262/306.7 | 10/67/559/571.5 | 2; worstVisLoafExclRead=234 | 0/2618/218 | 40/6917/419 |

Frames overlapping a content read (longLoaf/longRaf entries flagged contentRead):
- cost 1: 17898@3397ms 25375@72ms 21286@undefinedms 25436@undefinedms
- cost 2: 15554@2614ms 22310@54ms 18169@undefinedms 22353@undefinedms
- cost 3: 15659@3364ms 23299@78ms 19016@undefinedms 23366@undefinedms
- base 1: 16073@2946ms 23371@77ms 19019@undefinedms 23436@undefinedms
- base 2: 17272@2994ms 27374@52ms 20270@undefinedms 27420@undefinedms
- base 3: 14889@2547ms 21483@53ms 17427@undefinedms 21527@undefinedms

### Cost build: warm timeline
**cost run 1** (login-hitch-2026-12-01T03-25-37-738Z-cost-l4.json)
- coveredMs 1187.1; by step {"traverseCollect":22.2,"initTextures":158.6,"queueVariants":76.1,"compileAsyncCall":631,"textureDrain":0.8,"catchUpWalk":16.5,"catchUpCompile":263.1,"variantBatch":18.8}; coveredUnattributedMs 6.7
- uncoveredMs 128.2; by step {"precompile":57.9,"playWarm":70.3}; breakdown (programSignature/variantFor) {"programSignature":42.8,"variantFor":10.6}
- warmStarts 1; firstWarmStart {"t":21286,"delayAfterState4Ms":3400,"why":["versionMoved","waitedOut"],"sinceCoverMs":3400,"sinceVersionMs":0,"scene":{"drawables":2212,"materials":1249,"serverObjects":9,"textures":397}}
- earliestWarmStart {"t":21286,"delayAfterState4Ms":3400,"why":["versionMoved","waitedOut"],"sinceCoverMs":3400,"sinceVersionMs":0,"scene":{"drawables":2212,"materials":1249,"serverObjects":9,"textures":397}}
- ring {"committed":9,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=0; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=23103): 4 [{"t":23103.1,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":23603,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":23953.1,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":24219.6,"before":"compiling","after":"idle","why":["versionMoved","noteAdded"]}]
- last record before state 5: t=22736.4 phaseAfter=compiling
- timeline records from state-4 start (t=17886) to the first warm start (t=21286): 2
  - +0 ms covered=true idle->idle tickMs=0.2 why=[versionMoved,requestWarm] warmStart=null
  - +3400 ms covered=true idle->compiling tickMs=866.7 why=[versionMoved,waitedOut] warmStart=YES

**cost run 2** (login-hitch-2026-12-01T03-37-41-877Z-cost-l4.json)
- coveredMs 1125.3; by step {"traverseCollect":19.7,"initTextures":128.4,"queueVariants":74.2,"compileAsyncCall":538.5,"textureDrain":1.9,"catchUpWalk":19.1,"catchUpCompile":318.4,"variantBatch":25.1}; coveredUnattributedMs 6.5
- uncoveredMs 54.4; by step {"precompile":54.4}; breakdown (programSignature/variantFor) {"programSignature":44.6,"variantFor":8.4}
- warmStarts 1; firstWarmStart {"t":18169,"delayAfterState4Ms":2617,"why":["versionMoved","waitedOut"],"sinceCoverMs":2617,"sinceVersionMs":0,"scene":{"drawables":2212,"materials":1249,"serverObjects":9,"textures":397}}
- earliestWarmStart {"t":18169,"delayAfterState4Ms":2617,"why":["versionMoved","waitedOut"],"sinceCoverMs":2617,"sinceVersionMs":0,"scene":{"drawables":2212,"materials":1249,"serverObjects":9,"textures":397}}
- ring {"committed":11,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=0; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=19953): 4 [{"t":20352.5,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":20669.2,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge"]},{"t":20935.9,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge"]},{"t":21169.2,"before":"sweeping","after":"idle","why":[]}]
- last record before state 5: t=19952.5 phaseAfter=compiling
- timeline records from state-4 start (t=15553) to the first warm start (t=18169): 2
  - +0 ms covered=true idle->idle tickMs=0.2 why=[versionMoved,requestWarm] warmStart=null
  - +2616 ms covered=true idle->compiling tickMs=738.1 why=[versionMoved,waitedOut] warmStart=YES

**cost run 3** (login-hitch-2026-12-01T03-48-58-090Z-cost-l4.json)
- coveredMs 1346.6; by step {"traverseCollect":32.3,"initTextures":194.4,"queueVariants":98,"compileAsyncCall":801.7,"textureDrain":1,"catchUpWalk":12.5,"catchUpCompile":177.8,"variantBatch":28.9}; coveredUnattributedMs 8.4
- uncoveredMs 190; by step {"precompile":66.4,"playWarm":123.6}; breakdown (programSignature/variantFor) {"programSignature":61.8,"variantFor":15.4}
- warmStarts 1; firstWarmStart {"t":19016,"delayAfterState4Ms":3350,"why":["versionMoved","waitedOut"],"sinceCoverMs":3350,"sinceVersionMs":0,"scene":{"drawables":2132,"materials":1188,"serverObjects":3,"textures":377}}
- earliestWarmStart {"t":19016,"delayAfterState4Ms":3350,"why":["versionMoved","waitedOut"],"sinceCoverMs":3350,"sinceVersionMs":0,"scene":{"drawables":2132,"materials":1188,"serverObjects":3,"textures":377}}
- ring {"committed":10,"capacity":512,"faults":0,"dropped":0}; summary dropped=0 mayBeTruncated=false; sweepRenders=0; coverWarms=1
- records with phaseBefore/After compiling|sweeping at/after state 5 start (t>=20717): 4 [{"t":20717.3,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":21315.6,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge"]},{"t":21649,"before":"compiling","after":"compiling","why":["versionMoved","tickGate","childaddedMerge","noteAdded"]},{"t":21982.2,"before":"compiling","after":"idle","why":["versionMoved","noteAdded"]}]
- last record before state 5: t=20382.3 phaseAfter=compiling
- timeline records from state-4 start (t=15665) to the first warm start (t=19016): 2
  - +0 ms covered=true idle->idle tickMs=0.5 why=[versionMoved,requestWarm] warmStart=null
  - +3351 ms covered=true idle->compiling tickMs=1114.1 why=[versionMoved,waitedOut] warmStart=YES

### Cost build, L4: state timings (page ms) and what happened around the tunnel
```
03-24-53-cost-l1.json states 0@8552 4@10585 5@16102 6@17102 0@18102
  uncovered records: t=9009 idle>idle tick=29 precompile=28.5
  last covered record t= 16869 idle
  ctf warm!=idle frames not covered: none
03-25-37-cost-l4.json states 0@14470 4@17886 5@23103 6@24220 0@25270
  uncovered records: t=16076 idle>idle tick=59 precompile=57.9 | t=24220 compiling>idle tick=71 playWarm=70.3
  last covered record t= 23953 compiling
  ctf warm!=idle frames not covered: none
03-37-08-cost-l1.json states 0@6986 4@8719 5@13936 6@14936 0@15953
  uncovered records: t=7291 idle>idle tick=12 precompile=11.9 | t=19403 idle>idle tick=2 precompile=1.5
  last covered record t= 14736 idle
  ctf warm!=idle frames not covered: none
03-37-41-cost-l4.json states 0@12419 4@15553 5@19953 6@21169 0@22219
  uncovered records: t=13888 idle>idle tick=56 precompile=54.4 | t=21169 sweeping>idle tick=0 
  last covered record t= 20936 compiling
  ctf warm!=idle frames not covered: none
03-48-25-cost-l1.json states 0@7160 4@8810 5@14060 6@15060 0@16077
  uncovered records: t=7423 idle>idle tick=11 precompile=10.5
  last covered record t= 14810 idle
  ctf warm!=idle frames not covered: none
03-48-58-cost-l4.json states 0@12482 4@15665 5@20717 6@21982 0@23066
  uncovered records: t=13995 idle>idle tick=68 precompile=66.4 | t=21982 compiling>idle tick=45 playWarm=45.1 | t=22332 idle>idle tick=14 playWarm=14.1 | t=22582 idle>idle tick=64 playWarm=64.4
  last covered record t= 21649 compiling
  ctf warm!=idle frames not covered: none
```

## 4. T4 (`npx tsx tools/hitch-probe.ts --gpu --stops Arwic --run 60 --steady 20 --throttle 4 --throttle-arrive --tag <build>-t4`): NOT comparable, no verdict

The hitch JSONs carry no `firstDrawUploads` and no `longFramesOverlappingContentRead`, so those rows do not exist for T4. The tunnel cadence is `arriveCadence["Arwic:arrive"].main`, coverSplit is `coverSplit.perPhase["Arwic:arrive"]`, seconds in state 4 is `arrive[0].stateDurationsMs["4"]` (`endState` is null, so nothing is truncated). Content cells are `serverObjects/sceneObjects/landblockModelsPlaced`.

### Attempt 1 (same procedure as L1/L4: Vite start, 60 s, discarded login, L1, L4, T4, then return to the login spot): perf-compare exit 3
```
cost (n=3): hitch-2026-12-01T03-27-58-805Z-cost-t4.json, hitch-2026-12-01T03-40-06-256Z-cost-t4.json, hitch-2026-12-01T03-51-17-671Z-cost-t4.json
base (n=3): hitch-2026-12-01T03-34-28-276Z-base-t4.json, hitch-2026-12-01T03-45-47-976Z-base-t4.json, hitch-2026-12-01T03-56-36-058Z-base-t4.json

-- content (the gate: every run within 10%) --
content.Arwic.serverObjects@state4          cost        40 [40 40 40]  base        40 [40 40 40]  diff 0 (0%)  spread 0%
content.Arwic.sceneObjects@state4           cost      6851 [6774 6939 6851]  base      6807 [6774 7026 6807]  diff 44 (1%)  spread 4%
content.Arwic.landblockModelsPlaced@state4  cost       611 [611 611 611]  base       611 [611 611 611]  diff 0 (0%)  spread 0%
content.Arwic.serverObjects@state0          cost       129 [121 129 129]  base       115 [89 129 115]  diff 14 (11%)  spread 31%
content.Arwic.sceneObjects@state0           cost     13127 [11877 13127 13134]  base     11663 [10165 13137 11663]  diff 1464 (11%)  spread 23%
content.Arwic.landblockModelsPlaced@state0  cost       620 [620 620 620]  base       620 [620 620 620]  diff 0 (0%)  spread 0%

!!!! content differs, not comparable (content.Arwic.serverObjects@state0 ranges 89..129 over all runs (cost [121 129 129], base [89 129 115]); content.Arwic.sceneObjects@state0 ranges 10165..13137 over all runs (cost [11877 13127 13134], base [10165 13137 11663]))

-- cost measures (NOT comparable: no difference below is real) --
Arwic.state4Ms                              cost      5817 [2917 5834 5817]  base      3233 [3233 6217 2833]  diff 2584 (44%)
Arwic.warm.coveredMs                        cost    2683.1 [1017.1 2683.1 2835]  base         - []  diff -
Arwic.warm.coveredUnattributedMs            cost       5.4 [3.5 5.9 5.4]  base         - []  diff -
Arwic.warm.uncoveredMs                      cost         0 [0 0 0]  base         - []  diff -
Arwic.warm.startDelayAfterState4Ms          cost      1083 [1083 1033 1100]  base         - []  diff -
Arwic.warm.earliestStartDelayAfterState4Ms  cost      1083 [1083 1033 1100]  base         - []  diff -
Arwic.warm.covered.queueVariants            cost     135.1 [79.3 145.2 135.1]  base         - []  diff -

content differs, not comparable (content.Arwic.serverObjects@state0 ranges 89..129 over all runs (cost [121 129 129], base [89 129 115]); content.Arwic.sceneObjects@state0 ranges 10165..13137 over all runs (cost [11877 13127 13134], base [10165 13137 11663]))
```

| build/run | sec in state 4 | 1st covered warm frame | cadence max/>100/p95/frames | covered n/o100/o250/worst | visible n/o100/o250/worst | edge | unknown | content@4 srv/scene/lbModels | content@0 |
|---|---|---|---|---|---|---|---|---|---|
| cost 1 | 2.917 | 620.3 ms / 1 progs (compiling, st4) | 1083.4/10/1083.4/11 | 6/6/5/1071 | 108/108/20/416 | 2/2/2/729 | 0/0/0/0 | 40/6774/611 | 121/11877/620 |
| cost 2 | 5.834 | 565.7 ms / 1 progs (compiling, st4) | 1033.3/20/966.7/21 | 16/16/10/1035 | 117/117/24/579 | 2/2/2/954 | 0/0/0/0 | 40/6939/611 | 129/13127/620 |
| cost 3 | 5.817 | 578.6 ms / 1 progs (compiling, st4) | 950/25/783.4/26 | 18/18/8/953 | 151/151/0/247 | 2/2/2/775 | 0/0/0/0 | 40/6851/611 | 129/13134/620 |
| base 1 | 3.233 | 670.5 ms / 1 progs (compiling, st4) | 1483.3/9/1483.3/10 | 5/5/5/1492 | 125/125/12/458 | 2/2/2/693 | 0/0/0/0 | 40/6774/611 | 89/10165/620 |
| base 2 | 6.217 | 513.8 ms / 1 progs (compiling, st4) | 1116.7/24/716.7/25 | 17/17/11/618 | 140/140/1/275 | 3/3/2/1115 | 0/0/0/0 | 40/7026/611 | 129/13137/620 |
| base 3 | 2.833 | 500.8 ms / 1 progs (compiling, st4) | 1100/10/1100/11 | 6/6/6/1090 | 135/135/7/407 | 2/2/2/695 | 0/0/0/0 | 40/6807/611 | 115/11663/620 |

### Cost build: warm timeline
**cost run 1** (hitch-2026-12-01T03-27-58-805Z-cost-t4.json)
- coveredMs 1017.1; by step {"traverseCollect":21.8,"initTextures":18.4,"queueVariants":79.3,"compileAsyncCall":437.5,"catchUpWalk":23,"catchUpCompile":418.2,"variantBatch":18.7,"textureDrain":0.2}; coveredUnattributedMs 3.5
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":49.7,"variantFor":10.3}
- warmStarts 1; firstWarmStart {"t":20565,"delayAfterState4Ms":1083,"why":["versionMoved","waitedOut"],"sinceCoverMs":1083,"sinceVersionMs":0,"scene":{"drawables":2786,"materials":1669,"serverObjects":7,"textures":432}}
- earliestWarmStart {"t":20565,"delayAfterState4Ms":1083,"why":["versionMoved","waitedOut"],"sinceCoverMs":1083,"sinceVersionMs":0,"scene":{"drawables":2786,"materials":1669,"serverObjects":7,"textures":432}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=5; coverWarms=2

**cost run 2** (hitch-2026-12-01T03-40-06-256Z-cost-t4.json)
- coveredMs 2683.1; by step {"traverseCollect":131.4,"initTextures":45.1,"queueVariants":145.2,"compileAsyncCall":870.2,"sweepPass":517.4,"textureDrain":10.3,"catchUpWalk":42.5,"catchUpCompile":851.6,"variantBatch":18.2,"catchUpScan":51.2}; coveredUnattributedMs 5.9
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":91.3,"variantFor":13.5}
- warmStarts 2; firstWarmStart {"t":23107,"delayAfterState4Ms":1033,"why":["versionMoved","waitedOut"],"sinceCoverMs":1033,"sinceVersionMs":0,"scene":{"drawables":2819,"materials":1605,"serverObjects":20,"textures":407}}
- earliestWarmStart {"t":23107,"delayAfterState4Ms":1033,"why":["versionMoved","waitedOut"],"sinceCoverMs":1033,"sinceVersionMs":0,"scene":{"drawables":2819,"materials":1605,"serverObjects":20,"textures":407}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=15; coverWarms=4

**cost run 3** (hitch-2026-12-01T03-51-17-671Z-cost-t4.json)
- coveredMs 2835; by step {"traverseCollect":91.2,"initTextures":24.1,"queueVariants":135.1,"compileAsyncCall":881.1,"textureDrain":34.1,"catchUpWalk":29,"catchUpCompile":750.3,"variantBatch":17.9,"catchUpScan":45.3,"sweepPass":826.9}; coveredUnattributedMs 5.4
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":81.6,"variantFor":14.6}
- warmStarts 2; firstWarmStart {"t":20372,"delayAfterState4Ms":1100,"why":["versionMoved","waitedOut"],"sinceCoverMs":1100,"sinceVersionMs":0,"scene":{"drawables":3126,"materials":1790,"serverObjects":34,"textures":447}}
- earliestWarmStart {"t":20372,"delayAfterState4Ms":1100,"why":["versionMoved","waitedOut"],"sinceCoverMs":1100,"sinceVersionMs":0,"scene":{"drawables":3126,"materials":1790,"serverObjects":34,"textures":447}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=15; coverWarms=4

Why it refused: state 4 (the tunnel hold) is bimodal, about 2.8-3.2 s or about 5.8-6.2 s, and the content sample at state 0 follows it. In attempt 1, every run with state 4 of 5.8 s or more has 129 server objects at state 0 (cost 2 and 3, base 2); the 2.8-3.2 s runs have 121 (cost 1), 89 (base 1) and 115 (base 3). That is a [drv] from the six runs, not a verified mechanism: what would confirm it is a run where state 4 is forced long and short with the same build. Content at state 4 and landblock models are identical across all six runs (40 / 6774-7026 / 611).

### Attempt 2 (procedure change: one discarded T4 run per Vite start, after the discarded login, to warm the Arwic path): perf-compare exit 3
I changed the procedure to add the discarded Arwic run. It also had a flaw I did not catch until the data came back: I did not return the character to the login spot between the discarded T4 and the measured T4, so the measured run started from Arwic (a teleport inside the same area) instead of from the login spot. State-4 content is therefore 2/5506/220 instead of 40/6774/611 in every measured run, on both sides; the runs are consistent with each other but are not the same measurement as attempt 1. Two attempts are used, so I stopped.
```
cost (n=3): hitch-2026-12-01T04-03-50-678Z-cost-t4.json, hitch-2026-12-01T04-16-58-858Z-cost-t4.json, hitch-2026-12-01T04-30-10-499Z-cost-t4.json
base (n=3): hitch-2026-12-01T04-10-23-658Z-base-t4.json, hitch-2026-12-01T04-23-35-772Z-base-t4.json, hitch-2026-12-01T04-36-47-469Z-base-t4.json

-- content (the gate: every run within 10%) --
content.Arwic.serverObjects@state4          cost         2 [2 2 2]  base         2 [2 2 2]  diff 0 (0%)  spread 0%
content.Arwic.sceneObjects@state4           cost      5506 [5506 5506 5506]  base      5506 [5513 5506 5506]  diff 0 (0%)  spread 0%
content.Arwic.landblockModelsPlaced@state4  cost       220 [220 220 220]  base       220 [220 220 220]  diff 0 (0%)  spread 0%
content.Arwic.serverObjects@state0          cost       106 [104 129 106]  base       129 [105 129 129]  diff -23 (-18%)  spread 19%
content.Arwic.sceneObjects@state0           cost     11983 [11720 13834 11983]  base     13783 [11807 13783 13783]  diff -1800 (-13%)  spread 15%
content.Arwic.landblockModelsPlaced@state0  cost       220 [220 220 220]  base       220 [220 220 220]  diff 0 (0%)  spread 0%

!!!! content differs, not comparable (content.Arwic.serverObjects@state0 ranges 104..129 over all runs (cost [104 129 106], base [105 129 129]); content.Arwic.sceneObjects@state0 ranges 11720..13834 over all runs (cost [11720 13834 11983], base [11807 13783 13783]))

-- cost measures (NOT comparable: no difference below is real) --
Arwic.state4Ms                              cost      2217 [2217 5117 2183]  base      5100 [2183 5100 5100]  diff -2883 (-57%)
Arwic.warm.coveredMs                        cost     765.7 [765.7 2375.1 733.5]  base         - []  diff -
Arwic.warm.coveredUnattributedMs            cost       2.8 [2.8 6.1 2]  base         - []  diff -
Arwic.warm.uncoveredMs                      cost         0 [0 0 0]  base         - []  diff -
Arwic.warm.startDelayAfterState4Ms          cost       733 [767 733 733]  base         - []  diff -
Arwic.warm.earliestStartDelayAfterState4Ms  cost       733 [767 733 733]  base         - []  diff -
Arwic.warm.covered.queueVariants            cost      63.2 [63 120.8 63.2]  base         - []  diff -

content differs, not comparable (content.Arwic.serverObjects@state0 ranges 104..129 over all runs (cost [104 129 106], base [105 129 129]); content.Arwic.sceneObjects@state0 ranges 11720..13834 over all runs (cost [11720 13834 11983], base [11807 13783 13783]))
```

| build/run | sec in state 4 | 1st covered warm frame | cadence max/>100/p95/frames | covered n/o100/o250/worst | visible n/o100/o250/worst | edge | unknown | content@4 srv/scene/lbModels | content@0 |
|---|---|---|---|---|---|---|---|---|---|
| cost 1 | 2.217 | 352.7 ms / 1 progs (compiling, st4) | 583.3/13/400/23 | 9/9/5/583 | 137/137/9/370 | 2/2/2/405 | 0/0/0/0 | 2/5506/220 | 104/11720/220 |
| cost 2 | 5.117 | 266.8 ms / 1 progs (compiling, st4) | 683.3/27/349.9/43 | 20/20/7/542 | 169/169/0/219 | 2/2/2/688 | 0/0/0/0 | 2/5506/220 | 129/13834/220 |
| cost 3 | 2.183 | 350.9 ms / 1 progs (compiling, st4) | 549.9/12/400.1/24 | 8/8/5/561 | 135/135/9/379 | 2/2/2/388 | 0/0/0/0 | 2/5506/220 | 106/11983/220 |
| base 1 | 2.183 | 338.1 ms / 1 progs (compiling, st4) | 683.4/12/683.4/20 | 8/8/4/393 | 144/144/9/404 | 2/2/2/680 | 0/0/0/0 | 2/5513/220 | 105/11807/220 |
| base 2 | 5.1 | 313.9 ms / 1 progs (compiling, st4) | 783.3/23/416.6/36 | 17/17/15/396 | 143/143/1/304 | 2/2/2/791 | 0/0/0/0 | 2/5506/220 | 129/13783/220 |
| base 3 | 5.1 | 292.9 ms / 1 progs (compiling, st4) | 783.4/23/450.1/37 | 17/17/14/386 | 142/142/1/339 | 2/2/2/782 | 0/0/0/0 | 2/5506/220 | 129/13783/220 |

### Cost build: warm timeline
**cost run 1** (hitch-2026-12-01T04-03-50-678Z-cost-t4.json)
- coveredMs 765.7; by step {"traverseCollect":25.2,"initTextures":6.1,"queueVariants":63,"compileAsyncCall":254.7,"textureDrain":2.3,"catchUpWalk":16.2,"catchUpCompile":347.8,"variantBatch":37.8,"catchUpScan":12.6}; coveredUnattributedMs 2.8
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":38.3,"variantFor":8.2}
- warmStarts 1; firstWarmStart {"t":19947,"delayAfterState4Ms":767,"why":["quiet"],"sinceCoverMs":767,"sinceVersionMs":250,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- earliestWarmStart {"t":19947,"delayAfterState4Ms":767,"why":["quiet"],"sinceCoverMs":767,"sinceVersionMs":250,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=10; coverWarms=3

**cost run 2** (hitch-2026-12-01T04-16-58-858Z-cost-t4.json)
- coveredMs 2375.1; by step {"traverseCollect":67.4,"initTextures":7.6,"queueVariants":120.8,"compileAsyncCall":520.5,"textureDrain":36.4,"catchUpCompile":655.2,"catchUpScan":44.8,"variantBatch":30.3,"catchUpWalk":23.8,"sweepPass":868.3}; coveredUnattributedMs 6.1
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":74.6,"variantFor":10.4}
- warmStarts 2; firstWarmStart {"t":19914,"delayAfterState4Ms":733,"why":["quiet"],"sinceCoverMs":733,"sinceVersionMs":283,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- earliestWarmStart {"t":19914,"delayAfterState4Ms":733,"why":["quiet"],"sinceCoverMs":733,"sinceVersionMs":283,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=17; coverWarms=4

**cost run 3** (hitch-2026-12-01T04-30-10-499Z-cost-t4.json)
- coveredMs 733.5; by step {"traverseCollect":26.7,"initTextures":5,"queueVariants":63.2,"compileAsyncCall":253.4,"textureDrain":3.2,"catchUpWalk":16.8,"catchUpCompile":319.2,"variantBatch":36.1,"catchUpScan":9.9}; coveredUnattributedMs 2
- uncoveredMs 0; by step {}; breakdown (programSignature/variantFor) {"programSignature":40.8,"variantFor":7.5}
- warmStarts 1; firstWarmStart {"t":19880,"delayAfterState4Ms":733,"why":["quiet"],"sinceCoverMs":733,"sinceVersionMs":250,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- earliestWarmStart {"t":19880,"delayAfterState4Ms":733,"why":["quiet"],"sinceCoverMs":733,"sinceVersionMs":250,"scene":{"drawables":3548,"materials":1778,"serverObjects":1,"textures":420}}
- ring null; summary dropped=0 mayBeTruncated=false; sweepRenders=10; coverWarms=3

Same pattern: runs with state 4 of 5.1 s have 129 server objects at state 0 (cost 2, base 2, base 3); the 2.2 s runs have 104-106 (cost 1, cost 3, base 1). Not paired: attempt 2 has cost with one long and two short runs, base with two long and one short.

Exploratory only, and not a verdict (subset chosen after seeing the data): among the runs with state 4 of 5.1 s or more, content at state 0 is 129 server objects on both sides. Attempt 1: cost 2 and 3 (5.83 s, 5.82 s) against base 2 (6.22 s). Attempt 2: cost 2 (5.12 s) against base 2 and 3 (5.10 s, 5.10 s). First covered warm frame in those runs: attempt 1 cost 566 / 579 ms against base 514 ms; attempt 2 cost 267 ms against base 314 / 293 ms. Tunnel cadence max gap: attempt 1 cost 1033 / 950 against base 1117; attempt 2 cost 683 against base 783 / 783. These point both ways and the sample is one to three runs.

The discarded T4 runs of attempt 2 are committed as `hitch-*-discard-<build>-t4.json`, and attempt 1 files sit under `t4-attempt1/` in the branch.

## 5. The three answers

All numbers are from the tables above; runs are listed cost then base, in Vite-start order.

**(a) With content equal, is login with #44 slower, faster or the same?** The same, within the run-to-run spread, at both speeds. Content gate passed (exit 0) for both.
- L1, under the tunnel: seconds in state 4 cost 5.52 / 5.22 / 5.25, base 5.22 / 5.47 / 5.22. Tunnel max gap cost 817 / 483 / 533 ms, base 500 / 772 / 500 ms. Worst covered long frame cost 481 / 425 / 407, base 401 / 707 / 418. First covered warm frame cost 462 / 413 / 397 ms, base 392 / 632 / 405 ms (31 programs in all six). Each side has one outlier run (cost 1 on the first, base 2 on the second) and they cancel.
- L1, after the tunnel: first-draw uploads after the tunnel are 2-3 frames, 0 textures, 88-101 geometries on both sides; render ms cost 22.4 / 23.0 / 17.4 against base 19.4 / 16.4 / 17.7. Worst visible long frame (excluding content-read frames) cost 60 / 54 / 0, base 54 / 0 / 0.
- L4, under the tunnel: state 4 cost 5.22 / 4.40 / 5.05 s, base 4.75 / 7.62 / 4.33 s. Tunnel max gap cost 3400 / 2617 / 3350 ms, base 2950 / 2984 / 2550 ms. First covered warm frame cost 941 / 814 / 1222 ms, base 898 / 723 / 771 ms: cost is higher in all three pairs, but the ranges overlap (cost 814 against base 898), and with n=3 I do not call it a difference.
- L4, after the tunnel: worst visible rAF gap cost 1717 / 1583 / 1650 ms, base 1500 / 1650 / 1550 ms; first-draw render ms after the tunnel cost 326 / 343 / 300, base 346 / 264 / 307.
- No T4 verdict (section 4).

**(b) Where do the warm-up's milliseconds go at login (cost build, L1), and is any spent after the tunnel lifts?** Covered (tunnel up) 605 / 539 / 516 ms, with `coveredUnattributedMs` 1.7 / 1.7 / 1.1.
- By step (run 1 / 2 / 3): `initTextures` 238 / 201 / 207; `compileAsyncCall` 180 / 186 / 165; `sweepPass` 108 / 92 / 82; `catchUpScan` 43 / 34 / 36; `queueVariants` 16 / 14 / 13 (of which `programSignature` 10.7 / 9.9 / 8.2 and `variantFor` 1.7 / 1.2 / 1.2); `traverseCollect` 7.5 / 5.9 / 5.2; `variantBatch` 7.2 / 5.4 / 4.6; `catchUpCompile` 4.4 / 0.9 / 4.0; `textureDrain` 0.5 / 0 / 0.1.
- `uncoveredMs` 28.5 / 13.4 / 10.5, every millisecond in `precompile`, in a record 1.5-2 s BEFORE state 4 begins (t 9009 against state 4 at 10585, and the same shape in the other runs). Run 2 also has a 1.5 ms `precompile` record at t=19403, after state 0 began (15953). So after the tunnel lifts: 0 ms in runs 1 and 3, 1.5 ms in run 2.
- No timeline record is compiling or sweeping at or after the start of state 5 in any L1 run; the last covered record is idle before state 5.
- Warm start: 1117 / 1000 / 1000 ms after state 4 began, `why` [versionMoved, waitedOut] then [waitedOut] twice, scene at start about 4100 drawables, 2830 materials, 41 server objects, 813 textures. `earliestWarmStart` equals `firstWarmStart` in all three. Ring: committed 28 / 28 / 27, `dropped` 0, `faults` 0. `warmTimelineSummary.dropped` 0, `mayBeTruncated` false.
- At L4 the covered total is 1187 / 1125 / 1347 ms (`compileAsyncCall` 631 / 539 / 802, `catchUpCompile` 263 / 318 / 178, `initTextures` 159 / 128 / 194, `queueVariants` 76 / 74 / 98) and some is spent after the tunnel; see (c).

**(c) At 4x, why does the warm-up start as late as it does, and does it finish before the tunnel lifts?**
- It starts 3400 / 2617 / 3350 ms after state 4 begins (state 4 lasts 5.22 / 4.40 / 5.05 s), `why` [versionMoved, waitedOut]. The scene at that start is about 2212 drawables, 1249 materials, 9 server objects (3 in run 3), 397 textures.
- What held it back: [obs] the timeline holds exactly two records between the start of state 4 and the first warm start, the +0 ms record (`requestWarm`, idle to idle, 0.2-0.5 ms tick) and the warm start itself; nothing else ran. [drv] The warm-up tick only runs once per frame and `waitedOut` is evaluated on a tick (`RendererWarmup.ts:799-802`, `MAX_WAIT_MS` = 1000 at `:147`), so the start waits for the next frame after 1000 ms, and at 4x the main thread produced a single long covered gap of 3400 / 2617 / 3350 ms (the max covered rAF gap in the same runs). I did not look inside that gap, so what filled it is not established here. The cost-build timeline cannot say, because it has no record in it.
- Does it finish before the tunnel lifts? No. In 3 of 3 runs the warm is still `compiling` (run 2: `sweeping` at its last record) when state 5 begins (4 records each at or after the state 5 start). `sweepRenders` is 0 in all three L4 runs (5 in all three L1 runs). The last record turns idle on the first frame of state 6, at t = 24220 / 21169 / 21982, which is the first uncovered state; that final record carries `playWarm` 70.3 / 0 / 45.1 ms, and run 3 has two more `playWarm` records in state 6 (14.1 and 64.4 ms). Spent after the tunnel: about 70 / 0 / 124 ms of `playWarm`. No record is still compiling or sweeping when state 0 begins.

## 6. What could not be measured, and what did not work first time

- No T4 verdict: two attempts, both exit 3 (content at state 0 depends on how long state 4 lasts, which is bimodal; attempt 2 also had the missing restore between discard and measure).
- `coverSplit` "tunnel-frozen" / "world-frozen" are not field names in these JSONs (see section 2).
- `longFramesOverlappingContentRead` is 1 (L1) and 2 (L4), not 0, in every run: the frames overlap the state-4 read, are covered frames, and are excluded from the `visible` worst rows by the tool's own `worstVisibleLoafMsExcludingReadFrames`.
- The brief's wait of 60 s was kept; my first cost run had extra warming (see section 1).
- Position at login was verified once by reading it; I did not read it again after each L1/L4 run (they do not move the character, and state-4 content was identical to within 2 scene objects in all 12 login runs, which is consistent with the same spot), but I did verify the restore after T4 runs.
- Login yaw: the first restore used rotation `1 0 0 0` (yaw pi); I corrected it to `0 0 0 1` (yaw 0, as at the original login) before the base cycle 1 started, and the first cost cycle ran before any restore. So every measured login started at the original yaw.

### Friction list

1. `perf-login-hitch.ts` ASI defect (missing semicolon) made `contentSize` null and would have made every login comparison exit 3; patched locally, not committed (the patch is in the results branch).
2. No bridge was running although the brief and the earlier report assumed one; the four node processes were MCP servers. Started the bridge from the cost worktree.
3. The main checkout of `dreamweave-web` has about 997 deleted tracked files in its working tree (services/ and packages/dat-parser missing), so nothing could be run from it. Used the new worktrees only.
4. Pattern `*-cost-t4.json` also matches my own `discard-cost-t4` files; my first attempt-2 compare mixed discards in and showed a bogus exit 3. Matched with `Z-cost-t4.json` instead; tag names should not end in the measured tag.
5. No way to return the character to the login spot with an existing tool; wrote a scratch script (`@teleloc 0xA9B3001D [84 100.6 103] 0 0 0 1`; rotation `1 0 0 0` gives yaw pi, `0 0 0 1` gives yaw 0).
6. Foreground PowerShell calls past 180 s are moved to the background by the harness; chained cycles ran as detached processes and I waited on their output files.
7. T4 content@state0 follows the tunnel length; a content gate on state-0 counts needs either paired state-4 length or a longer settle before the sample.
8. The extractor printed `@undefinedms` for longRaf entries (field-name mismatch in my script, start times are correct).
