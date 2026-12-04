# perf-lab

Inputs for the overnight perf lab (plan: `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`).

- `scenarios/<name>.json` - one measured view each (schema v1: teleport, heading, pitch, camera boom, preset and tier rows, pins, population, measure window, source). The schema, validation and the page-side pin code live in `tools/lib/perf-scenario.ts`; every live perf tool calls its `applyPinsTask` and carries no pin code of its own.
- `sets.json` - named lists of scenarios (`smoke`, `town`, `nightly`; `"*"` means every scenario file).
- `ledger.d/` - experiment results; added by a later PR.

Fields and units:
- `heading`: compass degrees clockwise from north (0 N, 90 E, 180 S). The teleport quaternion must be unit length and face the same way (within 0.5 degrees); `check` enforces both.
- `pitch`: degrees, + looking up, 0 = the retail default view (written to `CameraController.pitch`, read back after frames run).
- `cameraDistance`: boom in metres. The pin zooms by wheel notches until the boom is at or past the value, so it never lands short; if retail's far limit stops it short, the pin FAILS. 0 = the default boom. `check` refuses a boom past `farLimitBoom(pitch)` (`packages/renderer/src/dreamweave/perf/cameraFarLimit.ts`: 11.007 m at pitch -8, 10.440 m at 0). That is the limit itself: the notches stop at or below it (the first live run's zoom stopped at 10.036 m at pitch -8), so a boom just under the limit can still fall short; the holtburg views use 10.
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

Ablation is the only evidence that attributes a shared path (matrix walk, draw submission) to an object kind; counts are context, never cost. `tools/lib/ablations.ts` is the catalog (`objects.anim`, `objects.anim.remote`, `objects.hidden`, `buildings.hidden`, `scenery.hidden`, `statics.hidden`, `terrain.hidden`, `particles.hidden`, `sky.hidden`, `hud.hidden`, `render.null`), each `{name, apply, revert, control}` as page tasks with no game-side code. Known limitations: a pooled root that was visible at apply and that the game hides mid-slice is shown again by revert (only `objects.hidden` re-derives visibility through the game; it also replaces `ServerObjectManager.applyVisibility` while applied, because the frame loop re-derives every object's `visible` each frame and a single write was shown again before the next draw, which refused its row in the first live run; the replacement hides a remote object's mesh and skips the real call, so the row sheds draw submission, the matrix walk and applyVisibility's per-object cost, and every per-frame consumer that gates on `mesh.visible`); `objects.anim.remote` refuses its row if the real call added entries to the swapped maps (they are merged back and counted).

```
npx tsx tools/perf-ablate.ts --list
npx tsx tools/perf-ablate.ts --scenario holtburg-town-view --ablate objects.anim,objects.hidden,buildings.hidden,render.null   # LIVE
```

One login, the scenario's pins, then interleaved standing-still slices (`B A1 B A2 ... B`, `--slices` cycles, default 8, `--slice-ms` each). The primary metric is per-frame work time (the frame phases summed), plus every phase and `render.matrix` / `render.submit`; the rAF interval is not used (medians of vsync-quantised intervals are blind to sub-16.7 ms effects). `deltaMs` is ablated minus base, so NEGATIVE means the ablated work cost that much; the CI, floor and verdict come from `tools/lib/perf-stats.ts` with the slice as the unit of replication. A row whose control did not see the effect (or whose base quantity was already 0), whose revert did not restore the nodes and handles it touched, or whose stub the game replaced mid-slice, is refused (exit 3) and carries no deltas. The CI and the floor cover slice-to-slice variation inside ONE session only; use `perf-ab` for any cross-session claim. A plan whose noise floor would rest on fewer than 20 distinct base/base splits is refused up front. Output: `/home/danie/perf-lab/runs/<label>/ablate.json` (with the preflight facts) and `records.json` (the raw slices, written before analysis). Exit codes follow `tools/lib/perf-preflight.ts`: 10 preflight skip, 2 preflight error, 64 bad arguments, 3 refused row, pin or population gate. The live path runs under `runLive`: the live-stack lock first, then the preflight, then the session, and the lock is held until the session and the pages this process opened are closed (also when the run throws). Do not wrap it in `flock`; `runLive` takes it (a nested `flock` deadlocks for 600 s). The preflight's busy-port list is `DEFAULT_PORTS` (3215, 9345) minus the ports the run itself needs (the port of `AC_BASE` and of the `--attach` / `AC_ATTACH` endpoint), because that stack is started before the tool; another session on it is still caught by the lock and the bridge session count. `--attended` is for the OWNER at the machine: the preflight's Windows-idle minimum becomes 0 (every other check still runs), and `attended: true` is recorded in `ablate.json` and the summary. `ablate.json` also records `renderer` (the WebGL renderer string, canvas size and DPR; read right after login and again after the teleport, pins and tier settle, with both reads stored (`renderer` is the later one, `rendererAtLogin` the first) and a warning logged when they differ; a software rasteriser is refused with exit 3 on either read, and a masked renderer (no `WEBGL_debug_renderer_info`, recorded as `unknown`) is only warned about, never refused) and `baseWorkMs` (the base work ms per frame, the scale the deltas sit against). `--settle-population` runs perf-world-reset's settle and expectation gate (`settleAndGate` in `tools/lib/population.ts`) after the teleport and before the first slice, and records the settled fingerprint in `ablate.json`.
