# Plan: overnight perf lab for dreamweave-web (perf-lab)

Status: APPROVED by the owner 2026-12-03 (open questions resolved in section 7). Written by the architect agent from the owner-approved scope; open questions in section 7.

## 1. Problem and goals

Claude agents need to run performance experiments unattended overnight. Each experiment states a hypothesis, implements it in its own worktree and measures it against base on named scenarios. Cost is attributed only from a symbolicated profile, from FramePhaseTimer phases, or from an ablation measured against a noise floor. Fidelity is checked with pixels, and everything lands in a ledger and a morning report where the owner accepts or rejects each change.

Owner rule on attribution: counts (objects animated, draw calls) are context only, never evidence of cost. Every cost claim comes from (a) a symbolicated CPU sampling profile, (b) FramePhaseTimer wall-clock per phase, or (c) an ablation A/B against a measured noise floor. Ablation is the only source that attributes shared paths (matrix walk, draw submission) to an object kind.

**Non-goals:**
- No player-facing HUD.
- No change to deployed diagnostics defaults.
- No automatic merge or deploy. Every PR stays draft until the owner accepts it.
- No fix that trades fidelity for speed. Those become proposals only.
- No ACE-side work in v1 (a population freeze inside ACE is an open question).
- No replacement for Tier 0 `draw-census --check`. It stays the first gate.

## 2. Current state

**Most of the measurement layer already exists, spread across one-off tools:**
- **Same-session A/B.** `tools/lib/inline-ab.ts:1-19` (`pixelAB` with frozen clocks and a repeat control, `speedAB` with interleaved slices recording frameStep, render and rAF). Also `frozenTask` (`:59`) and `hideParticlesTask` (`:34`).
- **Scene shape plus pins.** `SceneDef` in `tools/lib/gfx-ab-lib.ts:13-38` (teleport, timeOfDay, dayGroup, look) and `SCENES` (`:81`); `HIDE_SKY_EMITTERS_JS` (`:69`).
- **Census pins.** `tools/draw-census-live.ts:438-455` pins `?degmul=1`, `?renderAdapt=0`, the preset tier row and LDD, and dumps a CreateObject fixture.
- **Tier rows.** In `packages/renderer/src/dreamweave/gfx/qualityTiers.ts:19-22`.
- **Phase timer.** `FramePhaseTimer` is exposed as `__ac.framePhases` (`packages/renderer/src/main.ts:22648`). It has 17 phases (`packages/renderer/src/telemetry/MainThreadCost.ts:22-42`), and `render` is one undivided block (`:41`). measure-perf and hitch-probe already read it per frame (`tools/measure-perf.ts:311-313`).
- **CPU profile.** `tools/perf-profile.ts:44-50` records a CDP profile keyed by `functionName file:line`, with no source-map step. The area buckets live in `tools/lib/profile-area.ts:15-34`. Build sourcemaps are on (`vite.config.ts:90`). `source-map-js` is only a transitive dependency.
- **Diagnostics in harness builds.** A production-shaped build with `VITE_ACJS_URL_OVERRIDES=1` keeps diagnostics (`tools/lib/diag-build.ts:12-13`). Tool URLs add `?diag=1` themselves (`tools/lib/game-session.ts:213`).
- **Named-switch prior art.** `perfSwitchOn`/`pagePerfSwitch` (`packages/renderer/src/dreamweave/perf/perfSwitch.ts:36,45`). These are URL switches, read once per page load, so they cannot be toggled inside a session.
- **Live handles reachable from tools.** `__ac.serverObjectManager`, `landblockObjects` and `buildingsPool` (`main.ts:22663,22678,22700`). The frame loop calls `serverObjectManager.updateAnimations(dt)` as an instance method (`main.ts:21998`), so a page task can stub it without any game diff.
- **Chat hook point.** The DreamWeave routing runs before `retailCommands.onChatCommand` (`main.ts:16114-16129`). The browser-download pattern to copy is `closeChatLog` (`main.ts:15987-15997`).
- **Population tools.**
  - `tools/cleanup-probe-spawns.ts` and `deleteSpawnsNear` (`tools/lib/game-session.ts:1105`).
  - A content comparability gate exists (`tools/perf-compare.ts:229-235`).
  - The bridge `health` WebSocket returns a session count (`tools/recreate-ace-server.sh:22-23`).
  - `local-gpu-perf` uses `lsof` on :9090 instead (`tools/local-gpu-perf-lib.sh:25-35`), which cannot see sockets on the Windows side.
