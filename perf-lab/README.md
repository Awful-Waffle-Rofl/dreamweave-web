# perf-lab

Inputs for the overnight perf lab (plan: `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`).

- `scenarios/<name>.json` - one measured view each (schema v1: teleport, heading, pitch, camera boom, preset and tier rows, pins, population, measure window, source). The schema, validation and the page-side pin code live in `tools/lib/perf-scenario.ts`; every live perf tool calls its `applyPinsTask` and carries no pin code of its own.
- `sets.json` - named lists of scenarios (`smoke`, `town`, `nightly`; `"*"` means every scenario file).
- `ledger.d/` - experiment results; added by a later PR.

Fields and units:
- `heading`: compass degrees clockwise from north (0 N, 90 E, 180 S). The teleport quaternion must be unit length and face the same way (within 0.5 degrees); `check` enforces both.
- `pitch`: degrees, + looking up, 0 = the retail default view (written to `CameraController.pitch`, read back after frames run).
- `cameraDistance`: boom in metres. The pin zooms by wheel notches until the boom is at or past the value, so it never lands short; if retail's far limit stops it short, the pin FAILS. 0 = the default boom.
- Consumed today: `teleport`, `heading`, `pitch`, `cameraDistance`, `preset`, `tier`, `pins`, `measure.settleMs`. No consumer yet: `population`, `measure.secs` / `throttle` / `motion` and `source` (later PRs read them); `notes` is free text.

Live-run prerequisite: the seeds use the `high` preset, whose Very High environment textures need `client_highres.dat` reachable by the page (`highResMounted`). Without it `goto` waits out the 60 s tier settle and exits 3.

`goto` judges a pure read (`readPinsTask`) taken after frames have run, never the setters' own answers, and counts arrival only when the server has the player in the target cell within 2 m of the target x/y.

Capture a view from the live client: type `/perfview save <name>` (a `?diag=1` page, or a staff account without it); the browser downloads `dwscene-<name>.json`, which `import` below takes unchanged. The capture records `pins.degmul` and `pins.renderAdapt` as the lab's deterministic defaults (1 and 0), or the page's `?degmul=` / `?renderAdapt=` when present, not live adaptive-degrade state; `preset` is the player's chosen preset (a frame-time shed is noted in chat, not recorded); and a first-person, overhead or orbited camera is saved with a note, because replay always uses the default third-person camera. `source.capturedFrom` is `stage` for the stage host, `local` for localhost and private addresses, else `prod` (the schema has no other value).

```
npx tsx tools/perf-scenario.ts list
npx tsx tools/perf-scenario.ts check [name|--all]     # offline
npx tsx tools/perf-scenario.ts import dwscene-<name>.json
npx tsx tools/perf-scenario.ts goto <name>            # LIVE, claims the perf account; exit 3 if a pin did not hold
```

The `holtburg-town-view` position comes from the owner's map coordinates (43.1N 32.6E) through `goCoordsToCell` (`packages/shared/src/goarrow/coordinates.ts`), with z from the terrain height there; its notes say how. Its pitch and boom are placeholders until a captured view replaces them.

## Ablations (cost attribution by kind)

Ablation is the only evidence that attributes a shared path (matrix walk, draw submission) to an object kind; counts are context, never cost. `tools/lib/ablations.ts` is the catalog (`objects.anim`, `objects.anim.remote`, `objects.hidden`, `buildings.hidden`, `scenery.hidden`, `statics.hidden`, `terrain.hidden`, `particles.hidden`, `sky.hidden`, `hud.hidden`, `render.null`), each `{name, apply, revert, control}` as page tasks with no game-side code. Known limitations: a pooled root that was visible at apply and that the game hides mid-slice is shown again by revert (only `objects.hidden` re-derives visibility through the game); `objects.anim.remote` refuses its row if the real call added entries to the swapped maps (they are merged back and counted).

```
npx tsx tools/perf-ablate.ts --list
npx tsx tools/perf-ablate.ts --scenario holtburg-town-view --ablate objects.anim,objects.hidden,buildings.hidden,render.null   # LIVE
```

One login, the scenario's pins, then interleaved standing-still slices (`B A1 B A2 ... B`, `--slices` cycles, default 8, `--slice-ms` each). The primary metric is per-frame work time (the frame phases summed), plus every phase and `render.matrix` / `render.submit`; the rAF interval is not used (medians of vsync-quantised intervals are blind to sub-16.7 ms effects). `deltaMs` is ablated minus base, so NEGATIVE means the ablated work cost that much; the CI, floor and verdict come from `tools/lib/perf-stats.ts` with the slice as the unit of replication. A row whose control did not see the effect (or whose base quantity was already 0), whose revert did not restore the nodes and handles it touched, or whose stub the game replaced mid-slice, is refused (exit 3) and carries no deltas. The CI and the floor cover slice-to-slice variation inside ONE session only; use `perf-ab` for any cross-session claim. A plan whose noise floor would rest on fewer than 20 distinct base/base splits is refused up front. Output: `/home/danie/perf-lab/runs/<label>/ablate.json` (with the preflight facts) and `records.json` (the raw slices, written before analysis). Exit codes follow `tools/lib/perf-preflight.ts`: 10 preflight skip, 2 preflight error, 64 bad arguments, 3 refused row, pin or population gate. The live path runs under `runLive`: the live-stack lock first, then the preflight, then the session, and the lock is held until the session and the pages this process opened are closed (also when the run throws). Do not wrap it in `flock`; `runLive` takes it (a nested `flock` deadlocks for 600 s). The preflight's busy-port list is `DEFAULT_PORTS` (3215, 9345) minus the ports the run itself needs (the port of `AC_BASE` and of the `--attach` / `AC_ATTACH` endpoint), because that stack is started before the tool; another session on it is still caught by the lock and the bridge session count. `--settle-population` runs perf-world-reset's settle and expectation gate (`settleAndGate` in `tools/lib/population.ts`) after the teleport and before the first slice, and records the settled fingerprint in `ablate.json`.

