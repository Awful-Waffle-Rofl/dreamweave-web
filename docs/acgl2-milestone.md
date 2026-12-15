# The acgl2 milestone A/B kit

Regressions between cutover PRs are caught at milestones (docs/acgl2-verify.md section 3). This kit makes a milestone check one command: the acgl2 tip against the pinned three.js client `fdf0e334`, as a gallery of paired shots plus a perf table.

## One command

```
bash tools/acgl2-milestone-run.sh --rev origin/acgl2 --ref-dir <stored fdf0e334 shots> --out <result dir>
```

It stages the tip plus the `fdf0e334` tarball into a scratch commit (never pushed), submits two sim jobs, waits, pulls, and writes `<out>/gallery/index.html` and `<out>/perf-table.md`. `--dry-run` prints the submit commands. `--take-ref` takes the reference shots when `--ref-dir` has no `manifest.json`: `fdf0e334` is fixed, so they are taken once and kept.

| job | what | where |
|---|---|---|
| shots | `tools/acgl2-milestone.sh shots-cand`: every shot of `tools/lib/acgl2-milestone-lib.ts` `MILESTONE_SHOTS` on the tip | sim, class batch, no page |
| perf | `tools/acgl2-milestone.sh perf <scene>` per standard scene: `tools/acgl2-verify-ab.sh` with `--parent-driver three`, interleaved and crossed over | sim, class batch, `--machine midrange1` (owner-approved for perf), two accounts |
| ref | `tools/acgl2-milestone.sh shots-ref`: the same shots on `fdf0e334` | only with `--take-ref` |

## What is compared

- Shots: the same scenario (perf-lab/scenarios: teleport, heading, pitch, boom, High preset, draw distance 15, degrade multiplier pinned, adaptive resolution off), the same pinned world look, the same yaw views and viewport on both builds. Stills are one frozen frame per heading; strips are live frames at fixed gaps. The gallery shows reference, candidate and a diff with the share of pixels over 16/255. Two renderers never match pixel for pixel: it is a gallery for a human.
- Perf: per-frame CPU, CPU+sync (the finished-frame time) and sync (the GPU proxy), pooled over the paired reps: median and p95 for both builds, the change, and a flag where the candidate is worse by more than 10%. `drawStats` and `renderer.info` are not compared.

## Limits

- dungeon-1 is PERF ONLY: it is timed (it is in `PERF_SCENES`) but has no gallery shot, because its pink is a shifting light / haze that cannot be compared frame to frame. No other existing scenario is a verified stable, evenly lit dungeon spot, so none replaces it.
- The "dungeon login black" check (a login directly inside a dungeon must not show a black screen) is `tests/verify-bug-dungeon-login-black.ts`, already in the `milestone` vitest set of `tools/gate-cache/sets.json`: run it with the rest of that set, `bash tools/gate-vitest.sh --set milestone`. It is a real-dat test, not a gallery shot.
- The gallery is pulled and built as soon as the shots job finishes, while the perf jobs are still running.

- Sky particles step on real time: the sky-particle shot seeds `Math.random` on both pages and compares density, colour and motion, not positions. Every other shot hides the sky emitters on both builds.
- The nametag shot is acgl2 only: `acDebug.nametagsProbe` does not exist in `fdf0e334`. A remote holding a tall item is an in-game check.
- Reference shots exist only for what `fdf0e334` can reach: a shot whose scene needs a server-side setup (a prep command, a spawn) is not in the manifest.
