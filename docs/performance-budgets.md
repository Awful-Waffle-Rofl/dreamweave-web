# Performance Budgets

Standing parameter of the iteration loop (Jake, 2026-08-23): "this is an old,
arguably ugly game — we should aim for pretty high performance benchmarks."

## The covenant: fidelity is not a performance lever

**No shortcut that sacrifices game fidelity or UX is a valid perf fix.**
Forbidden moves: removing/simplifying DAT-mandated visuals or effects, reducing
draw distance below retail, skipping animation/particle work, debouncing or
coalescing UI updates in ways a player could notice, lowering texture
resolution, culling that pops visibly. Perf fixes must be *transparent*:
batching, caching, pooling, async/off-thread work, algorithmic fixes. Every
perf change passes the SAME live visual verification + side-by-side as any
visual change — if the screenshots differ, it's not a perf fix, it's a
regression. If a genuine fidelity/perf tradeoff ever seems necessary, file it
with evidence and STOP — Jake decides.

Retail's own distance rules are fidelity, not a trade. The retail client leaves a physics object more than
96 m from the player inert (`CPhysicsObj::update_object @ 00515d10` clears its active bit, and
`UpdateObjectInternal @ 005156b0` then skips its sequence, hooks, physics and MoveTo step), so porting that
rule (`dreamweave/perf/activityGate.ts`, `?activitygate=0` turns it off) is allowed and is not "skipping
animation work": the object looks and behaves as it does in the retail client. A rule is retail only if
the decomp shows it; a distance of our own choosing (the withdrawn 20 m idle freeze, perf-lab #221) is a
tradeoff and is Jake's call.

The animation LOD (`dreamweave/perf/animLod.ts`, `?animlod=<metres>`, default 80, `0` / `off` turns it off) is
such a tradeoff, and the owner approved it with the lever as his to tune: a creature that is standing still, is not
engaged and is past the lever holds its pose, and so does a looping DAT static. A creature that acts thaws (owner
ruling 2026-12-10): engaged means any of the player's selected or current target, another player, motions pending
(an attack or a cast on anyone arrives as the creature's own action motion), the moment it dies (a moment plus the
3 s tail, then it may refreeze), a combat stance, locomotion (a walk, run, sidestep or turn; postures such as sitting
freeze), or a body moved or turned by a server position, or any of these within the last 3 s. Combat stance,
locomotion and displacement count only inside the 96 m activity gate, since beyond it nothing is stepped. A held
creature therefore never glides on frozen legs. Hysteresis is 5 m. `acDebug.setAnimLod(m)` sets the lever live;
`acDebug.animLodCensus()` lists every creature and looping static with its distance; the perf-lab row is
`anim.lod.off`. Retail has no such rule for statics (`animate_static_object` has no distance gate).

## Perf testing standard: which check a change runs (2026-12-03)

Live GPU runs cost a game server, a browser, an account lock and often 30+ minutes each, and they
block other sessions. Most renderer changes move counted work (draw calls, scene nodes walked,
render passes), which a browser-free check measures exactly in seconds. So a change runs the
cheapest tier that can see its cost, and live runs are the exception, not the close-out ritual.

**Tier 0 - every PR touching renderer, world, streaming or gfx code. Required, no live stack.**
- `npx tsx tools/draw-census.ts --acgl2 --check`: what the @ac/acgl2 core draws (draws, triangles, GL calls,
  texture binds) for the Holtburg rows (per preset): streamed blocks and camera poses at each heading, from the real DATs
  (Node only, local, deterministic), against `tests/fixtures/draw-census/baseline-a9b4-acgl2.json`. Exit 3
  means a count rose (or a row dropped blocks): fix it, or land the rise deliberately with
  `--update-baseline` and put the diff in the PR body. The three.js census (a run without `--acgl2`, its
  baselines, the flood-off baseline and the live calibration) is retired: three no longer draws the world,
  so every three row counted zero. On the sim queue:
  `sim run --class work --caps node --no-offload ... -- bash tools/sim-draw-census.sh --acgl2 --check` (without
  `--no-offload` it may land on a GitHub machine, which has no game files, and exit 7 having checked nothing).
  The far-interior rule (`?farinterior=`, below) is ON by default too and is stamped in the baselines
  (`farInterior`: absent reads as off); `--no-far-interior` runs the old unlimited-distance walk and is
  never checked against a baseline.
- `matrixWalk` visits are a count of nodes visited, not CPU time: a fall in them is not a measured saving. Cost a
  walk or picking change with a same-process interleaved timing (`process.hrtime`) before building it.
- What `--check` covers is what its JSON says it covers: read the run's `notModeled` list and calibration
  line before trusting a green result for a change in one of those areas (a change there is Tier 1). It runs
  locally only, never in CI (CI has no game files and never will), and needs a `dat/` link in the worktree to a
  folder of client dats; without one it exits 2. Nothing runs it for you: the PR author does.
- A function-level CPU fix also gets an operation-count vitest (work removed, output identical),
  the shape of the 2026-11-15 fixes below, mutation-proved: break the fix, watch the test fail.
- The fidelity covenant above is unchanged: a fix that can change pixels still needs its pixel A/B.

**Tier 1 - one narrow live run, only when the cost is of a kind the census cannot see.**
The census does not see GC and allocation, game-code JS (animation, physics, network, UI, picking),
GPU shader / fill / overdraw cost, texture upload and program-link stalls, particles, nametags,
moving or spawning objects, dynamic resolution, or time of day and weather. A change whose cost is
one of those runs the narrowest tool once:

| change | run |
|---|---|
| new or changed shader, new GPU pass, gfx effect (a sim job through `tools/acgl2-live-twin.sh`) | `tools/gfx-ab.ts --effects <touched key> --scenes <scene> --expect-diff/--expect-none <control>` (per-effect on/off cost, see "Per-effect frame cost on acgl2") |
| per-frame game-code JS | `tools/perf-profile.ts --secs 6 --throttle 4 --yaw 210` |
| hitches, streaming, loading | `tools/hitch-probe.ts` at the one POI the change touches |
| memory, caches, disposal | `tools/perf-soak.ts --stops 3` |

Rules for every live run: its own pinned worktree, its own account (`AC_ACCOUNT`, or the tool's
default `PERF_ACCOUNT` in tools/lib/account-lock.ts, never an account a person is playing on),
started in the background with a stated time budget, and one live run at a time on the machine.

**Tier 2 - once per batch, not per PR.** The full `tools/measure-perf.ts --ratchet --throttle 4`
and `tools/perf-soak.ts --stops 8` run once over a batch of merged perf-relevant work (before a
release round, or when a batch of renderer PRs has landed), from one worktree at origin/main. A
regression found there is bisected with Tier 0 first, because the census answers in seconds.

**After release:** compare prod telemetry's per-phase work (`workMedianMs` and the phase split)
for the release's sessions against the previous release. That is the only number that comes from
players' own hardware.

**Keeping the census honest.** The three.js census's live calibration (`draw-census-live.ts` against the three draw census, and its calibration fixtures) is retired with that census. The acgl2 census takes its block set from the three-side pools and terrain data, so re-baseline it (`--acgl2 --update-baseline`) whenever the world wiring in main.ts changes what streams.

## Bars

**Real GPU (the actual bar, measured on the dev machine, visible tab):**
- Sustained 60 fps in normal play: frame p95 ≤ 16.7ms (idle/turning/running)
- Zero >100ms hitches in steady-state play; landblock-streaming hitches ≤ 50ms
- Portal transitions/login exempt from the hitch bar but must not grow

**Cloud (SwiftShader — FPS is meaningless there; these are the comparable
scene-cost budgets, from `tools/measure-perf.ts` render metrics):**
- Draw calls per frame: TARGET < 1,500 (stretch 800). Ratchet: never regress >10%.
  **TARGET MET 2026-09-07** (perf-2026-09-07T19-14-38-989Z.json): phase means
  736 idle / 1,176 turning / 644 running after the PERF.1 cross-landblock
  overlay pool (OverlayMergePool) — down from 13,559/16,463/15,368 at the
  2026-08-23 baseline (−92–96%). Stretch met at idle+running. Cross-run
  ratchet caveat: a same-code back-to-back run flagged +60% idle draw calls
  that decomposed entirely into +706 dynamic `part` meshes (server creature
  spawns accumulate while sessions keep Holtburg blocks active) plus two
  extra streamed landblocks — when the ratchet flags a regression, check the
  census `part`/`envcell` rows before blaming renderer code; the
  code-attributable delta lives in the deterministic static-mesh categories
  (blendmerge/roadmerge/sceneryinst/staticinst/bldginst) and in same-session
  point samples.
- Triangles: < 1.5M. Since 2026-09-07 the steady-state sits at ~1.03–1.06M:
  the PERF.1 cross-landblock scenery/statics pool (SceneryInstancePool) trades
  per-landblock frustum culling for one InstancedMesh per distinct
  (GfxObj, submesh) region-wide, so off-frustum instances are submitted
  (vertex-stage only, zero visible pixels) instead of culled. Accepted
  deliberately: draw calls fell 33–45% and renderJs p50 fell ~58% in the same
  run, and the count is heading-invariant. Don't "fix" the triangle number by
  re-chunking scenery without re-measuring renderJs; the submission win
  dominates on both renderers. (In-frustum scenery draws 2× per frame — the
  three.js double-sided-transparent two-pass on canopy materials — which
  inflates both calls and triangles equally on every run; pre-existing,
  renderer-level, applies to any A/B symmetrically.)
- Geometry count: `renderer.info.memory.geometries` is a CUMULATIVE memory
  counter (BufferGeometries with GPU buffers allocated), not a per-frame
  cost. three.js uploads buffers lazily on first render, so the counter
  GROWS on the first full camera sweep as off-heading meshes get first-drawn,
  then plateaus — idle→turning growth alone is NOT churn or a leak.
  Measured (PERF.2 probe, 2026-09-07, tools/perf2-probe.ts at Holtburg):
  12+ revolutions grew geometries 1243→2101 with the scene-graph mesh count
  exactly flat (4,679) and ZERO BufferGeometry.dispose calls; revolutions
  after the first sweep added nothing. Textures (391→560) and shader
  programs (81→155) behave the same way (lazy upload / lazy compile).
  The travel-leak half is likewise disproved (tools/perf2-leak-probe.ts,
  2026-09-07): settled+swept geometries went Holtburg 1,875 → Eastham 1,460
  (Holtburg's buffers disposed on unload while Eastham's uploaded) → back to
  Holtburg 1,759 — full recovery, slightly BELOW the original plateau.
  Textures do NOT recover (479→530→530): MaterialFactory's cache is
  deliberately never disposed — bounded by distinct materials seen, not a
  leak. The actual churn/leak signals to gate on: continued geometry growth
  across REPEATED sweeps of the same scene, nonzero dispose counts while
  stationary, or a post-travel return to a settled+swept spot far above its
  prior plateau. The per-phase ratchet comparison (same phase vs same phase
  at the same location) stays valid.
- JS frame-integration cost + hitch counts: ratchet, never regress >10%.

## Baseline (2026-08-23, SwiftShader, spawn area — the "before" picture)

| phase | drawCalls | triangles | geometries | textures |
|---|---|---|---|---|
| idle | 13,559 | 523k | 7,572 | 241 |
| turning | 16,463 | 337k | 22,106 | 464 |
| running | 15,368 | 310k | 22,126 | 474 |

Two filed findings fall straight out of this baseline:
- **PERF.1** draw calls are ~10x over budget — per-part/per-object meshes with
  no static batching. This is THE bottleneck: ~15k calls ≈ 30-60ms/frame of
  CPU submission overhead on any GPU. Fix shape: merge/instance static
  landblock+scenery geometry by material, texture atlas where the DAT permits
  — visually identical output (covenant applies).
- **PERF.2** geometry count triples on first camera turn and stays — rebuild
  churn or leak in landblock/scenery/EnvCell paths. (RESOLVED 2026-09-07:
  neither — lazy first-render GPU upload of already-loaded meshes; see the
  geometry-count bullet above for the probe evidence.)

## Real-GPU check (2026-08-29, Jake's machine, Holtburg, visible tab)

**11 fps.** `renderer.info`: 10,704 draw calls, 503k triangles, 23,329
meshes, **0 InstancedMesh**, 13,728 geometries. Census by named ancestor:
`part_N` scenery parts 19,681 (8,534 beyond 600 m, 15.5k beyond 300 m —
no scenery distance cull, camera.far=2000); `envcell_#` 1,305 interior-cell
meshes with 829 beyond 600 m drawn while outdoors; `physcoll_#` 444
collision proxies in the render scene. Jake's verdict: "performance seems a
little lacking." This is PERF.1 / CORE.14 felt live.

Why the ratchet never said so: every cloud run is SwiftShader at ~0.4 fps,
so "no regression" only ever meant "draw calls didn't climb" — and ~12.5k
was the accepted baseline from the first run. The harness now records four
things that DO track the real bottleneck across renderers (see
`tools/measure-perf.ts` header): `location`, `census`, `renderJs` (JS-side
`renderer.render()` time — submission cost, not rasterization), and
`estimatedRealGpu` (draw calls × `REAL_GPU_US_PER_DRAW_CALL` = 8.5 µs,
calibrated from this run; re-calibrate and date it when the scenery pipeline
changes shape). Sanity check the same day: a local SwiftShader (LLVM) run at
the same spot reported `renderJs` p50 = 98.7 ms idle against the real GPU's
91 ms whole-frame — the JS submission cost really is the frame, on either
renderer. `--ratchet` makes the comparison mechanical: the median of the
last 3 same-renderer + same-location runs (PERF.6, see "Ratchet noise floor"
below), >10% worse on draw calls / triangles, >25% on renderJs p50, >50% on
geometries, AND worse than every one of those 3 runs → exit 2. Between real-GPU runs it additionally
ratchets measured avgFps (>10% drop) and hitch100 (up by more than 2);
those two are skipped between software-renderer runs — on SwiftShader every
frame is >100ms, so hitch100 ≡ frames sampled and a FASTER run (more frames
per phase) false-flagged as a hitch regression on 2026-09-04.

## Real-GPU check (2026-09-26, Jake's Mac, `--gpu` headless, Holtburg)

`measure-perf.ts --gpu` runs HEADLESS on the real GPU. Playwright's `chromium`
channel is Chrome's new headless mode, which on macOS renders through ANGLE
Metal and reports "Apple M3 Max". The default headless shell is SwiftShader.
No window and no visible-tab requirement, and it works from inside the Claude
harness, unlike `--headed`. Exits 3 rather than record a software run.

| Landscape Draw Distance | avgFps idle / turning / running | draw calls idle / turn / run | triangles (idle) | renderJs p50 idle | worst frame |
|---|---|---|---|---|---|
| 3 (the shipped interim default) | 120 / 108.7 / 119 (vsync cap) | 421 / 580 / 431 | 59k | 3.6 ms | 375 ms (turning) |
| **8 (retail default, Medium)** | **76.8 / 67.1 / 70.7** | **806 / 950 / 788** | 106k | 6.5 ms | 258 ms (turning) |

JSON: `verification/perf/perf-2026-09-26T18-05-22-587Z.json` (3) and
`perf-2026-09-26T18-07-38-485Z.json` (8). Since 2026-08-29 (11 fps, 10,704 draw
calls) the CORE.14/PERF work cut submission ~13×. Retail's default 8 now clears
the 60 fps bar and the draw-call/triangle budgets on this machine, which is the
tradeoff CORE.17.h.g.a.a was waiting on (it is Jake's call). The M3 Max is
high-end, so a mid-range GPU has less headroom. The turning phase still logs
2–3 frames over 100 ms at either radius: the first-look shader-compile /
upload stall PERF.4 predicted, now confirmed on real hardware.

`--draw-distance N` seeds the Options value before load (an integer 1..25,
retail's menu range; anything else exits 1; ignored with a warning under
`--attach`). Runs record
`landscapeDrawDistance`, and the ratchet never compares across radii (absent
= the shipped 3).

**Nightly real-GPU run:** `tools/local-gpu-perf.sh` (launchd, 04:10 local,
installed by `tools/install-local-gpu-perf.sh`; `--uninstall` removes it). It
checks origin/main out in a private worktree, brings up Docker/ACE/bridge/Vite
as needed, runs `measure-perf --gpu --ratchet --throttle 4` (the 4x CPU pass
since 2026-11-15, below), and pushes the JSON (renderer
string "ANGLE Metal … Apple M3 Max"). **Cloud cycles:** the latest such JSON is
the real-GPU reference. Quote it next to your SwiftShader scene costs, and treat
an fps or hitch drop between two consecutive nightly runs as a PERF finding
(the ratchet already flags it on real-GPU pairs). Log: `~/Library/Logs/acjs/gpu-perf.log`.

Safety (2026-09-26): ACE boots an in-use session on a new login
(`account_login_boots_in_use`, default true), so the job SKIPS (exit 0, logged)
while any client is connected through the bridge on :9090. It checks at start
and again just before measuring. It commits only when measure-perf exits 0. A
regression (exit 2) or failure goes to `~/Library/Logs/acjs/gpu-perf-quarantine/`
and is never committed. Every `--ratchet` JSON records `ratchetVerdict`, and
`findBaseline` never uses a `regression` run as a baseline. A push that fails
three times leaves the commit on a local `gpu-perf-unpushed-<utc>` branch and
logs it; the job never drops it silently.

## PERF.3 / PERF.5 — landblock content census (2026-09-26, node, real DATs)

`npx tsx tools/landblock-content-census.ts [0xXXYY …] [--radius N]` drives the
shipped `LandblockObjectStreamer` over the EoL cell/portal DATs (mesh builders
counted, physics models null) — no browser. Draw distance 8:

| spot | before: cell meshes / physcoll proxies / cell collision | after: cell meshes / cell collision | before: statics / buildings / scenery instances | after (drawn) |
|---|---|---|---|---|
| Holtburg 0xA9B4 | 665 / 665 / 665 | 197 / 197 (25 blocks built, 9 drawn) | 787 / 60 / 32,066 | 223 / 16 / 383 |
| sparring-golem area 0x0366 | 18,886 / 18,886 / 18,886 | 0 / 0 | 0 / 0 / 217 | 0 / 0 / 11 |

Not a covenant trade: retail itself instantiates objects only on the 3×3
full-detail blocks (docs/retail-client-symbols.md "Objects exist only on the
3×3 full-detail blocks"); interior cells beyond the building stab sets build
on the player's PVS demand, exactly when the surface rule can show them.

## First-look hitch: program-key churn (PERF.4, 2026-09-27, M3 Max `--gpu`, Holtburg, radius 8)

`measure-perf --program-keys` stores every live WebGLProgram's `cacheKey`
after settle / idle / turning / running (`result.programKeys`). Diffing the
keys a phase adds against the idle set showed the turning phase's new
programs differed from existing ones in exactly ONE field: index 34 of the
key, `numPointLights`. DatLightBudget's enabled count follows cell
visibility, so a camera turn cycled the scene through 0/8/9/16/17/24/32/33/40/41
point lights, and three.js recompiled every visible lit material at each
count. That is why the first GPU prewarm (compileAsync under the portal-space
cover) compiled programs that were never used: it compiled the cover-time
count. Fix: `DatLightBudget` `fixedLightCount` pads with zero-intensity
fillers to ONE total (47 pool slots + 8 external headroom, external lights
counted every update), so the lit variant never changes. Then
`scene/RendererWarmup` (cover-time textures + compileAsync + 1×1 sweep; during
play, new subtrees get compileAsync + a 1×1 unlit geometry-upload draw) sticks.
(C0w removed that warm-up with the three renderer; acgl2 links its programs once at build and issues its uploads under the cover, see `dreamweave/acgl2/worldReady.ts`.)

| config | turning programs added | turning >50 / >100 ms | turning max |
|---|---|---|---|
| main (no warm, step padding), 2 runs | +156, +78 | 8/4, 5/0 | 208, 76 ms |
| warm only (the first PERF.4 patch), 2 runs | +71, +86 | 5/0, 5/0 | 84, 68 ms |
| fixed light count only | +10 | 0/0 | 27 ms |
| **warm + fixed count + play-time upload**, 3 runs | **0, 0, 0** | **0/0** | **18.5–18.7 ms** |

Run JSONs (10 s phases, `--program-keys`) were kept out of `verification/perf/` so they never become a ratchet baseline; they were exploratory A/B configs. Check a program-count jump with `--program-keys`. A key-field diff names the
parameter that is churning.

## Protocol

- `npx tsx tools/measure-perf.ts --ratchet` (idle/turning/running phases;
  JSON to verification/perf/ — commit the JSON). Renderer string recorded;
  NEVER compare frame times across renderers. Render metrics, `renderJs`
  and the census ARE comparable; `estimatedRealGpu` is the fps-flavoured
  number to quote.
- It is a Tier 2 (once per batch) run under the testing standard above, not a
  per-PR close-out; per PR, `tools/draw-census.ts --acgl2 --check` is the gate. When it
  does run with `--ratchet`, exit code 2 (a >10% regression on any budget metric, or a
  `no-baseline` verdict at a new location) blocks the close until explained
  or fixed. Quote the `estimatedRealGpu` fps and the census deltas in the
  close note, not just draw calls.
- **Runs are only comparable at the same map location.** measure-perf samples
  wherever the persistent perf character is standing (the perf account,
  `PERF_ACCOUNT` in tools/lib/account-lock.ts, unless AC_ACCOUNT / AC_URL name another) - a verification
  script that `@telepoi`s elsewhere and exits leaves the next run measuring a
  different scene (2026-08-29: a run at Eastham showed 39k draw calls vs the
  Holtburg baseline's ~15k — scene difference, not a regression). Since
  CORE.14.e measure-perf parks the character itself: `@telepoi holtburg` +
  `setPlayerYaw(0)` before every phase (skip with `--no-reset`, but such runs
  may not be ratchet-comparable). Treat any cross-location comparison as
  invalid.
- **Scene costs are phase MEANS, not end-of-phase point samples**
  (CORE.14.e). A single renderer.info read after a phase lands at an
  arbitrary camera heading — three same-code Holtburg runs on 2026-09-04
  point-sampled idle.drawCalls at 93 / 239 / 929 and turning.drawCalls at
  1046 → 228 → 1144, false-flagging the mechanical gate both directions.
  measure-perf now reads renderer.info ~once/second during each phase and
  records the mean (raw samples in the JSON under `renderSamples`; run
  marked `renderSampling: 'phase-mean-1s'`). The ratchet never compares a
  mean run against a legacy point-sample run — the first mean-mode run at a
  location starts a fresh baseline chain.
- **PERF.6 (2026-10-11): every frame, weighted by heading.** The 1/s
  schedule aliased with the turn: SwiftShader's turning phase does about one
  revolution per 2.6 s, so 1.3 s samples alternated between two headings
  (2026-10-10 turning samples 422 / 868 / 439 / 867 / 427 / 1223 …), and
  which two depended on frame timing. measure-perf now reads renderer.info
  on EVERY frame together with the camera yaw, and the phase value is the
  mean of 12 heading sectors' means (`summarizeInfoSamples`; runs marked
  `renderSampling: 'frame-heading-binned'`, a new baseline chain). Slow,
  heavy headings no longer count less for drawing fewer frames. Idle and
  running never turn, so they are one sector: the plain per-frame mean.
- **Ratchet noise floor (PERF.6).** Same-code SwiftShader runs spread wider
  than 10%. Consecutive LDD-8 Holtburg pairs 2026-09-26..10-10 (16 pairs
  within 30 min): idle/running draw calls and triangles median |Δ| 1–3%,
  max +6–13%; turning draw calls median 7%, max +19%; geometries median
  5–10%, max +32%; renderJs p50 median 9–27%, max +72%. A single-run
  baseline therefore fired REGRESSION on 77 of 129 historical runs, and the
  verdict stopped meaning anything. The ratchet (`compareToHistory`) now:
  1. compares against the per-metric MEDIAN of the last 3 comparable runs,
     so one outlier run cannot become the bar;
  2. reports a metric that is past tolerance but no worse than a value one
     of those 3 runs itself recorded as `noise` (printed, not failing): the
     same code has already produced it. A real regression clears every
     recent run and still exits 2. With one baseline both rules reduce to
     the old single-run comparison;
  3. gates geometries at 50% (`GEOMETRY_TOLERANCE`): it is a cumulative
     upload counter, not a per-frame cost, so a doubling fails and upload
     order does not. Geometry stability (leaks) is the memory soak's budget.
  The budgets themselves (10% draw calls / triangles, 25% renderJs) are
  unchanged. Replaying the 129 historical runs under the new rules flags 52
  instead of 77 (`tests/verify-perf-ratchet.ts` pins the rules); most of
  the remainder are real changes (the 2026-10-08 triangle rise is Automatic
  Degrades) or turning draw calls measured by the old aliased sampler.
- Real-GPU runs: Jake's machine, visible tab (hidden tabs suspend rAF).
  Headed Playwright (`--headed`) hangs under the local harness (sandboxed
  launch) — it works only from a plain terminal. The harness-safe path is
  `--attach` (CORE.14.d): start Chrome yourself with
  `--remote-debugging-port=9222`, keep the game tab visible/frontmost, then
  `npx tsx tools/measure-perf.ts --attach --ratchet`. It reuses the open
  game tab (or opens one), measures, and disconnects leaving your browser
  up. On real-GPU runs the ratchet also compares measured per-phase avgFps
  (>10% drop = regression) — `isSoftwareRenderer` in perf-ratchet-lib
  decides which mode a run is in; SwiftShader runs stay scene-cost-only.
- measure-perf now warns (console + `warnings` in the JSON) when every frame
  of a phase dropped its physics substeps (`droppedFrames == frames`, dt >
  HugeQuantum): camera input applies inside the substep loop, so such a
  turning/running phase silently re-measured the idle scene — pre-CORE.14
  SwiftShader runs did exactly this (identical render info across phases was
  the tell). Treat a warned phase's numbers as untrustworthy.
- **CORE.18 (2026-09-26): the turning phase holds ArrowRight.** CORE.18 made
  the controls true-handed, so ArrowLeft now turns the other way through the
  world. ArrowRight sweeps the world-space arc (yaw increasing from 0) that
  ArrowLeft swept for every earlier baseline, so runs stay comparable. The
  CORE.18 same-server-state A/B (verification/perf/core18-ab/) found every
  metric within 4%. Server/streaming state alone moved the Holtburg census
  from 5,079 to 6,783 meshes between runs that day, so when a ratchet flags a
  change that crosses a server-state shift, confirm it with an A/B on the
  same state before filing.
- **CORE.18.a (2026-09-26): measure-perf settles facing yaw 0.** Login and
  @telepoi now turn the camera to the server heading (the saved one / the
  POI's), so the post-park scene settle ran facing that heading and uploaded
  a different geometry/texture set before idle's setYaw(0) (idle geometries
  1,760 vs 666 on the same state, draw calls/triangles identical). The run
  now calls setYaw(0) before the settle. Same-state A/B (pre-change renderer
  vs CORE.18.a, verification/perf/perf-2026-09-26T05-15-49-718Z.json vs
  …T05-22-46-173Z.json): idle 685/52,044/666 vs 685/52,044/668, running
  679/51,799 vs 677/51,776; turning draw calls 801 vs 906 sit inside the
  per-sample spread every run shows (467–1,244, PERF.6).

## Memory soak + CPU profile (2026-09-30)

- `npx tsx tools/perf-soak.ts --stops 8` (real GPU; on AC or above 20% battery: Chrome's Energy Saver caps fps at 30 only at 20% or lower by default, and the 2026-09-30 flat 30 fps was at 10% battery) runs once per batch of renderer/world/streaming work (Tier 2 of the testing standard above; `--stops 3` for a single memory-touching change), and as the PERF discovery lens. **Budget:** at the end of the route (after the forced GC), GPU textures and geometries must be within 25% of their start, and the process-tree RSS must not grow more than 1 GB. A metric that climbs at every stop and stays up is a leak: find its owner (docs/perf-pass-2026-09-30.md has the Texture.needsUpdate stack-hook recipe) and fix it the same cycle.
- `npx tsx tools/perf-profile.ts` gives the top main-thread self-time functions and the per-process RSS split (renderer / browser / GPU, and the ArrayBuffer backing store). Use it for any fps or hitch finding before changing code.
- Commit both JSONs under verification/perf/ with the cycle's evidence.

## Session soak, crash alarms and hitch budgets (2026-10-03)

**Why:** Jake's session went grey and every label went blank. The cause was
macOS IOSurface exhaustion: each GPU-backed 2D canvas holds one, and our text
canvases are many and recreated often. The teleport-only soak never exercised
UI, combat or chat, so nothing caught it.

**Fixes:**
- 2D canvases are CPU-backed by default (`ui/CanvasBacking.ts`).
- Tinted text draws from cached tinted glyph sheets (`ACFontRenderer`). That
  cut UI canvas churn by 46% with identical pixels.

**`tools/perf-soak.ts` is now a session soak.** At each stop it runs the route,
cycles every panel with the retail default keys, fights a spawned Drudge
Skulker in combat mode, and sends chat. `--minutes N` repeats the route for a
long run, and `--route-only` gives the old behaviour.

**Budgets** (`tools/perf-soak-lib.ts`), on top of the texture, geometry and RSS
ones above. Exit 2 on a breach:
- Zero graphics-context losses (WebGL or 2D) in the session.
- DOM nodes, event listeners and in-page canvases (outside the chat log, which
  its 100-line cap bounds) end within +25% (+20) of the first stop.
- **Hitches, real GPU only:** per phase (running, ui, combat, chat), worst-window
  p99 frame ≤ 50 ms and worst single frame ≤ 100 ms. Teleport arrival is
  exempt. These are about 2× the first run on the M3 Max
  (`soak-2026-10-03T15-14-39`):

  | phase | p99 | worst frame |
  |---|---|---|
  | running | 24.8 ms | 41.0 ms |
  | ui | 18.2 ms | 50.8 ms |
  | combat | 17.7 ms | 18.3 ms |
  | chat | 17.5 ms | 26.6 ms |
  | arrived | — | 250 ms |

**Crash alarms.** The page counts graphics-context losses into
`window.__acHealth` (`ui/ContextHealth.ts`). Portal space's deliberate
`forceContextLoss` is marked and excluded. `tools/lib/game-session.ts` records
page crashes. `shot()` and capture-ui-screens' captures refuse to capture after
a crash or context loss (`CrashSignal`), so a broken frame can't pass as
evidence. Live check: a forced `WEBGL_lose_context` was counted on
`#game-canvas` and the next shot was refused.

**Host contention.** The hitch budgets assume the Mac runs only the soak. The
soak samples what else is running at every stop: other Playwright browsers,
the retail client, and the 1-minute load average. It prints `host quiet: …`
or `HOST CONTENDED in n/m samples (…)`. A contended run's frame budgets are
not this build's alone, so re-run it before treating a breach as a
regression. The GPU worker holds perf and perf-soak jobs until the host is
quiet (docs/gpu-worker.md). Evidence (PERF.gpu-soak-hitch-ee124a12): five
2026-10-04 soaks from 20:40Z on broke the running p99 budget, the pre-range
commit 58f711db included, at 73–97 fps and main-thread busy 0.91–0.99. Every
earlier run that day held 115 fps at busy 0.78. Four of the five measured
another session's browser as their own RSS.

**Long run.** Once a day: `node tools/gpu-queue.mjs request --kind perf-soak
--task OPS.session-soak --minutes 60`. It runs on the Mac when the worker's
guards allow.

## Mid-play hitches: shader-program relinks (PERF.gpu-soak-frame-hitches-28a525da, 2026-10-04)

The 28a525da real-GPU session soak broke the hitch budget in every phase
(running p99 266.9 ms, worst frames 625 / 558 / 856 / 333 ms in running / ui /
combat / chat). `tools/hitch-probe.ts` attributes each Long Animation Frame
to the functions sampled inside it and logs every WebGLProgram three.js
creates or releases. On a two-town route (Arwic, Cragstone; SwiftShader) the
long frames during play were dominated by `WebGLProgram.getUniforms` →
`getProgramInfoLog` / `getShaderInfoLog`, the synchronous wait for a link.
14 of the 63 program keys were **relinked**: three.js destroys a program when
its last material is disposed (the resource sweep after a teleport, a
despawned monster, the paperdoll's copies), and the next material with the
same key compiles it again on its first draw.

**Fix (transparent):** `scene/ProgramRetention.ts` holds one extra reference
on every program the first time it appears (`SceneManager.render`), so none is
ever destroyed and `acquireProgram` finds it again by key. Probe, same route:
programs released 30 → 0, recompiled keys 14 → 0, link-stall time inside
long play-phase frames 5,351 → 945 ms. The program count now plateaus at the
session's distinct keys (64 here) instead of swinging 31–38; that is the
intended cache, not a leak.

What remains is first-use, not churn: the paperdoll's first render on the
first inventory open, and portal space's first draw. They are filed separately.

## Where the frame goes, by bucket and by function (2026-10-31, M3 Max `--gpu`, Holtburg, LDD 8)

Prompted by an outside comparison (another three.js AC client) suggesting
draw count is the lever and pointing at creature parts, per-emitter
particles, "far interior furniture" and portal punches.

**Census fix.** The scene census measured distance from each mesh's own
position (and an InstancedMesh's local bounding sphere), so every cell
furniture InstancedMesh (under a cell group) and every portal punch (world
vertices on a mesh at 0,0,0) read as ">600 m" while standing a few metres
off. `tools/lib/scene-census.ts` now measures world-space bounding-sphere
centres, counts `visible` (whole ancestor chain visible), and adds a draw
census: renderBufferDirect calls per frame by category and blend class
(measure-perf.ts `draws`). Outdoors facing yaw 0: 0 of 848 furniture meshes
and 0 of 477 cell meshes visible; 408 draws.

**Draws by heading** (draw census, 30 frames per 30° step). Facing out of
town (yaw 300–120) 396–501 draws; facing into town (150–270) 678–1,437:

| yaw 240 bucket | draws | note |
|---|---|---|
| `part` (server-object Setup parts) | 350 | 43 objects, ~8 draws each, all within 100 m |
| `lod_N` (degrade-level part groups) | ~200 | ~16 objects, ~13 each, within 100 m |
| `envfurninst` + `envcell` (interiors through doorways) | ~356 | 60 cells; ~60% within 50 m, ~130 draws at 100–200 m |
| terrain base (unnamed, renderOrder −10) + `blendmerge` | ~257 | constant every heading; ~180 of them beyond 300 m |
| portal punch | 18–30 | |
| particles | 16–25 | |

**CPU profile, town view (yaw 210, idle), `tools/perf-profile.ts --throttle 4`**
(4× CPU throttle as the stand-in for PERF.integrated-gpu-cpu-bound): 24–26 fps,
idle 0.1% (main-thread bound); unthrottled 100 fps, also ~0 idle.
Self time: three.js draw submission 27.6%, three.js scene graph 20.6%
(updateMatrixWorld alone 8.1%, all from `SceneManager.render`), browser
(program) 19.3%, three.js other 6.6%, raycasts 5.5% (mouse-over
`pickAtScreenPos` 3.1%, camera collision `DungeonCollision` 3.1%), native 5%,
all game code together ~15% (world 4.8, scene 3.3, ui 1.5, effects 1.4).
Scene graph: 7,714 nodes, 4,672 (61%) under hidden subtrees; three's
updateMatrixWorld walks them every frame.

**Reading.** Draw submission is the largest single cost, but only about a
quarter of the throttled frame; the matrix walk over mostly hidden nodes is
the next fifth and needs no batching. The draw-heavy buckets are server-object
parts (~550 draws from ~60 objects), interiors seen through doorways (~350)
and terrain (~257 at every heading), not far furniture or punches.

### Shipped from it (2026-10-31): hidden-subtree matrix skip + base terrain pool

> **Retired (C13c, acgl2 cutover):** the world scene walk this section optimised no longer exists. Every world object is a record, so `scene/HiddenSubtreeMatrixSkip.ts`, `utils/freezeStatic.ts`, `scene/MatrixInvariant.ts` and the `acDebug.matrixInvariant` / `?matrixInvariant` live check are deleted; `SceneManager` updates only the camera's matrices. A copy of the skip survives as `tests/_harness/hiddenSubtreeMatrixSkipOracle.ts` for the perf-lab's fake world. The text below is kept as the measurement record of the 2026-10-31 era.

- **PERF.hidden-subtree-matrix-skip** (`scene/HiddenSubtreeMatrixSkip.ts`): the
  world scene's `updateMatrixWorld` stops at hidden top-level children. Their own
  matrices stay current; the subtree is refreshed the moment the child is shown
  (an accessor on `visible`), so pre-render readers (DegradeLod, picking, the
  indoor view's second pass with matrixWorldAutoUpdate off) never see a stale
  matrix. Nodes that override updateMatrixWorld (ParticleSystem's object,
  ObjectLights: they re-sync their own visibility there) still run every frame,
  and hidden nodes under a VISIBLE top-level object (degrade holders) are walked
  as before, because picking ray-casts a visible object's whole subtree.
- **PERF.terrain-base-pool** (`terrain/BaseTerrainPool.ts`): every landblock's
  base terrain triangles draw from one mesh per material. Vertices are
  origin-relative: baking world coordinates into float32 (as the overlay pool
  does) jittered vertices by millimetres in the GPU's view transform and changed
  10–23% of terrain pixels by up to 36 levels against the per-block meshes; with
  the mesh origin at its blocks' centre, 0–1,992 of 1.2M pixels differ, almost
  all by 1 level (PERF.overlay-pool-world-space-precision files the overlays).

**How it was validated** (`tools/perf-render-ab.ts` runs the speed A/B, matrix invariant and pixel A/B below in any era):
- Same-session A/B at 4× CPU throttle, Holtburg, median of 3 interleaved rounds
  (swap three's own updateMatrixWorld back in; hide the pool and re-add the frozen
  per-block meshes):

  | view | before | skip only | pool only | both |
  |---|---|---|---|---|
  | into town (yaw 210) | 26.3 fps, 26.4 ms, 1,332 draws | 27.5 fps, 24.9 ms | 27.1 fps, 25.4 ms, 1,224 | 28.3 fps, 23.9 ms |
  | out of town (yaw 0) | 49.0 fps, 10.4 ms, 396 draws | 56.2 fps, 7.8 ms | 52.5 fps, 9.4 ms, 319 | 60.4 fps, 7.0 ms |

  Dark Majesty (ClassicACE CustomDM, Holtburg, yaw 0): 33.5 → 39.9 fps,
  11.4 → 7.2 ms, 374 → 297 draws. AC1999 (start area): 96 → 104 fps,
  5.7 → 4.9 ms, 314 → 276 draws. `measure-perf --gpu` (unthrottled M3 Max):
  idle draws 415 → 319, renderJs p50 idle/turning/running 3.0/3.5/3.5 →
  1.7/2.0/2.0 ms.
- Matrix invariant, checked live after every render: each drawn, unfrozen mesh's
  matrixWorld against the product of its chain's local transforms. 0 mismatches:
  3.1M mesh-frames walking/turning outdoors, 755k in a Holtburg building interior
  (two-pass indoor view), 629k in a dungeon, 2.0M Dark Majesty, 1.7M AC1999.
- Same-frame pixel A/B of the pool against the per-block meshes (render, read
  pixels, swap, render again in one task; pool-vs-pool noise is 0): 12 views at
  Holtburg / Rithwic / Yaraq plus 4 each in Dark Majesty and AC1999.
- Streaming: a landblock crossing rebuilds the touched pool meshes in ~1–1.4 ms
  (4× throttle) and the next render is ~4 ms slower once (the upload); no frame
  over 100 ms in two minutes of running.

## Integrated-GPU CPU pass (PERF.integrated-gpu-cpu-bound, 2026-11-15)

Input: prod telemetry (322 integrated-GPU sessions, median CPU work 15 ms, 35%
at ≤ 30 FPS) and `verification/perf/profile-2026-11-15T11-56-25-719Z.json`
(4× throttle, Holtburg yaw 210, 30.5 fps). **Read profile line numbers against
`packages/renderer/node_modules/.vite/deps/three.js`**: the profile's
"setFromRotationMatrix 6427" is *Euler*.setFromRotationMatrix (Object3D's
quaternion → rotation sync), not Quaternion's.

Shipped, one commit each, each output-identical by test:

| fix | work removed (unit-test counts) |
|---|---|
| DegradeLod `partScaleZ` (no per-part decompose) | 1 decompose + 1 Quaternion.setFromRotationMatrix per registered part per frame → 0 |
| `world/RaycastBroadPhase` (three's sphere early-out first) | camera-boom / fallback casts: 582-mesh town, 3,000 rays: 1,746,000 → 4,068 objects flipped and cast |

Live check (retired in C13c with the scene walk; the era's record): `acDebug.matrixInvariant(true)` (or `?matrixInvariant`) compared
every drawn node's world matrix with a stock recomputation after each render.

Measured and rejected:
- **Dirty-tracked updateMatrixWorld** (skip compose / multiply when a node's
  position, quaternion, scale and parent are unchanged). A micro-benchmark with
  the real three.js (2,551 nodes, 240 animated) ran the stock walk at
  115–200 µs/frame and the dirty walk at 163 µs with version checks only and
  270 µs with the content snapshots needed to stay exact under out-of-band
  `updateWorldMatrix` / `updateMatrix` calls. V8 does the matrix math faster
  than the bookkeeping; the walk's cost is visiting nodes, not arithmetic. Only
  not visiting helps (the 2026-10-31 hidden-subtree skip, freezeStatic).
- **DatLightBudget's per-frame `traverseVisible`** (2.7% self): counting
  external point lights without it needs a hook on every PointLight's
  construction (a prototype setter on `isPointLight`). Its result only sizes
  zero-intensity fillers (program keys, no pixels), so it is safe, but it is a
  global three.js hook for ~3%, so it was not shipped in this core-rendering
  batch (Jake: fewer, safer wins).

### The standing 4x CPU-throttled number (2026-11-15)

**What it stands in for.** The players behind this task are CPU-bound, not
fill-bound: old MacBooks on Intel HD 5000 and similar integrated GPUs at about
20 fps, whose frame is mostly our main-thread work (prod: an HD 5000 at dpr 1
spent 28 of its 33 ms frame in CPU work). The M3 Max is unthrottled at
100+ fps, so the nightly number could not see a regression that costs them
5 fps. CDP `Emulation.setCPUThrottlingRate 4` slows only the main thread and
lands the Holtburg town view (yaw 210) at 24-30 fps, close to those players.
measure-perf's idle and running phases face yaw 0, out of town (49-60 fps at
4x on 2026-10-31); the turning phase sweeps the whole circle, town included.
It does not emulate their GPU; it measures our CPU cost.

**Where it lives.** `tools/measure-perf.ts --throttle N` runs the normal
idle / turning / running phases, re-parks at the Holtburg POI (the running
phase moved the character), settles at full speed, then runs the same three
phases under N x throttle and resets the rate to 1 (also on error, so an
`--attach` tab is left at full speed). The nightly `tools/local-gpu-perf.sh`
passes `--throttle 4` (`STANDING_CPU_THROTTLE` in `tools/perf-ratchet-lib.ts`).
Both passes land in the same `verification/perf/perf-<utc>.json`:

- top level, as before: `phases` (avgFps, p50 / p95 frame ms, hitches),
  `render` (scene costs), `renderJs`, and now `work`;
- `throttled`: `{ rate, phases, renderJs, work, ratchetVerdict, warnings }`.
  No scene costs: the scene is the same, and the unthrottled pass ratchets them.

`work[phase]` is the game's own CPU time per frame: frameStep from its first
line through `renderer.render()`, the sum of the page's FramePhaseTimer phases
(`__ac.framePhases`, read once per frame through its `frames` counter), the
same quantity prod telemetry reports as `workMedianMs` / `workP95Ms`. It has
`p50Ms`, `p95Ms`, `meanMs` and `phaseMs` (mean ms per frame in each
FRAME_PHASES phase: physics, anim, camera, fx, stream, radar, hud, lod, render, ...),
so a throttled regression names its phase.

**Ratchet.** The throttled pass ratchets only against earlier throttled passes
at the same rate (`throttledView` / `compareThrottled`): same renderer,
location, phase length, sampling, draw distance and dynamic-resolution state,
median of the last 3, the PERF.6 noise rule. Throttled and unthrottled numbers
never meet. Tolerances are the existing ones: avgFps a 10% drop, hitch100 up by
more than 2, renderJs p50 and work p50 25% (both wall-clock CPU time). JSON from
before 2026-11-15 has no `throttled` section and no `work`; it still serves as
an unthrottled baseline (work is compared only once every baseline has it) and
never as a throttled one, so the first throttled run is `no-baseline` and the
chain starts there. Each pass keeps its own verdict (top-level `ratchetVerdict`
is the unthrottled pass's, `throttled.ratchetVerdict` the throttled one's), and
measure-perf exits 2 if either regressed, so the nightly job quarantines the
whole JSON. The 10% fps tolerance was set for unthrottled runs; if the first
week of throttled passes shows a wider same-code spread, widen it for the
throttled pass with that week's numbers rather than letting it cry wolf.

**Dynamic resolution stays off.** `renderAdaptConfigFor` (scene/RenderScale.ts)
turns it off whenever `navigator.webdriver` is set unless the URL has
`?renderAdapt=1`, and every launched run (`--gpu`, SwiftShader, `--headed`) is
a Playwright browser, so the buffer is fixed and the number is CPU cost, not
the controller's. An `--attach` tab in an ordinary Chrome has it on: the run
records `dynamicResolution` (whether `sceneManager.dynamicResolution` exists),
warns, and compares only with runs in the same state (absent = off).

**Shelved (2026-12-03, owner):** lazy `Object3D.rotation` (convert the Euler from the quaternion only when read). Rebuilt with a THREE.REVISION + shape + self-test guard and exact-value trace tests (branch `perf/three-patches-shelved-bcab3cd`, `packages/renderer/src/dreamweave/perf/lazyObjectEuler.ts`, `tools/bench-lazy-euler.ts`). Measured: it removes 6,240 conversions per frame on the bench town scene, about 0.1-0.4 ms per frame unthrottled (not the 3.6% the profile implied); but per-instance accessor properties add about +3 us per `new Object3D()` and +5.3 us per `new Mesh()`/`clone()` (both about 2x stock), about 70-120 ms of main-thread time per ~23k-object town load, landing in streaming frames; Euler writes get 1.5-2x slower. Break-even is about 10 s of standing still per load. Prototype-level accessors would avoid the construction cost but change `JSON.stringify`/`Object.keys`/spread of a rotation, breaking exactness. Do not re-propose without a design that adds no per-object construction cost and a streaming A/B. The light-count half (DatLightBudget per-frame `traverseVisible`) was already superseded by PERF.external-light-registry (upstream sync c7f9453).

**Shelved (2026-12-03, owner):** nested hidden-node matrix skip (stop the per-frame walk visiting hidden parts inside visible server objects). Census `matrixWalk` visits fell 4,924 -> 3,740 at classic h8, but measured CPU (`tools/bench-part-skip.ts`, interleaved in one process, Holtburg classic LDD 8 h6-h8) was walk -44/-85 us per frame against +583/+455 us for the exact-picking refresh (miss/hover ray), and the per-node `visible` accessor puts hooked nodes in V8 dictionary mode (+33-87 us). Removing the accessor is unsafe (`PhysicsScriptPlayer.ts:1244` and the water mirror also touch these nodes). Code and bench: branch `perf/part-skip-shelved-5a06b40`. **Lesson: census `matrixWalk` visits are a count, not CPU time - visiting a plain hidden leaf is cheap; cost a walk change with a same-process interleaved timing before building it.**

**Tier 2 batch, 2026-12-04 (main 3ee927b: doorway wall cull #161, furniture clip #163, hover-pick pre-filter #167, server-object clip + caster fix #168).** `tools/measure-perf.ts --throttle 4`, attached Edge, RTX 4080 host, the four switches off (`?doorwaycull=0&furnitureclip=0&objectclip=0&pickprefilter=0`) vs on, both orders in one session, n = 1 per cell. Figures are game CPU work p50 ms (`work.p50Ms`; throttled under `throttled.work`). **Second pair** (switches on first, then off), on -> off: unthrottled idle 10.2 / 10.0, turning 12.0 / 13.1, running 10.4 / 10.0 (running is 4% WORSE with the switches on); 4x throttled idle 64.4 / 65.6, turning 72.6 / 81.4, running 64.8 / 74.2; throttled frames over 100 ms turning 36 / 48, running 8 / 27. **First pair** (off first), off -> on: the large falls are only idle (unthrottled 14.3 -> 9.8, throttled 100.3 -> 56.5) and unthrottled turning (18.0 -> 12.2); throttled turning was 65.6 -> 65.2 and throttled running 68.8 -> 65.4. The first run of a session carries warm-up cost, which inflates its off cell. **Mean of both orders:** about -6% throttled turning work and -9% throttled running work. Same-config run-to-run spread is up to 24% (off turning 65.6 vs 81.4), so the direction is consistent but the size is not established; the steadier signal is fewer frames over 100 ms. **Lesson: an on/off A/B must run both orders and repeat each cell (at least 3 runs) before a size is quoted.** **Soak** (`--stops 8`, attached, so RSS was not measured): exited 2, `SOAK BUDGET BREACHED`: DOM nodes and listeners grew more than 25% (start 1,275 / 1,822, end 6,757 / 4,327), running p99 was 50.1 ms and the ui worst frame was 233 ms. The node and listener growth matches the 2026-11-30 soaks, so it predates this batch. Files: `verification/perf/perf-2026-12-04T*batch*` and `soak-2026-12-04T04-07-08-467Z.json`.

**Elided placeholder parts, 2026-12-05 (`?elideparts=`, default on in DreamWeave, `models/ElidedParts.ts`).** A server object's never-drawn placeholder parts (a human's 17 parts of GfxObj 0x010001EC, a 5 cm fully translucent triangle whose degrade chain is level 0 zero-range, level 1 INVALID) are recorded dormant instead of built: no node in the matrix walk, no `DegradeLod` registration. Since C1b-3c a dormant part is an index and its GfxObj only, never a node: a particle emitter riding one reads the part's frame from the object's record (the animation step writes every part's frame, dormant or not); the three-node path's `PhysicsScriptPlayer.emitterParentNode` falls back to the object for a dormant part (only a held copy or a loose record still takes that path). Holding-location and connection-point parts are never dormant. Pixels unchanged (`tests/verify-perf-elide-parts-dats.ts` compares draw lists across swaps, distances and degrade modes). Census (`tools/draw-census.ts`, town view): `matrixWalk` visits fall (for example high@ldd15/h6 4,096 -> 3,456, classic@ldd5/h0 2,823 -> 2,463) and draws are identical; **these are counts, not CPU**. Measured with `tools/bench-elide-parts.ts` (Node, same process, interleaved A/B and B/A pairs, 3,000 pairs per run, high tier, census town scene, 52 server objects, nodes 2,496 -> 1,754, registered parts 954 -> 528): median of the paired walk + `updateParts` difference over 3 runs in each build order, -237 to -421 us per frame (about -19% to -31% of a 0.97-1.6 ms base); matrix walk alone -181 to -358 us, `updateParts` alone -49 to -93 us. **Bounding boxes:** three's `Box3.setFromObject` and raycast count a part whatever it draws, so the elided mesh differs from the old build there. The examine figure's framing box counts the dormant parts (`figureBoundsAc`, world-geom, from the Setup's parts rather than a clone of the mesh; retail's `CPartArray::GetBoundingBox @ 00518ef0` boxes every part: setup 0x02000d7d would otherwise move 1.3 m; pinned by `tests/verify-examine-figure-bounds.ts`). The UtilityBelt nametag height (`nametagMeshHeight`, off in DreamWeave) and a harness hook now measure drawn parts only, and a cursor over a bare 5 cm placeholder triangle no longer picks the creature. A/A runs of the same tool (arm against itself) read -48 to +5 us for walk + `updateParts`, so the noise floor is about 50 us. Absolute microseconds move about 2x between runs on a shared machine; the paired differences hold. Not a browser measurement.

## Per-effect frame cost on acgl2 (`tools/gfx-ab.ts`, F0)

`tools/gfx-ab.ts` measures what ONE Enhanced Graphics effect key costs on the acgl2 frame: the key on versus off, every other effect off, at the standard perf-lab scenes
(`eastham-square`, `eastham-square-night`, `holtburg-town-view`, `inn-a9b4`, `dungeon-1`). The effect keys are the fields of `GfxEffects`
(`packages/renderer/src/dreamweave/gfx/contract.ts`); `--effects` takes any of them. The logic is `tools/lib/gfx-ab-cost.ts`, pinned by `tests/verify-gfx-ab-cost.ts`.

```
# PERF A/B STANDARD (one page, one account, so exclusive works; --scene 0:0x<landblock> per scene, from `tools/perf-scenario.ts scene <name>`: eastham-square 0xCE94, holtburg-town-view 0xA8B5, inn-a9b4 0xA9B4, dungeon-1 0x8602): an on/off run is paired inside ONE job and submitted --class exclusive on --machine alt (or midrange1 or main), so no neighbour job shares the GPU; never pin --account
# the standing controls: lights@eastham-square-night must read DIFFERENCE (a consumed key), smoothing@dungeon-1 must read no difference (dungeon-1 is quiet enough to resolve the 0.1 ms bar at 200 reps; eastham-square is not)
sim submit --class exclusive --machine alt --scene 0:0xCE94 --scene 0:0x8602 --no-page --mem 5 --budget 120m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 -- \
  bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts --label f0 --scenes eastham-square-night,dungeon-1 --effects lights,smoothing \
    --expect-diff lights@eastham-square-night --expect-none smoothing@dungeon-1 --reps 200 --budget-min 100
npx tsx tools/gfx-ab.ts --help
```

One effect key at one scene (the call builders use), e.g. `lights` at `eastham-square-night`; swap `--effects` and `--scenes`, and repeat the control flags for the key:

```
sim submit --class exclusive --machine alt --scene 0:0xCE94 --no-page --mem 5 --budget 40m --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 -- \
  bash -c 'bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts --label <name> --scenes eastham-square-night --effects lights --expect-diff lights@eastham-square-night; r=$?; echo F0_EXIT=$r; exit $r'
```

`tools/acgl2-live-twin.sh` serves the tree and sets `AC_BASE`; the staff account comes from the pool. The scene's own pins are applied by the perf-lab scenario (preset,
tier rows, day group, frozen clock, sky emitters hidden); the tool then sets the preset (`--preset`, default `high`) with its overrides cleared and switches ONE key per arm
through `gfx.setEffects` with the full vector (`persist: false`).

- **Method.** Per scene and key, one warm rep (two chunks, thrown away: first-use builds land there) and then `--reps` paired chunks (default 60, about 4-5 minutes per key) of `--chunk` frames (default 100) after `--warm` unmeasured frames. The off and on arms alternate in
  a balanced order (`armOrder`, a Williams design), so drift is spread over both arms. Each chunk runs the game loop's own frame back to back in one synchronous page task
  (the `chunkTaskJs` of `tools/lib/acgl2-ab-lib.ts`). A switch is never trusted: after every one the tool reads `gfx.get()` back and throws unless the vector in force is
  exactly the arm's and the preset is not `classic` (a frame-time shed would otherwise time the wrong arm), and reads it again right after the chunk (a shed DURING the chunk throws).
- **Time mode (`--time frozen|live`, default `frozen`).** Frozen runs the loop at dt = 0, as `tools/acgl2-verify-ab.ts` does: the frame repeats exactly, but dt-driven work (particle
  stepping, `StaticAnimations`, anything gated on dt > 0) is NOT in the cost. A change whose cost is dt-driven must also quote a `--time live` run (a synthetic 60 fps clock steps
  it). Every line prints `time=frozen|live`. `total` is serialized CPU + GPU (the `gl.finish` + `readPixels` after every frame stop the two overlapping), so it is a cost
  budget number, NOT the frame time a player sees.
- **Columns.** Per frame: **CPU** (the loop returns), **total** (after `gl.finish` and a 1x1 `readPixels`) and **sync = total - CPU**, a GPU proxy only (there is no timer
  query on this path; never read it as GPU milliseconds). Each is reported as median and p95 per arm, plus the paired per-rep change of the chunk MEANS (the page clock is quantized to 0.1 ms, so a median of a quiet column sits on the grid) with its 95%
  half width (Student t). A column "moved" only if that interval excludes 0 AND |change| is at least `--tolerance-ms` (default 0.1).
- **INCONCLUSIVE is not "no difference".** `no difference` needs the WHOLE 95% interval inside the bar: |mean| + half width <= `--tolerance-ms` for both CPU and total, with nothing moved.
  Otherwise a change of the bar's size is not ruled out and the line reads `INCONCLUSIVE (cpu |mean| a + half width b = c ms (about N reps to bring the half width to the bar if the true
  change is 0) ...)`, N from the t interval at the measured spread. A negative control that is inconclusive FAILS (exit 3): raise `--reps` (the line says how far) or pick a quieter scene.
  The default 60 reps reach a 0.1 ms half width when the per-rep delta SD is under about 0.39 ms; the reps needed grow with SD squared (t x SD / 0.1)^2: eastham-square total, SD about
  1.2 ms, needs about 520, which is why the standing negative control is `smoothing@dungeon-1` (SD about 0.45 ms, 200 reps leave room for a mean off zero), not eastham-square.
- **Pixels.** Every frame of a key is taken in ONE page task (clock, `Math.random` and the camera pinned once for the task; the effect vector switched synchronously between grabs):
  off, on, then four more off. The per-scene noise floor is the LARGEST pixel count over `--pixel-threshold` (of 255) between any two of the five off frames, and the key reads a
  difference only when its on frame beats 1.5 x floor + 0.1% of the pixels against even its nearest off frame. The floor and the limit are printed on every line. A key that draws
  something but costs nothing measurable still reads as a difference here.
- **Settled before it captures, retaken when someone else's swirl is in the shot.** The scene runs on a shared server, so another character (another sim job) can log in or
  out beside the camera: its swirl is in the frames it is in and in no other, and it made an unconsumed key read as a difference. After the scene is entered the tool waits
  until `acDebug.fxState()` (live emitters, scripts, detached holders) has read the same for 5 polls a second apart and at least 6 s have passed (up to 60 s; a miss is logged,
  not fatal), which also lets our own login effect end. It never waits for the scene to be empty (two jobs at one spot would wait on each other). Each key's capture task
  is bracketed by a snapshot of the other player objects the client holds and of those counts; if a player object appeared or vanished or the counts
  moved inside the window, the set is retaken, at most 2 times, and if it still changed the shot is kept and flagged (`FLAGGED` on the line). A player standing still is
  fine. The report ends with `retakes fired for another character's login/logout effect: N (flagged results: M of K)`.
- **Vsync-free.** The chunk never waits for a rAF: it calls the game loop's frame back to back inside one page task (the same method as the removed vsync-free
  acgl2 A/B), so `total` is the frame's own CPU plus the GPU drain, normally a few ms. The page's refresh period P is MEASURED once per scene (median of about 120 rAF deltas, before
  the twin is installed) and printed on every line (`refresh 16.67 ms`, or `refresh unknown` when it could not be measured: then no lock check runs and nothing is guessed from a
  table). A run is `VSYNC-LOCKED` only when BOTH arms' total medians sit within 0.15 ms of the same k x P (k = 1..3) AND within 0.15 ms of each other: the present blocked on vblank,
  `sync` then holds the wait and not GPU work, and the result is printed as `VSYNC-LOCKED, NOT JUDGED`, fails any control it is part of and exits 3. Never quote a locked line.
- **Reading.** `DIFFERENCE` when a column moved or the pixels differ; `INCONCLUSIVE` when nothing moved but the bar is not resolved; `no difference` only when cpu and total resolve the bar
  and nothing moved. The pixel floor is measured in the same task as the on frame (see Pixels).
- **Positive and negative controls.** `--expect-diff key@scene` must read DIFFERENCE (a consumed key: `lights` at night, `shadows`); `--expect-none key@scene` must read no
  difference (a key no host feature consumes yet, e.g. `smoothing` while per-pixel lighting is deferred). A control that reads the wrong way, or was not measured, prints
  `CONTROL FAILED` and exits 3; a run that hit `--budget-min` before judging everything also exits 3. Without controls a "no difference" proves nothing about the harness,
  so run them whenever a result is quoted.
- **Output.** One PR-body-ready line per scene and key:
  `<scene> <key> on vs off, N paired reps x M frames, time=frozen, bar 0.10 ms, refresh 16.67 ms: CPU a -> b ms (+d +/- half; p95 x -> y); total ...; sync (GPU proxy) ...; K px over T/255 (S%; noise floor F from 5 off frames, limit L); reads: DIFFERENCE|no difference|INCONCLUSIVE (...)`
  and `<runs-dir>/<label>/gfx-ab-cost.json` (default `runs-acgl2/`). The page is left with the key off.
- **Sealed interiors.** `shadows` and `lights` may legitimately read `no difference` at `inn-a9b4` and `dungeon-1` (no sun, no outdoor light to switch); that is a finding, not a
  harness failure, which is why the controls sit at the outdoor scenes.
- **`--mode ab`** keeps the older same-frame pixel A/B against Classic and its expectation tables (`tools/lib/gfx-ab-expect`: base, clouds, sky, skydetail, shadows, far).
  The preset-wide frame-cost phase, `--throttle`, `--scale`, `--skip-ab`, `--skip-cost`, the water and mirror reports and the `portal` and `skybright` tables went with the
  three.js era; never compare a number from the old tool with these.
- **Per-pass GPU time (U0b).** acgl2 has an optional GPU pass timer (`packages/acgl2/src/gl/GpuPassTimer.ts`): one `EXT_disjoint_timer_query_webgl2` TIME_ELAPSED query around the shadow
  pass, sky 0, opaque, sky 1, alpha, the post resolve, each post stage, the post composite and the markers, from a small ring of query objects, read several frames late, disjoint frames dropped,
  no nesting (a second query cannot be active), and no GL call at all while it is off (the default; `Acgl2.gpuTimer`, `gpuPassMs()`, and the page handle `__ac.acgl2.gpuPass`). Two things it is not:
  it is not CPU time (`Acgl2.frameMs` is CPU only), and a query result is never available in the task that issued it, so a tool that runs frames in one synchronous task (this one) reads them in a
  later evaluate. `--gpu-passes` adds per-pass median GPU ms, off -> on, with the paired change, beside the CPU / total / sync columns of every key
  (`gfx-ab-cost.json` records `gpu`). `--viewport <WxH>` runs at that drawing buffer (default the 1568x775 lab canvas); the page's real buffer is read back and the run stops (exit 3) when it differs
  from the request. A run at another size is another resolution, never compare it with a 1568x775 number.
- **`--mode gpu`: the baseline of a preset as shipped (U0b/U0c).** `bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts --mode gpu --scenes eastham-square,holtburg-town-view,inn-a9b4,dungeon-1,eastham-square-night
  --preset high --viewport 1920x1080 [--check]` (a sim job; the perf standard says `--class exclusive --machine alt|midrange1`). Per scene it interleaves, chunk by chunk (Williams order), the preset
  with its own effects (`preset/passes`) and every effect off (`none/passes`), and prints per-pass median / p95 GPU ms, CPU, total (serialized CPU + GPU after `gl.finish`) and the sum of the passes.
  `--check` adds the validation arms: the same arm twice (A/A: the same frame timed twice must agree), and a whole-frame query over the same frame (the per-pass sum must be close to it and below it:
  the frame also holds the clear, the blits and the gaps no pass owns), plus a live window on the game's own rAF loop that runs the old whole-`sm.render` query (the three.js-era `gpuMs` method)
  and then the new timer, to say whether the flat 12.7-12.9 ms reading of that era appears with either. A GPU timer is not a frame time: it counts GPU work, not the CPU or the display; the 60 Hz
  headroom of a machine is `16.67 ms - max(CPU, GPU total)` only while neither is vsync-locked, and the smallest step between readings (printed per arm) says how coarse the timer is.
  **What the per-pass sum leaves out:** the whole-frame reference starts at `gpuFrameBegin` (right before the main clear, after `post.begin`) and ends after the overlay, so the clear, the blits between
  stages, the overlay and the host's own work around the passes belong to no pass; `whole frame minus per-pass sum` is the UNATTRIBUTED share (a lower bound: `post.begin` is outside both). A run without
  `--check` prints `unattributed ...: not measured without --check` instead of leaving it out, and the `perf-ablate` per-pass line carries `frame median`, `passes sum` and `unattributed` per arm.
- **`perf-ablate` and the recorder.** When the page has `__ac.acgl2.gpuPass`, `tools/lib/perf-frame-recorder.ts` turns the timer on in alternate mode instead of issuing its own whole-frame query (they
  cannot coexist): a recorded frame carries `gpuPass` (ms per pass) or `cost.gpuMs` (the whole frame), never both, and `perf-ablate` prints `gpu per pass, median ms base -> ablated` per row. The
  three-era `gpuSplit` (TIMESTAMP queries around three's `shadowMap.render` and `renderBufferDirect`) was removed: it never recorded on Edge/ANGLE (timestamp counter bits 0) and acgl2 calls neither
  method. `flushAfterShadow` (and `--gpu-flush-after-shadow`) was dead the same way (acgl2 never calls `shadowMap.render`) and was removed too. Under a page with the per-pass timer the recorder's `cost.gpuMs` is the timer's whole-frame query (clear to overlay, on every other frame), not the old whole-`sm.render` query on every frame: it is a different number, so earlier `gpuMs` series are not comparable and the `gpu` line of a perf-ablate row says which method it came from.
- **Parent versus candidate is a different tool.** `tools/gfx-ab.ts` toggles one key inside ONE build; a change with no switch-off path has nothing to toggle. Judge it with
  `tools/acgl2-verify-ab.sh --parent <sha> -- --mode perf ...` (two builds, two accounts, `docs/acgl2-verify.md`), which answers "not worse within tolerance", not a per-effect cost.
  Two separate runs of `gfx-ab` on the parent and the candidate are two independent logins and are never compared.

Like every perf number here, never compare across machines or renderers; quote the machine class with a result.

## Far building interiors (`?farinterior=`, retail gap 7, 2026-12-10)

Retail draws a building's rooms and furniture from outdoors only through the doorway polygons of its building part's CURRENT degrade
level (`RenderDeviceD3D::DrawBuilding` @ 0059f2a0 draws part 0 at `gfxobj[deg_level]`, portals only; `PView::DrawPortal` @ 005a5ab0 is the
only place a building portal adds stab cells). 4978 of 5464 portal-bearing buildings have no portal node below level 0, so their interiors vanish
past level 0's range plus the Degrade Distance preference (about 98 m at the default 50 with bias 1; 46 m at Classic, 148 m at High for
the Holtburg building 0x01000827). The renderer had no distance limit and kept drawing every open doorway's rooms: about 18% of the
frame's draws at the Holtburg park pose. `get_degrade` (@ 0051e4b0) was re-read in the disassembly: it SUBTRACTS the Degrade Distance
from the viewer distance (floored at 0) before the per-level range test, so the rule uses `DegradeLod.levelFor` unchanged.

- Where: `dreamweave/world/farBuildingInterior.ts` builds one record per building (part 0's degrade chain, its sort centre, which levels hold a
  portal node, read from the drawing BSP); `world/buildingCells.ts` `interiorLodShown` closes every doorway gate of the building (and with it the
  punch, the cells and the furniture, which all read gate openness) while the picked level has no portal node. Same preferences and bias as every
  part degrade, so no hysteresis of its own (a stationary camera cannot flip; deg_mul's history damps the bias).
- Switch: `?farinterior=0` (default on in the DreamWeave edition), `acDebug.setFarInterior(on|null)` (returns the rule's stats). Ablation
  row `interiors.far` (`tools/perf-ablate.ts --ablate interiors.far`) prices it; `--no-far-interior` turns it off in the draw census.
- Draw census at the A9B4 park pose, mean draws per heading before -> after: classic@ldd5 287.7 -> 257.8 (-10.4%), low@ldd8 305.2 -> 277.4, medium@ldd11
  342.3 -> 313.0, high@ldd15 522.6 -> 507.8 (-2.8%), classic@ldd8 290.2 -> 260.3 (counts at the final head, with the exterior on the part-distance pick). The census holds the camera at the park spot, so it sees the buildings 50 to 100 m away; the
  gain grows with the number of far buildings in view.
- (C3-sc: the three `buildingsPool` this paragraph describes was deleted, with `acDebug.setBuildingPartDistance` and `tools/probe-far-interior-shots.ts`; acgl2 draws the exterior from the dats and the doorway gate is the only side left in three code. The text below records what was measured then.) One level for shell and doorway: the building exterior pool (`SceneryInstancePool`, `partDistanceOnly`, set for `buildingsPool` only) now measured part 0's own
  sort-centre distance, as retail's `DrawBuilding` does (it was the land-cell centre past 50 m and the object origin past `object_distance_2dsq`, up to about 17 m
  off). The doorway gate computes the same double from the same Float32 inputs, so a level-0 shell never has a closed doorway and a closed doorway never has a level-0
  shell (tests/verify-landblock-object-streamer.ts, tests/verify-far-building-interior.ts sweep both, to the millimetre around the switch).
- No hysteresis, on purpose: part degrades have none (retail neither), and a dead band on the interior alone would reopen the gap between shell and doorway. If one is
  ever wanted it belongs in the shared level pick, for exterior and interior together.
- Screenshots: `tools/probe-far-interior-shots.ts` (`MODE=ab`: gate off vs on at the scenario pose; `MODE=switch`: three standoffs from a Holtburg doorway, rendered gate-off,
  new, and gate-on with the building shell on the old land-cell pick via `acDebug.setBuildingPartDistance(false)`, so the old and new exterior switch distances can be compared
  in one frame set). Both switches update in the frame loop, so the probe lets real frames run after each toggle before it reads the framebuffer.
- Streamed DATs: a building whose lower-level GfxObj was not resident when its landblock built gets its record when the file lands (`onDatMissResolved`), not at the next load.

## Indoor view: the landscape held to the openings (`?indoormask=`, `?indoorclipcells=`, 2026-12-28)

- Code: `packages/acgl2/src/world/BackdropClip.ts` (the openings in target pixels), `packages/acgl2/src/index.ts` (the depth mask and the sky's scissor).
- While the backdrop clip bounds the openings, the landscape side of an indoor frame draws only inside their screen rectangles; outside them depth is cleared to nearest and colour to a dim brown, which shows only through cracks of the room's own geometry. Other buildings' cells are also tested against the openings before they are listed.
- Switches: `?indoormask=0` and `?indoorclipcells=0` turn each off (both default on); `acDebug.setIndoorClip(cells, mask)` flips them at runtime. The mask stands aside under `gpuProbe: 'scissor'`.

## Closed-door gate rule (`?doorclose=`, W3, 2026-12-19)

When every door standing in a building doorway is closed and opaque, the rooms behind that doorway are not drawn from outside. The rule works on the building gate (whole cells dropped, like the far-interior rule above), not on the per-part doorway cull, and does not read `doorwayCull.ts` or its flood.

- Code: `packages/world-geom/src/closedDoorGates.ts` (the door state machine and the doorway pairing and coverage test), `doorGeometry.ts` (a door Setup's box and see-through flag from the dat lookups), `packages/renderer/src/dreamweave/world/closedDoorGate.ts` (the host and the `?doorclose=0` switch), `packages/renderer/src/world/ServerObjectManager.ts` `collectDoors` (the door read), and the gate pass in `buildingGates.ts` (`SurfaceView.closedDoorGates`).
- A blocked gate keeps its doorway punch, the door's own parts and the entry cell behind the doorway (the portal's `otherCellId`); it drops every cell reached only through it. A cell another open gate (or the player's own PVS) reaches stays.
- A door counts closed when its motion state is Off, it is not Ethereal or checking for ethereal, no motion is pending or moving, and that has held for `DOOR_CLOSE_AFTER_FRAMES` (2) updates; open is immediate; an unknown state reads open. A door whose surfaces are see-through (clip map, translucent, alpha, additive), whose live translucency or a hidden part is set, or whose Setup is not resident never blocks. The closed doors' boxes must cover every vertex of the doorway polygon within 0.3 m.
- Switch: `?doorclose=0` turns it off (default on). `acDebug.setClosedDoorGate(on?, limit?)` overrides it and reports `narrowedGates`, `droppedCells` (cells actually kept shut, net of other open gates), the tracker's door counts, `blockedGates` and the blocked gates with their worst door gap; `limit` lets only the first N blocked gates act (the pixel twin's bisect).
- Perf-ablate row `doorway.doorclose.off` (control: `droppedCells` reads above zero with the rule on). A pose where every closed doorway is backed by another open gate reads vacuous and is refused: that is `eastham-square` (draws identical, 0 cells kept shut at every heading).
- Pixel twin: `tools/acgl2-doorclose-twin.ts` (rule on against off at 12 headings, twice, with the repeat floor; `--bisect` names the gate that brings a differing pixel).
- Scenario for the A/B: `a9b4-census-doorsview` (the Holtburg census spot turned to compass 300, 2-4 doorway gates narrowed).

## acgl2 measurement grid and verdict rule (M5 A5.0)

acgl2 was judged against three.js on the same scene and preset, one commit and one machine, with a vsync-free A/B. That tool (`tools/acgl2-ab-uncapped.ts`) was removed in cutover C0 with the three path it compared against (see git history for the method); a cell is still one scene on one graphics preset (`GfxPreset`: `classic`, `low`, `medium`, `high`; tier rows in `qualityTiers.ts` `TIER_ROWS`). Each cell is its own scenario file that differs from its High parent in `name`, `preset`, `tier` and `notes` only.

| scene | classic | low | medium | high |
|---|---|---|---|---|
| Holtburg outdoor census (`a9b4-census`) | `a9b4-census-classic` | `a9b4-census-low` | `a9b4-census-medium` | `a9b4-census` |
| Eastham square (`eastham-square`) | `eastham-square-classic` | `eastham-square-low` | `eastham-square-medium` | `eastham-square` |
| Holtburg inn interior (`inn-a9b4`) | `inn-a9b4-classic` | `inn-a9b4-low` | `inn-a9b4-medium` | `inn-a9b4` |
| Marae crowd, 40 Gigas, day (`crowd-ml-n40-day`) | `crowd-ml-n40-day-classic` | `crowd-ml-n40-day-low` | `crowd-ml-n40-day-medium` | `crowd-ml-n40-day` |

The crowd copies are hand-made copies, not generator output: `tools/gen-crowd-scenarios.ts` still writes only the nine `crowd-ml-n*` / `crowd-exc-n*` files. `tests/verify-perf-scenario.ts` checks every grid copy against its High parent (equal except name, preset, tier, notes and the capture date `source.at`), so a generator change that moves `crowd-ml-n40-day` fails there until the three copies are remade.

The grid's scenario files stay for the acgl2-only perf tools (`tools/perf-ablate.ts`, `tools/perf-trace.ts`).

**The verdict rule.** For each rep the tool takes the chunk mean of each arm and forms the paired delta `acgl2 - three`, for the CPU column (the loop returns) and the CPU+GPU-sync column (after a 1x1 `readPixels`). Over the n reps of a cell it reports the mean, the sample sd, the one-sided 95% upper bound `mean + t(0.95, n-1) * sd / sqrt(n)` (Student t) and "acgl2 faster in k of n".

- CPU rule (the default, the only one that counts): the upper bound is below 0 AND k >= ceil(0.75 n). A candidate that wins on average but loses too many reps fails; one that wins most reps but is slower on average fails.
- CPU+GPU-sync rule (counts only with `--verdict-gpu`): the upper bound is at most `--gpu-tolerance-ms` (default 0.2 ms). It has no k requirement.
- Both columns are always computed and printed; `--verdict-gpu` only decides whether the second one can fail the cell. The owner has not yet decided whether GPU counts, so the default is CPU only.
- Fewer than 2 paired reps never passes. Exit code 4 means the verdict failed (the run itself was fine); `cellVerdict` in the lib is the tool's whole decision (acgl2 against three, exit code included). It takes ONE run's records: `pairedDelta` throws on a repeated (rep, arm), so renumber reps before joining the files of several runs.