- **Locks and accounts.**
  - The perf account is `perfacjs` / `Perf Bench` (`tools/lib/account-lock.ts:51-53`). Exit 75 means another tool holds it.
  - There is a live-stack `flock` and a port check (CLAUDE.md), and a machine-wide vitest lock at `/tmp/acjs-vitest.lock` (`tests/_harness/suite-guard.ts:24`).
- **Workflow scripts.** dreamweave-web has no `.claude/` directory and no workflows. `tools/gpu-queue.mjs` is a Mac-oriented job queue.

## 3. Options

Choosing how to compare two builds (base sha vs candidate sha):

- **A. Sequential sessions, one origin, cached production builds (recommended).**
  - Each sha is built once into a cache. One static server on a fixed port swaps its root between sessions, so OPFS, the imported game files and the shader cache are shared.
  - Sessions run ABBA-ABBA, and each session runs every scenario after one login.
  - The noise floor comes from A/A runs (base vs base).
  - Cost: about 1 minute of login per session. Variance between sessions is the dominant noise, and the A/A floor measures it.
- **B. Both builds in one session (two tabs or two accounts).** ACE allows one session per account, and a second account shows up in the first one's scene and competes for the GPU. Rejected.
- **C. Dev server per side.** Names come for free with no symbolication, but unbundled ESM is not what players run. Keep it only as a fallback: `--serve dev`.

Ablations run within one build, in one session, as interleaved slices (the `speedAB` shape but standing still). That makes them the cheapest and cleanest attribution. They are page tasks in `tools/`, with zero game diff wherever a handle is exposed. A game-side hook (`dreamweave/perf/ablationHooks.ts`, gated by the `perfSwitch` rules) is added only for closures such as `updateBuildingShells` (`main.ts:22000`).

## 4. Technical plan (PRs, each independently mergeable)

### Wave 1 (parallel, 3 agents)

**PR1 Scenario library (scope 1, worker).**
- Files: `tools/lib/perf-scenario.ts` (types, validate, `gotoScenarioTask`, `applyPinsTask`), `tools/perf-scenario.ts` (`list | goto <name> | import <file> | check`), `perf-lab/scenarios/*.json`, `perf-lab/sets.json`.
- Seed scenarios: `holtburg-town-view` (0xA8B5 facing town), `holtburg-away`, `a9b4-census`, `dungeon-1`.
- Sets: `smoke` (2), `town` (2), `nightly` (all).
- Reuse `SceneDef` fields and the census pins: `cameraZoomToJs` and `setDegradePrefs` as draw-census-live applies them.
- Schema (v1):

```json
{"schema":1,"name":"holtburg-town-view","teleport":"@teleloc 0xA8B5xxxx [x y z] qw qx qy qz",
 "heading":210,"pitch":-8,"cameraDistance":12,"preset":"high",
 "tier":{"landscapeDrawDistance":15,"degradeDistance":100,"adaptiveDegrade":true,"adaptiveDegradeBias":1},
 "pins":{"degmul":1,"renderAdapt":0,"timeOfDay":0.5,"dayGroup":0,"skyEmitters":"hidden"},
 "population":{"mode":"live|hidden","expect":{"radiusM":60,"byWcid":{"...":3},"tolerancePct":10}},
 "measure":{"settleMs":15000,"secs":20,"throttle":1,"motion":"still|turn"},
 "source":{"capturedFrom":"stage|prod|local","buildId":"...","at":"ISO"}}
```

- Verify: a selftest of validate plus a round-trip; the live line `perf-scenario.ts goto holtburg-town-view` must report every pin held (exit 3 otherwise).

**PR3 Frame recorder plus symbolicated profiles (scope 2a, worker).**
- `tools/lib/perf-frame-recorder.ts`:
  - Records per frame: every FRAME_PHASE, a split of `render` into `render.matrix` and `render.submit` (it wraps `scene.updateMatrixWorld` and `renderer.render` the way `speedAB` wraps render, `inline-ab.ts:406`), the rAF interval, `renderer.info` and the deg_mul trace.
  - Counts go under a `context` key. The schema gives them no cost fields.
