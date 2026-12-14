# Gate cache

The sim queue is the bottleneck of the acgl2 cutover, so a gate run that cannot change its answer should not queue.
Three tools cut that load. None of them changes a test's verdict or weakens a gate; a cache problem of any kind means "run everything".

## Commands

| What | Command |
|---|---|
| tsc stamp for the pre-push hook | `bash tools/sim-tsc.sh [--no-cache] [<rev>]` (unchanged usage, run it in the background) |
| wide vitest with the result cache | `bash tools/gate-vitest.sh --set wide [--pre "<boundary and selftest commands>"] -- ` |
| one uncached wide run (the lander, once per batch) | `bash tools/gate-vitest.sh --set wide --no-cache --pre "..." -- ` |
| focused vitest with the cache | `bash tools/gate-vitest.sh -- tests/verify-foo.ts tests/verify-bar-` |
| the slow real-dat set, once per milestone and on demand (always fresh, no cached pass is taken) | `bash tools/gate-vitest.sh --set milestone -- ` |
| queue only, record later | `bash tools/gate-vitest.sh --submit ... -- ` prints `JOB <id>`; after it ended, `bash tools/gate-vitest.sh --record <id>` |
| store size | `node tools/gate-cache.mjs stats` |

`gate-vitest.sh` runs on the machine that holds the store (the one you submit from), tests the COMMITTED content of `--rev` (default `HEAD`),
and ends with `CACHE hits=N runs=M uncacheable=K`: `hits` files skipped on a cached pass, `runs` files that ran (uncacheable ones included),
`uncacheable` the part of `runs` that can never be cached. The exit code is the job's. Sets are listed in `tools/gate-cache/sets.json`.

## What makes a cached pass reusable

A file is skipped only when a stored PASS matches both:

1. the static key: the test file, its full transitive import closure (esbuild's parser and resolver, tsconfig paths included),
   the vitest config closure, `package-lock.json`, every `package.json` and `tsconfig*.json`, the Node major, any vitest snapshot file,
   and the cache tooling itself;
2. every file the test READ when it passed (recorded at run time by `tools/lib/gate-cache-trace.mjs`): repo files by git blob id,
   directories by listing, absent paths as absent, client dats by size plus head and tail hash.

Only passes are stored. A failure, a skipped or todo test inside the file, a timeout or a missing result is never stored.
A stored entry carries a checksum of its own body; a missing, truncated or edited entry is a miss.

A pass is also trusted for 7 days only (`ACJS_GATE_MAX_AGE_DAYS`; older = a miss, shown as `stale=N` on the plan line): the lander's one
`--no-cache` wide run per batch is what refreshes it. A job that had unhandled errors or rejections (vitest's JSON still says "passed"), that
exited non-zero without any failed file, or whose reporter output is missing is TAINTED and records nothing.
`--pre` runs under `set -e`; any failure in it fails the job (its status becomes the job's) even when vitest passes, and vitest still runs so its
passes are recorded.

A wide plan also prints `MILESTONE stale=N total=M` (and one `MILESTONE stale: <file>` line each): the milestone files left out of wide whose
current key has no recorded pass, i.e. their inputs changed since the last milestone run. Run `--set milestone` when it is not 0 for files your batch touches.
The hermetic synthetic half of the cell-geometry golden test is its own file (`verify-world-geom-cellgeom-synthetic.ts`) and stays in wide.

A file is UNCACHEABLE (always runs) when the tracer or the resolver cannot account for what it depends on: it spawns a child process or
worker, connects to a non-loopback host, writes inside the repo, scans a directory recursively, reads ANY environment variable outside the inert allowlist
(`ENV_ALLOW` in `tools/lib/gate-cache.mjs`: ambient names and what vite, ws, chokidar, playwright and friends read; `TZ` is pinned to UTC and `CI` unset in the job),
calls `fs.glob`/`fs.globSync`, reads outside the repo, the dat folder and the temp dir,
reads more than 2000 repo files, has an unresolved import, or reaches `import.meta.glob` or a computed `import()`/`require()`.
`tools/gate-cache/declared-inputs.json` can force a file uncacheable, add inputs to its key, or vouch for a computed import of npm packages.

## Where the store lives

`<git common dir>/acjs-gate/cache` (shared by every worktree of the clone; `ACJS_GATE_CACHE_DIR` overrides). Sim machines hold no state:
the plan travels in the job command (a gzipped skip list) and the job's `results.json` comes back with `--pull`, so a pass recorded on one
machine counts on every other. If the machine that runs the job has a different Node major than the plan, the job drops the skip list and
runs everything, and nothing is recorded.

## tsc

`sim-tsc.sh` hashes every input `tsc -b` can read at the commit (every tracked TypeScript file, every tsconfig, package.json and
package-lock.json, and the `.json` files a TypeScript file names). If a pass was recorded for the same inputs it records the pre-push stamp
for the new commit's tree without a job (`sim-tsc: CACHE HIT`). On a miss the job reuses the `tsbuildinfo` its machine kept from its last pass
(`ACJS_TSC_CACHE_DIR`, default `~/.cache/acjs-gate/tsc`); `--no-cache` ignores both and runs `tsc -b --force`.

## Limits worth knowing

* A test that depends on the clock or on randomness without a seed is cached like any other: the cache cannot see those. A pass that depends on them was already luck.
  Environment variables are the opposite: any name outside the inert allowlist makes the file uncacheable, and tests/verify-gate-cache.ts keeps
  a ratchet over the names tests/ reads (`tools/gate-cache/env-switches.json`).
* The dat stamp is size plus head and tail 64 KB, not a full hash: a dat edited in the middle without changing size would not be noticed.
* Reads through a path the tracer does not patch (native addons, `process.binding`, file descriptors inherited from outside) are invisible.
* Recorded read sets are verified against the commit, so a pass recorded in a job tree that differs from its commit (uncommitted files,
  line-ending conversion) is rejected at record time, never stored.

The lander's one `--no-cache` wide run per batch is the backstop for every limit above.
