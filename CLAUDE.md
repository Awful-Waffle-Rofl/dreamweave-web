# CLAUDE.md - DreamWeave Web

DreamWeave Web is the DreamWeave fork of webAC: a browser client for the DreamWeave Asheron's Call server
(ACE). Upstream is https://github.com/jakemmarsh/webac; our changes live under `packages/renderer/src/dreamweave/`,
`deploy/web/env/dreamweave*.json`, `deploy/web/site-dreamweave/` and `services/ws-tcp-bridge` (the relay).
Read `NOTICE.md` for what this fork is and is not.

## Folder rules

Before writing, editing by script, reviewing or speccing work in a listed folder without having Read a file there, Read its CLAUDE.md; a subagent spec names the CLAUDE.md of every folder it touches. A Read or Write inside the session's cwd loads it by itself; a folder outside the cwd (a sibling worktree) does not.

- `tests/CLAUDE.md`: test authoring (fakes, toolchain-generated test data, the hygiene test, happy-dom and `Event` traps, `self()` models, privacy-scan test).
- `packages/renderer/CLAUDE.md`: Vite `new URL(...)` assets, "Browser-UX exceptions to retail", moving code out of `main.ts` / `GameUI.ts`, `Math.random` scan, `PreviewFigures` stubs, DOM pointer-events and capture-`blur` traps, `AgentHost.self()`.
- `packages/renderer/src/dreamweave/gfx/CLAUDE.md`: fog restore, flicker debugging.
- `packages/acgl2/CLAUDE.md`: GLSL compile check.
- `tools/lib/CLAUDE.md`: gfx-ab expect tables, clean profiles, `enterWorld`, virtual clock.
- `services/ws-tcp-bridge/CLAUDE.md`: relay SPP fail-closed env list.

Skills: `dw-live-runs` (live tools against a game server), `privacy-scan` (refused push, scanner internals).

## Hard rules

- `gh` defaults to the UPSTREAM repo here. Every `gh pr create` / `gh pr view` / `gh pr merge` must pass
  `--repo Awful-Waffle-Rofl/dreamweave-web` (and `--base main` on create), or it targets jakemmarsh/webac.
- **No hosted game files.** DreamWeave never hosts, streams or bundles the game's dat files, and never uses
  webAC's dat CDN. Players either download the community archive in their own browser after consenting (from
  mega.nz, or its copy at archive.org when mega fails or is slow), or pick their own files. No dat or game-file
  request before that consent. The archive.org copy is read in full by one GET cancelled at
  `MEGA_ARCHIVE.forbiddenFromOffset`: no byte at or past it may reach any buffer that is written, hashed or
  kept (`packages/renderer/src/dreamweave/files/archiveStream.ts`).
- **Owner-approved exception (2026-11-29): the character-creation preview set.** DreamWeave hosts, on its own server and
  outside git, only the portal.dat entries the character creator's paper doll reads (heritage and body setups,
  starter clothing, hair, face and skin palettes and their textures), built by the chargen set tool from the
  pinned portal.dat and fetched on demand. Apart from the world map set below, no world data (cell.dat,
  landblocks, environments, regions, sounds) and no other portal.dat entry is hosted, and the set is never
  committed to this repository.
- **Owner-approved exception (2026-12-04): the world map set.** DreamWeave hosts, on its own server and outside git, one
  baked picture of the landscape (a 4080 px JPEG and a 1020 px overview), rendered by `npm run world-map` from the
  pinned cell.dat and portal.dat. Pixels only: no landblock, terrain, height, object or texture data a client
  could parse back into world files. Fetched when the Map panel or World Map window opens; never committed
  (`docs/world-map-set.md`). Nothing else derived from cell.dat is hosted.
- The guide clip set (`/guides/v1/`, `docs/guides-clip-set.md`) is short cuts of DreamWeave's own videos, not game files;
  it is hosted by us and never committed.
- **Automation is allowed in the DreamWeave edition, except inside Threads, where it must be off** (owner
  ruling; the server rules ban automation in Threads only). It ships through the auto-play switch (Auto Fight and
  Patrol, design: `docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md`), which must refuse to start, and
  stop, inside a Thread. Upstream's wider automation surface stays off until a scoped release turns a piece on:
  the agent/MCP API, Claude pairing, relay automation, routine sync, and the VirindiTank / UtilityBelt /
  Mag-Tools / GoArrow windows and chat commands. `isDreamWeave()` in `packages/renderer/src/dreamweave/edition.ts`
  is only the edition predicate; the switch for that upstream surface is `automationAllowed()` in the same file,
  false for DreamWeave. Any new automation entry point must go through a guard in
  `packages/renderer/src/dreamweave/automationEntry.ts` or check its own switch in `edition.ts` - never
  `isDreamWeave()` alone. Switches are code constants, never config values.
- `tests/verify-no-random-in-gameplay.ts` scans all of `packages/`: `Math.random` in any package, comments included, fails it outside its approved directories (fuller rule in `packages/renderer/CLAUDE.md`).
- Keep upstream files' diffs minimal: put DreamWeave code under `dreamweave/` and call it from guarded hook
  points (`isDreamWeave()`), so upstream merges stay easy.