- `tools/lib/perf-profile-lib.ts`:
  - Captures the CDP profile in a window separate from the timing window, because sampling perturbs timing.
  - Symbolicates with `source-map-js`, which becomes an explicit devDependency.
  - Provides `selfMsPerFrame` by original `fn file:line` and `profileDiff(a[], b[], aaFloor)`.
- Verify: a selftest with a fixture minified bundle plus its map. The original name must come back, and the test must fail when the map is dropped (mutation).

**PR6a Stats (scope 3 core, worker).**
- `tools/lib/perf-stats.ts`:
  - Per-session medians.
  - Difference of medians with a session-level bootstrap CI, using a seeded mulberry32 and no `Math.random`.
  - `noiseFloor(aaPairs)` = 95th percentile of the absolute A/A delta.
  - `verdict` returns improved, neutral, regressed or pixels-changed. It needs the CI to exclude 0 AND the absolute delta to exceed the floor.
- Verify (mutation-proven selftest):
  - A planted +2 ms shift in synthetic data is regressed in at least 95 of 100 seeded trials.
  - A/A data is neutral in at least 95 of 100.
  - Removing the noise-floor clause must make the A/A assertion fail, and so must swapping the CI to a frame-level resample, which ignores autocorrelation.

### Wave 2 (after PR1 and PR3; live checks serialized)

**PR2 Capture-from-live (scope 1b, worker; one line in main.ts).**
- `packages/renderer/src/dreamweave/perf/scenarioCapture.ts`: a pure `buildScenario(state)` plus `perfViewChatHandled(message, deps)`.
- `/perfview save <name>` downloads `dwscene-<name>.json`, with the population census filled in as context.
- Gated on `diagnosticsOn()`. One guarded call in main.ts before `automationChatHandled`.
- `perf-scenario.ts import` validates the file and writes it to `perf-lab/scenarios/`.
- Verify:
  - vitest on the builder and routing function (no source-grep tests), plus `npx tsc --noEmit`.
  - The PR's how-to-test line: the owner on stage with `?diag=1` runs `/perfview save test`, then `import`, then `goto` reproduces the view.

**PR4 Ablation catalog (scope 2b, engineer).**
- `tools/lib/ablations.ts`: each entry is `{name, apply, revert, control}`.
- v1 catalog: `objects.anim` (stub `updateAnimations`), `objects.hidden`, `buildings.hidden`, `scenery.hidden`, `terrain.hidden`, `particles.hidden` (reuses `hideParticlesTask`), `sky.hidden`, `hud.hidden`, and `render.null` (`skipDraw`, the null-draw control).
- `tools/perf-ablate.ts --scenario <n> --ablate a,b [--slices 8 --slice-ms 4000]` (default 8 slices per arm, owner ruling 2026-12-04) alternates base and ablation slices standing still, adding base/base slice pairs as the within-session floor.
- Each ablation's `control` asserts the effect actually happened: the hidden draw bucket goes to 0, the animation clock stops, or the draw count drops. A failed control refuses the row (exit 3).
- Verify: a unit test that apply then revert restores the identical scene fingerprint; live: `perf-ablate --scenario holtburg-town-view --ablate objects.anim,objects.hidden,buildings.hidden,render.null`, one run under the live-stack lock.

**PR5 Deterministic world plus preflight (scope 4, worker).**
- `tools/lib/perf-preflight.ts`:
  - Bridge sessions through the `health` WebSocket. Nonzero sessions other than our own means skip.
  - Windows idle time through `powershell.exe` `GetLastInputInfo`. Under 20 minutes means skip.
  - `acclient.exe` running means skip.
  - Ports free (`ss -ltn`), the live-stack `flock`, and the vitest lock held for the whole measurement.
- `tools/lib/population.ts`:
  - The fingerprint is server objects within the scenario radius, by wcid and count, plus a hash of 1 m-rounded positions.
  - `comparable(a, b, tol)` follows the perf-compare gate.
- `tools/perf-world-reset.ts`: runs `cleanup-probe-spawns`, then waits for the population to settle.
- Verify:
  - Selftests with stubbed commands.
  - A planted mutation: a stubbed recent input must skip.

### Wave 3

**PR6 `perf-ab` (scope 3, engineer).**
- CLI:

```
perf-ab --base <sha> --cand <sha> --scenarios <set|a,b> [--sessions 3] [--max-sessions 6]   # --sessions = START per arm (min 3), cap per arm
        [--screen <ablation>] [--min-target-ms 0.5] [--no-pixels] [--allow-wide] [--label L] [--budget-min 35]
perf-ab --aa --base <sha> --scenarios <set|a,b> [--pool 20] [--budget-min 70]               # build or extend the stored A/A floors
```

**Owner decision 2026-12-04: LEAN defaults (the lean rules below replace the original `--sessions 4`, `--budget-min 90` shape; recorded in section 7).** Prior GPU tests were drawn out and overkill, so `perf-ab` is cheap by default and spends more only when the evidence asks for it:
1. **Screen first.** `--screen <ablation>` names the cost the candidate targets. Before any A/B login, `perf-ab` reads the latest perf-ablate result for that scenario and ablation from `/home/danie/perf-lab/runs` (or runs one with the lean 8-slice default when none is under 7 days old) and SKIPS the A/B when the targeted cost's CI upper bound is below `--min-target-ms` (default 0.5 ms per frame): verdict `screened-out`.
2. **Stop early.** The run starts at 3 sessions per arm (ABBA order, cut in pairs: base,cand then cand,base ...), looks, and adds ONE pair (one session per arm) at a time only while a scenario is undecided, up to `--max-sessions` (default 6). A scenario is decided early when it clears the interim bar, when `|delta|` is within half the floor (neutral), or on pixel evidence. A decided scenario stops being measured.
3. **Optional stopping is corrected, and the correction is calibrated.** Looking after every pair inflates the plain verdict's false-positive rate, so interim looks judge against floor x 2.0 and the last allowed look against floor x 1.0 (`INTERIM_FLOOR_MULT`, `FINAL_FLOOR_MULT` in `tools/lib/perf-ab-lib.ts`; owner decision 2026-12-04 with a pool of 20 A/A sessions, `DEFAULT_AA_POOL`; the original build shipped 2.5 / 1.5 with a pool of 10), both through `compareArms`. `tools/perf-ab.selftest.ts` drives the real `runAb` on sessions recorded by the real frame recorder and requires the A/A false-positive rate of the WHOLE procedure (a decisive verdict in either of two scenarios) at or below 5% as a Wilson 95% upper bound; with the correction removed (`PERF_AB_MUTANT=no-correction`) it exceeds that and the selftest fails. Measured numbers are in the PR6 description. The floor multipliers also absorb the estimation error of a floor pooled from about 10 A/A sessions: in the same simulation a pool of 20 sessions with multipliers 2.0 and 1.0 also held the false-positive rate under 5% and raised the power for a 3 ms effect from 55% to 75%; the shipped constants stay valid for any pool of 10 or more. Review round 1 (2026-12-04) measured this on a pool of 300 simulated floors rather than 40: the shipped 2.5 / 1.5 with a 10-session pool gives a whole-procedure false-positive rate of about 1% (the earlier 2.6% was a 40-floor sampling artefact), still 5.0% to 7.8% in the lowest 5% to 10% of floors (reported, not asserted: about 100 trials per tail), and the same simulation with a 20-session pool and 2.0 / 1.0 gives 2.0% overall with 43% / 78% power at +2 / +3 ms against 22% / 54%. The 5% bound covers the perf path only: `pixels-changed` has its own p99 A/A floor. The screen resolves sub-ms costs within one session while the A/B resolves about 1.0 x the floor (`FINAL_FLOOR_MULT` x the floor, `minDetectableMs`); a neutral A/B is read accordingly. Review round 2 replaced the reject-only regime guard by scaling the floor with the run's own spread (`REGIME_MODE` 'scale', chosen by simulation, numbers in `perf-lab/README.md`): it keeps the false-positive rate per run among reported verdicts under 5% at 1.5x and 2x the session sd (3.3% and 2.9% at 1500 trials), and it covers only noise the pool's spread shows. It costs power (about 4 points at normal noise, about 18 at 2x the session sd; the +3 ms power is about 68-75%), the neutral zone scales with the floor, and its blind spot is a candidate that adds session jitter: that widens its own floor and lowers its own power (at +3 ms with 2x candidate spread, 66% drops to 48%); these three figures are the 2026-12-04 re-check's measurements.
4. **Reuse the noise floor.** A/A floors live in `/home/danie/perf-lab/floors/<key>.json`, keyed by machine fingerprint + scenario + tier/settings hash + sessions-per-arm, with a date, and are reused while under 14 days old; a missing or stale floor makes the scenario `not-comparable (floor missing|stale)` and a candidate run NEVER rebuilds one. `--aa` builds (or extends a fresh pool, or rebuilds a stale one) from base-vs-base sessions: a pool of 20 sessions (owner decision 2026-12-04) gives far more than the 20 distinct A/A pairs perf-stats needs and a floor estimate good enough for the 2.0 / 1.0 multipliers, so a floor costs 20 sessions (about 57 minutes for two scenarios with pixels), not 40.
5. **Caps.** At most 2 scenarios per candidate by default (`--allow-wide` for more); `--budget-min` defaults to 35 per candidate (70 for `--aa`: a 20-session pool of two scenarios with pixels is 56.7 minutes by the session estimate, plus about 20% slack). A default 2-scenario run is estimated at 17.0 / 22.3 / 27.7 / 33.0 minutes for 3 / 4 / 5 / 6 sessions per arm, so 35 reaches the cap of 6. Before each pair the run checks that an estimated pair still fits; if not it stops and every undecided scenario is `undecided (budget)` with what was measured. The budget is charged with session wall time and a screening ablate run, not with builds or lock waits, and is never extended.
6. **No heavy captures by default.** The CPU profile window and the pixel capture happen ONCE per arm (the first session of each), never every session; `--no-pixels` skips pixels. `--aa` captures pixels in every A session to build the pixel floor.
Verdicts: improved / neutral / regressed / pixels-changed / not-comparable (reason) / undecidable / screened-out / undecided (budget). The population gate runs per session (drift makes that scenario `not-comparable`). Each sha is built once into `/home/danie/perf-lab/builds/<sha>` and served by one static server on a fixed port; every session takes the live-stack lock and a fresh preflight.