## perf-ab (base against candidate, lean defaults)

```
npx tsx tools/perf-ab.ts --aa --base <rev> [--scenarios smoke] [--pool 10]        # LIVE, once per machine and every 14 days: builds the A/A floors
npx tsx tools/perf-ab.ts --base <rev> --cand <rev> [--screen objects.anim]        # LIVE: the A/B
```

Owner decision 2026-12-04: prior GPU tests were overkill, so the defaults are lean. `--screen <ablation>` reads the latest perf-ablate result for the scenario (or runs one with 8 slices when none is under 7 days old) and skips the A/B when the targeted cost's CI upper bound is below `--min-target-ms` (0.5): `screened-out`. Sessions start at 3 per arm (ABBA order, in pairs) and add one pair at a time while undecided, up to `--max-sessions` 6; the early-stop rule is calibrated by `tools/perf-ab.selftest.ts` (the A/A false-positive rate of the whole procedure at or below 5%). A/A floors are stored in `/home/danie/perf-lab/floors` and reused for 14 days; a missing or stale floor is `not-comparable` and a candidate run never builds one (`--aa` does). At most 2 scenarios per candidate (`--allow-wide`), `--budget-min` 20, then `undecided (budget)`; the CPU profile and the pixel capture happen once per arm (`--no-pixels` skips pixels). Builds are cached per sha in `/home/danie/perf-lab/builds`, served by one static server. Results: `/home/danie/perf-lab/runs/<label>/result.json` and `report.md`. Each session takes the live-stack lock and a fresh preflight; the budget is charged with the whole session call (lock wait and preflight included) and each lock wait is capped at the remaining budget. Exit codes: 0 result written, 3 nothing comparable, 10 preflight skip, 2 error, 64 bad arguments; an interrupted run (preflight skip or error mid-run) still writes `result.json` and the partial A/A pool, marks what it did not finish `undecided (interrupted: <reason>)`, and keeps its original exit code. See the plan, section 4 PR6.

What the numbers mean (review round 1, 2026-12-04):
- **The screen and the A/B resolve different effect sizes.** The screening ablate compares slices inside ONE session, so it resolves costs of a few tenths of a ms; the A/B compares whole sessions, whose session-to-session spread is much larger, and resolves about 1.5 x its noise floor (`minDetectableMs` in each scenario result, printed beside every `neutral` as `neutral (cannot resolve effects under ~X ms)`). A neutral A/B says nothing about effects under that bar, and a screen that passes can still be neutral in the A/B.
- **The calibrated 5% false-positive bound covers the perf path only.** `pixels-changed` has its own A/A floor (p99 of the pairwise A/A diffs) and is not part of that bound. A floor with no pixel floor makes the scenario `not-comparable (no pixel floor ...)` up front (rebuild with `--aa`, or pass `--no-pixels`).
- **Floor regime guard.** Each result records `armSpread` (the pooled within-arm spread of session medians) next to the spread of the pool the floor came from; a run more than 2x noisier than that pool is `not-comparable (floor regime)` instead of a decisive verdict (2x, not 1.5x: 1.5x false-alarmed on 28% of null runs from the pool's own regime, 2x on 7%; `REGIME_RATIO_MAX`).
- **Floors are keyed by** host, the real GPU names (sorted; Microsoft, remote and virtual adapters ignored) with their driver versions, the Edge version, the scenario's settings hash and the build environment, so a driver or browser update gets a fresh floor. An unreadable floor file is `not-comparable (floor unreadable)`.
- **Open owner decisions are single constants:** the pool size and multipliers (`DEFAULT_AA_POOL` in `tools/lib/perf-floor.ts`; `INTERIM_FLOOR_MULT`, `FINAL_FLOOR_MULT` in `tools/lib/perf-ab-lib.ts`) and the default budget (`DEFAULT_BUDGET_MIN`). The selftest reports the budget-bound results beside the unbounded ones: at the 20 minute default a run stops at 3 sessions per arm. Knobs for exploring: `PERF_AB_POOL`, `PERF_AB_POOLSEED`, `PERF_AB_POOL_SESSIONS`, `PERF_AB_MULT`, `PERF_AB_FMULT`, `PERF_AB_REGIME`.