- ASCII hyphens only in code, docs, commits and player-facing text.
- **The front door (`packages/renderer/src/dreamweave/frontdoor/`) is the LIVE sign-in, character select and
  creation path** (owner ruling); the engine's own select and creation screens are deprecated. Build and test
  pre-game work (warm-up, HUD prewarm, audio init) on the door path, and add nothing new to the old screens.
  Never infer the door's status from the code default or the committed env files: it is opt-in there
  (`deploy/web/entrypoint.sh:42-43`), and the live stage env turns it on with `ACJS_FRONT_DOOR=1` (ACE
  `deploy/stage/docker-compose.yml:182`). Prod's `dw-web` does not set it yet, by design, until the prod web
  client is enabled. Perf tools that log in by URL (`?ace&account=..`) skip the door, so their pre-game numbers
  are not door-path numbers.

## Tests

- **A full `npm test` on a CLEAN `origin/main` already fails about 51 files**, because upstream's reference
  fixtures are not in the public tree. Never read a red full run as your regression: build a baseline in a
  THROWAWAY worktree at the same base, run it, and compare the failing-file SETS (not the counts - the JSON
  reporter's suite count differs from the console's file count). Never `git stash` to get a baseline: the stash
  stack is shared across worktrees and other sessions.
- **Mutation-test in the worktree itself:** back up the file with `cp`, mutate, run the test, restore by copy
  (never `git checkout`). A scratch copy with a symlinked `node_modules` resolves every `@ac/*` import to the
  ORIGINAL worktree's source (the links in `node_modules/@ac/` are relative: `../../packages/<name>`), so the mutation is never loaded and
  reads as "survived"; a scratch copy is valid only with its own `npm ci`. Script the mutation to assert the target
  text occurs EXACTLY ONCE before replacing it (a `sed` that matches nothing gives a false "still green"; text
  that occurs elsewhere mutates the wrong copy), and count a nonzero exit with no FAIL lines as a broken
  mutation, not a survivor.
- **Every vitest run passes a machine-wide lock and a free-memory gate** (`tests/_harness/suite-guard.ts`), so
  even a single-file run can wait behind another session's full run. `ACJS_TEST_LOCK=0` skips both; use it
  only for targeted single files, never for full runs on a shared machine. The lock is not a queue: a waiting run
  polls once a second with no deadline, so a `timeout` around `npm test` counts the wait too. Budget a full run as
  wait plus run, or check `/tmp/acjs-vitest.lock/owner.json` first (it carries `scope`, `budgetSec`,
  `expectedEndAt` and `budgetAnchor`; `ACJS_TEST_BUDGET_SEC=<secs>` declares a budget counted from lock
  acquisition, otherwise the soonest wrapping `timeout <secs>` is detected on Linux and counted from its own
  start; budgets outside (0, 7 days] read as unknown). When the full baseline cannot get the lock, rerun only the
  branch's failing files at the base commit: an identical failing set there is the comparison.
- A new worktree has no `node_modules`: run `npm ci` in it first.
- **Vitest does not typecheck:** run `npx tsc -p tsconfig.json --noEmit` before every commit. The pre-push hook's
  `tsc -b` needs no local install: `bash tools/sim-tsc.sh [<rev>]` (in the background) type-checks the committed
  tree on the sim queue and records the pass by tree, and the hook then skips its local run for a pushed commit
  with that exact tree (owner rule). Commit first; a later commit needs a new run.
- **To run tests on another PC, use `tools/sim-vitest.sh` through the sim queue:**
  `sim run --class work --caps node --no-offload --mem 1 --budget 20m --source worktree:<path> --repo dreamweave-web --label <x> -- bash tools/sim-vitest.sh tests/verify-foo.ts`
  (leave `--machine` off; keep `--no-offload`: the GitHub machine has no game files, so the job would stop there with
  exit 3 and start over locally). It finds the dats on whichever machine runs it (`$ACJS_DAT_DIR`, then
  `/mnt/c/Turbine/Asheron's Call`, then `~/ace-dats`; exit 3 if none), runs `npm ci` when `node_modules` is missing,
  sets `ACJS_TEST_LOCK=0`, and prints `VITEST_EXIT=<code>` last (`--tsc` runs `npx tsc -p . --noEmit` and prints
  `TSC_EXIT=<code>`). Check the skipped count in the vitest summary: tests that resolve `../dat` directly still
  skip remotely, so `VITEST_EXIT=0` does not prove dat tests ran. `--mem 1` covers one light test file; give a
  heavy happy-dom file `--mem 2`, and several files about 1 GB per worker (vitest runs up to 4).