- Pieces:
  - `tools/lib/build-cache.ts`: temporary worktree at the sha, `npm ci`, `vite build` with `VITE_ACJS_EDITION=dreamweave VITE_ACJS_URL_OVERRIDES=1`, dist copied to `~/perf-lab/builds/<sha>/`, worktree removed. It never symlinks node_modules.
  - A static server, plus Edge on Windows: headless on the real GPU, muted.
  - Sessions ABBA. Per scenario: settle, recorder window, profile window, and frozen pixel captures.
  - `tools/lib/perf-pixels.ts`:
    - Captures use `frozenTask`, particles and sky emitters hidden, and the scenario look.
    - It masks pixels under server-object projected spheres unless population is `hidden`.
    - Comparison uses pixelmatch against the A/A pixel floor and a `render.null` control.
- Writes `~/perf-lab/runs/<label>/result.json`, `report.md` and PNGs.
- Result schema:

```json
{"schema":1,"base":"sha","cand":"sha","machine":{"gpu":"ANGLE (...)","host":"..."},
 "sessions":[{"side":"base","i":0,"preflight":{},"population":{}}],
 "scenarios":{"<name>":{"comparable":true,
   "frame":{"baseMedMs":0,"candMedMs":0,"deltaMs":0,"ci95":[0,0],"noiseFloorMs":0},
   "phases":{"anim":{"deltaMs":0,"ci95":[0,0]},"render.matrix":{}},
   "profileDiff":[{"fn":"updateAnimations src/world/ServerObjectManager.ts:812","deltaMsPerFrame":0}],
   "ablations":{"objects.anim":{"deltaMs":0,"ci95":[0,0],"control":"pass"}},
   "pixels":{"maxD":0,"diffPct":0,"aaFloorPct":0,"masked":true},
   "context":{"serverObjects":0,"drawCalls":0},
   "verdict":"improved|neutral|regressed|pixels-changed|not-comparable"}}}
```

