# Square radar: measured results

Measurements for `docs/superpowers/specs/2026-12-04-radar-redesign-design.md`, Task 7 of `docs/superpowers/plans/2026-12-04-radar-redesign.md`.

Budget, from the spec: the radar's CPU per frame (dot feed plus draw) must stay under 0.5 ms mean and 1 ms p95. It is measured at 480 px and 200 m zoom with `--throttle 4`, at Holtburg and in the largest dungeon.

## Verdict

| Case | Radar mean | Radar p95 | Verdict |
|---|---|---|---|
| Holtburg, 480 px, 200 m, n=3 | 0.40 ms | 0.67 ms | pass |
| Dungeon 0x00D1 (3747 cells), 480 px, 200 m, moving, n=5 | 0.47 ms | 0.78 ms | pass |
| Time to map, 0x00D1, throttle 4, n=3 | 4.0-6.1 s | | target 6 s or less, met |

At Holtburg, hud+radar together cost 0.835 ms after the change and 0.851 ms before, when the old disc sat in the hud phase. Outdoors is no worse.

## Method

- Local stack: Vite serving pinned worktrees of the build under test and of the control, attached headless Edge on the real GPU (ANGLE D3D11) with `--mute-audio`, a local ACE server and the ws-tcp-bridge.
- Each run is 6 s at `--throttle 4`, with the radar at 480 px and 200 m.
- Runs are inside `flock /tmp/dw-live-stack.lock`, one at a time.
- The radar cost is the `radar` phase this branch adds to `FRAME_PHASES`.
- Every run reads back its location (cell, `inDungeon`, canvas size, stored zoom) before the measured window.
- The second round ran while other sessions loaded the shared machine (loadavg 0.6-10). Its dungeon and Holtburg numbers therefore come from interleaved A/B runs of the new and previous build, one after the other in the same browser session. The previous build reproduced its quiet-machine numbers as the control.

## Dungeon 0x00D1: how it got under budget

| Build | Radar mean | p95 | Worst frame |
|---|---|---|---|
| Per-cell vector paths, before the review fixes | about 3400 canvas calls per frame at 200 m (counted, not timed) | | |
| 48 m tile paths, vector draw every frame (`51c6881`) | 0.65 ms (quiet), 0.92 ms (loaded A/B) | 1.0 / 1.34 ms | 1.1-2.3 ms |
| Map cached in an offscreen bitmap, one `drawImage` per frame (`f683868`) | 0.47 ms (loaded A/B) | 0.78 ms | 0.8-1.1 ms |

A CPU profile of the tile-path build showed the cost in native `fill`/`stroke` (`DungeonRadarLayer.draw` about 37 of 61 ms per 6 s window). The bitmap draw removes that cost from steady-state frames.

The bitmap re-renders only when the zoom, size, DPR, layer, shown-layer set or 0.5 m tint step changes, or when the player nears the edge of its 1.25x margin. Walking costs about 0.09 ms mean more than standing still. No re-render frame went above about 1 ms; the timer steps in 0.1 ms.

## Time to map

The dungeon map is built in idle-time slices, with a 4 ms forced slice when the page never idles. Under `--throttle 4` the page never idles. With a 200 ms idle deadline that took 17.9-24.5 s over about 108 slices. After a forced slice, the next request now asks for a 16 ms deadline, which brought it to 4.0-6.1 s. Unthrottled, the map is ready at arrival.

The slice pace follows frame length, so on a heavily loaded low-end machine the map can still take 10-20 s.

## Visual check

Screenshots covered:
- noon and night;
- the dungeon at 20, 75 and 200 m, also rotated;
- 15 m and 200 m outdoors;
- 120 px and 480 px;
- locked and unlocked;
- a shortbow's weapon ring;
- the previous disc for comparison.

Findings:
- Dungeon walls keep their true angles and rotate with heading. Dots, the coordinate strip and the corner icons are intact, and the grip is bottom-left and hidden while locked.
- The bitmap softened thin wall lines under rotation. Walls in the bitmap are now stroked at 1.5 device px (`8c74495`) to restore contrast. That change was not re-measured live, because stroke width does not change the per-frame cost.
- The frame fill is translucent (0.88 alpha), so the scene shows through faintly. Dots stay legible.
- At 120 px the padlock and move icons take a large share of the width; it is legible but crowded.
- Not captured live: the 1999 era's disc side by side, which needs a 1999 server stack. The disc DOM stays pinned by unit tests under `squareRadar: false`.

## Offline checks

- `npx tsx tools/draw-census.ts --check`: identical to baseline.
- Full `npm test` at `f683868`: nothing failed beyond the known failures. Those are 46 files with ENOENT on a missing `reference/ACE` checkout, plus `verify-dreamweave-portal-tunnel-dats`, which also fails at the merge base.