- **A new worktree has no `dat/` (gitignored), so tests that need the game files SKIP rather than fail** and a
  run can report green having tested nothing. `ACJS_DAT_DIR` covers only tests that open dats through
  `tests/_harness/dat.ts` (`dataPath`); many older tests resolve `../dat/...` directly. For a run that must
  exercise them, symlink `dat` in the worktree root to a dat folder (in WSL, `ln -sfn ~/ace-dats dat`), compare
  the skip count against a run without it, and remove the link afterwards. Keep the `-n`: a plain `ln -s ~/ace-dats dat` run a
  second time follows the existing link and creates a self-loop `~/ace-dats/ace-dats` in the shared dat folder,
  and Vite's file watcher then dies on ELOOP in any worktree serving that folder, so the dev page never opens.
  Remove the `dat` link before serving Vite from a worktree. `ACJS_DAT_DIR` must name the folder that holds
  `client_portal.dat` itself (in WSL, `~/ace-dats`), not a folder containing `dat/`: `dataPath` strips the `dat/`
  segment (`tests/_harness/dat.ts:53`), so a wrong value skips the DAT tests and the run still prints passed.
- **Perf checks follow the tiered standard in `docs/performance-budgets.md` ("Perf testing standard").** Every
  renderer/world/streaming/gfx PR runs `npx tsx tools/draw-census.ts --acgl2 --check` (against
  `tests/fixtures/draw-census/baseline-a9b4-acgl2.json`; on the sim queue:
  `sim run --class work --caps node --no-offload ... -- bash tools/sim-draw-census.sh --acgl2 --check`; without `--no-offload` the
  queue may send it to a GitHub machine, which has no game files, and it exits 7 having checked nothing). A live
  run happens only when the cost is of a kind the census cannot see, using that section's one-line table, in its
  own worktree and account, in the background with a time budget; the full `measure-perf --ratchet` and
  `perf-soak` run once per batch, not per PR.
- **Overnight perf experiments follow `docs/perf-lab.md`** (including the alt PC, `PERF_HOST=alt`, never
  detected). Never wrap a perf-lab or perf-ab run in `flock`: the live children take the lock themselves.
- `verification/` holds tracked files. Clean up only `verification/gfx-ab/<label>`, never the whole folder.
- **A force-push to a PR that is ready for review can start NO CI run at all.** After any force-push, poll
  `gh pr checks <n>` until checks appear; if none appear within 5 minutes, push an empty commit to the branch.
  Do not detect runs with `actions/runs?head_sha=` (it returned 0 even for a completed run), and do not read a
  `gh pr checks --watch` that exits on "no checks" as a pass.

## Privacy scan

This repository is PUBLIC, so every push is scanned for the owner's private details: `tools/githooks/pre-push`
runs `tools/privacy-scan.mjs` on every pushed ref over what the push ADDS (lines, commit messages, added file
paths, author and committer identity, tag messages, ref names; rules in `tools/privacy-scan-lib.mjs`). The
`privacy-scan` CI workflow runs Layer A on every PR. For a refused push, or before editing the scanner, hook,
workflow or `tests/verify-privacy-scan.ts`, use skill `privacy-scan`.

- **Layer A (committed, generic):** personal home paths (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`, plus
  the Git Bash, Cygwin and `\\wsl$\...\home\<user>` spellings), RFC 1918 IPv4 literals and email addresses. A
  documented value in file CONTENT that must look real takes `privacy-scan: allow <the exact value>` on the same
  line, never in a commit message or file name.
- **Credentials:** a lab game account's password is a real credential. A credential written as a value
  (`name=value`, JSON, Authorization header; names such as password, token, secret, api key) is flagged on added
  lines AND inside gzip files. Fix: write `REDACTED`, move it to local config or an environment variable, or
  build a fake one from pieces.
- **Gzip files:** redact BEFORE compressing (`tools/slice-trace.ts` does); a waiver cannot live inside a gzip file.
- **Layer B (personal, never in the repo):** patterns read from `$DREAMWEAVE_PRIVATE_PATTERNS` (default
  `~/.config/dreamweave/private-patterns.txt`, mode 600). Never copy a value from that file into the repo, a test,
  a doc or a spec.
- **Your commit identity is scanned, and the owner's usual one is refused.** Set this repository's identity to
  the GitHub noreply address once: `git config user.name <github login>` and
  `git config user.email <id>+<login>@users.noreply.github.com` (the shared repo config covers every worktree).
  Re-author commits made under the old identity before pushing
  (`git rebase --exec 'git commit --amend --reset-author --no-edit' origin/main`); a `.mailmap` does not help.
- **Refused push:** fix the lines, or override once with `DREAMWEAVE_ALLOW_PRIVATE_PUSH=1 git push ...` (a loud
  warning lists every hit; say so in the report; the override is a one-off, not a workaround). A scan that itself
  fails (exit 2) or hangs (`DREAMWEAVE_PRIVACY_TIMEOUT`, default 60 s, then exit 124) also blocks.

## Live runs

Live runs reuse ONE persistent browser profile: set `AC_BROWSER_PROFILE_DIR` to your own persistent folder, never
a temp one (a fresh profile per run re-imports about 1.8 GB of game files and leftovers once filled a disk). Before
running or scheduling any live tool (gfx-ab, perf-ablate, hitch-probe, perf-lab, playtest), use skill `dw-live-runs`.

## Deploy

Deploying is owner-only. The compose services (`dw-relay`, `dw-web`), Caddy vhosts and the ACE side
(`Server.Network.TrustedProxyAddresses`) are documented in the ACE repo at `deploy/webclient/README.md`.