- **Planted-regression acceptance (part of this PR's how-to-test, live):**
  - `tools/perf-ab-acceptance.sh` creates throwaway commits on top of base:
    - (a) a 2 ms busy-wait in a named function inside the `anim` phase;
    - (b) a visible pixel change (one material colour shifted by more than 20 levels);
    - (c) no change.
  - Pass requires all of:
    - (a) is regressed, with `anim` and the planted function name as the top profile mover;
    - (b) is pixels-changed;
    - (c) is neutral;
    - `--aa` is neutral.
  - Mutation: lower the busy-wait to below the floor and it must read neutral, which proves the floor is applied.

### Wave 4

**PR7 Ledger, runner, report (scopes 5-7, worker for code; the orchestrator writes doctrine).**
- `perf-lab/backlog.json`, one entry per hypothesis: id, statement, cost evidence citing an ablation, profile or phase, `fidelity: transparent|tradeoff`, scenarios.
- `tools/perf-lab.ts`:
  - `night` loops preflight, perf-ab per queued candidate branch, ledger entry and report. It obeys a time budget and pauses or retries when preflight says skip.
  - `ledger check <id|text>` refuses a hypothesis already shelved unless `--retry --why`.
  - `report --night <date>` writes `~/perf-lab/nights/<date>.md` plus one self-contained HTML (one card per experiment).
- Ledger entry, one JSON per experiment in `perf-lab/ledger.d/<date>-<slug>.json` so parallel writes never conflict:

```json
{"id":"town-null-draw-objects","hypothesis":"...","evidence":["ablation buildings.hidden -X ms"],
 "branch":"perf/x","pr":"Awful-Waffle-Rofl/dreamweave-web#N","base":"sha","cand":"sha",
 "result":"runs/<label>/result.json","verdict":"improved","perScenario":{},
 "decision":"pending|accepted|rejected|shelved","reason":"..."}
```

- The claude-side loop is `docs/perf-lab.md` plus a CLAUDE.md section, written by the orchestrator:
  - backlog, then an engineer in its own worktree implementing the hypothesis;
  - vitest, tsc and `draw-census --check`, then `perf-ab` (one live run at a time);
  - improved and pixel-identical leads to a draft PR; anything else is shelved with its numbers;
  - `tradeoff` becomes a proposal card only.
- Morning: the session's closing block carries one orange line per card ending `Choices: Accept | Reject`.

**PR8 First experiment: town view (engineer, through the runner).**
- Ablations at `holtburg-town-view` decide the hypothesis first, for example objects that draw nothing but are still walked and projected.
- Then the fix, then perf-ab against `town`. This is the end-to-end test of the whole loop.

**Order:**
- Wave 1 (PR1, PR3, PR6a) runs as 3 parallel agents.
- Wave 2 (PR2, PR4, PR5) runs in parallel too, but their live checks are serialized.
- Then PR6, PR7, PR8.

Statistics rules (PR6a review, 2026-12-03): `--sessions` is per arm; fewer than 3 sessions per arm is refused, fewer than 6 is flagged low-power. The noise floor needs at least 20 A/A pairs measured at the same sessions-per-arm, or the comparison is `not-comparable`. Pixels with no usable floor give the verdict `undecidable`. Reviewer calibration: the bootstrap CI alone over-reports at 2-4 sessions per arm (A/A false positives 32.8% / 9.9% / 6.8%); the CI-plus-floor conjunction held 0.9-2.9% at 3-8.

## 5. Invariants for fan-out

Every live tool (PR1 goto, PR4, PR5, PR6) must use the same:
- preflight call;
- `flock /tmp/dw-live-stack.lock`, taken by `runLive` from `tools/lib/perf-preflight.ts` (do not wrap a tool in `flock`; `runLive` takes it, and a nested `flock` deadlocks for 600 s);
- `AC_ACCOUNT_WAIT=600`;
- muted Edge flags;
- Windows-spelled `AC_DW_FILES_DIR_BROWSER`;
- scenario `applyPinsTask`, never their own pin code.

Every result type must keep counts under `context` and only phase, profile and ablation numbers under cost. All stats go through `perf-stats.ts`; no tool computes its own median or CI.

## 6. Risks and unknowns

- **Noise between sessions.**
  - At Holtburg the scene moves between renders even with clocks frozen (repeat diff up to 33 px), and Classic differed by up to 48/255 between gfx-ab runs.
  - So cross-session pixel diffs need the masked capture plus an A/A floor.
  - Where the pixel floor is above a change's own effect, the report must say "not decidable" rather than "identical".
- **Spawn build-up.** Server spawns pile up across sessions: they inflated a ratchet run's draws by 60%. The population gate turns that into `not-comparable` instead of a false verdict.
- **Night contention.** Other sessions' builds or tests may run at night. Holding the vitest lock blocks full suites only. Each session records Windows CPU load, and loaded sessions are discarded.
- **GPU availability on this PC.** The owner's Chrome may hold the GPU while idle. The idle-time skip covers active play, not a foreground game tab left open. Alternatives: a dedicated box or a cloud GPU.
- **Static serving unproven.** Unverified: whether a production build served statically can load game files through the DreamWeave import on the local stack. If it fails, use `--serve dev`. Resolved: it works, but the session URL needs `?debug=1` (a URL-overrides production build installs `window.__ac` only with it; without it the first live night, 2026-12-04, measured nothing). `sessionGameUrl` in `tools/lib/perf-ab-session.ts` adds it. Verified live on the night of 2026-12-04/05, which measured four candidates through the static server (night report 2026-12-05, kept under the owner's perf-lab nights folder, not in git).
- **Absolute ms differ from prod.** Harness builds keep diagnostics while deployed builds do not. Both sides of an A/B carry it equally, so absolute ms will not match prod.
- **WSL/Windows split.**
  - A `\\wsl.localhost` dat path imports as empty files, and a `/dev/tcp` probe can hang.
  - `lsof` in WSL cannot see the bridge on Windows, so preflight uses the `health` WebSocket.
- **Fidelity edge cases.**
  - An ablation changes pixels on purpose, so ablation code must never enter a shipping path; `perfSwitch` hooks honour `=1` only where URL overrides are on.
  - Pinning adaptive degrade and render adapt hides fixes that act only through them, so a scenario may set `"adaptive": true` and report the deg_mul trace.
- **Workflow scripts.** dreamweave-web has no `.claude/workflows`. The plan does not depend on one: the runner is `tools/perf-lab.ts` plus the orchestrator's loop.

## 7. Owner decisions (2026-12-03)

1. Overnight runs use this PC; preflight skips while the owner has given input in the last 20 minutes, a game session is open on the bridge, or acclient.exe is running.
2. `/perfview save` is available on pages loaded with `?diag=1` AND to staff accounts without it.
3. Run artifacts and nightly reports go under `/home/danie/perf-lab`; the ledger (`perf-lab/ledger.d/`) is committed to the repo.
4. **Owner decision 2026-12-04, LEAN defaults for `perf-ab`** (PR6): screen first (`--screen <ablation>`, `--min-target-ms` 0.5, skip when the targeted cost's CI upper bound is below it); start at 3 sessions per arm and add one pair at a time up to `--max-sessions` 6 while undecided, with the stopping rule calibrated by simulation so the A/A false-positive rate of the whole procedure stays at or below 5%; reuse stored A/A floors (under 14 days; never rebuilt inside a candidate run, `--aa` builds them); at most 2 scenarios per candidate (`--allow-wide` otherwise) and a 20 minute budget per candidate, stopping as `undecided (budget)` rather than extending; CPU profile and pixel capture once per arm, not every session. Details and measured numbers: section 4 PR6.
5. **Owner decision 2026-12-04 (review of #184): pool 20 with multipliers 2.0 / 1.0, default budget 35 minutes, regime guard limit 2.0.** `DEFAULT_AA_POOL` 20 (`tools/lib/perf-floor.ts`), `INTERIM_FLOOR_MULT` 2.0 and `FINAL_FLOOR_MULT` 1.0 (`tools/lib/perf-ab-lib.ts`) replace the 10 sessions with 2.5 / 1.5 of the first build; `DEFAULT_BUDGET_MIN` 35 and `DEFAULT_AA_BUDGET_MIN` 70 replace 20 and 45; `REGIME_RATIO_MAX` stays 2.0 (the 1.5 in the review false-alarmed on 28% of null runs). Selftest numbers for these defaults are in the PR6 description and `perf-lab/README.md`. Review round 2 (re-review of c458b5a): the regime guard became the `scale` mode (the 2.0 limit no longer applies to the shipped mode); the page origin is part of a floor's identity; builds run after the screening (a fully screened-out run builds nothing) and before the first session, outside the live-stack lock and at low CPU and IO priority (`nice -n 19`, `ionice -c3`); a floor stores the median body wall of its A/A sessions (not the lock wait) for the budget estimate.
